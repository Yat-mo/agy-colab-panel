import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createAccountStore } from '../sidecars/colab/accounts.mjs';
import {
  getOfficialRefreshGapMs,
  OFFICIAL_REFRESH_MIN_GAP_MS,
  requestOfficialCliAccessToken,
  resolveOfficialCliPython,
  shouldForceOfficialRefresh,
} from '../sidecars/colab/official-colab-cli-auth.mjs';
import {
  CLI_REAUTH_ERROR_CODES,
  CLI_REAUTH_STATE_FILES,
  createOfficialCliReauthManager,
} from '../sidecars/colab/official-cli-reauth.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HELPER = path.join(ROOT, 'sidecars/colab', 'official_cli_access_token.py');
const REAUTH_HELPER = path.join(ROOT, 'sidecars/colab', 'official_cli_remote_reauth.py');
const EMAIL = 'synthetic@example.com';
const REQUIRED_SCOPES = [
  'https://www.googleapis.com/auth/colaboratory',
  'https://www.googleapis.com/auth/userinfo.email',
];

function validTokenOutput() {
  return JSON.stringify({
    token: 'synthetic-access',
    expiry_ms: 4102444800000,
    scopes: REQUIRED_SCOPES,
  });
}

function fakeTokenChild(stdout, code = 0) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdout.setEncoding = () => {};
  child.stderr.setEncoding = () => {};
  child.kill = () => true;
  setImmediate(() => {
    if (stdout) child.stdout.emit('data', stdout);
    child.emit('close', code);
  });
  return child;
}

test('official refresh guard applies only to broker 401 and enforces a five-minute minimum gap', () => {
  const broker = { auth_source: 'google-colab-cli-broker' };
  const panel = { auth_source: 'panel-oauth' };
  assert.equal(shouldForceOfficialRefresh(401, broker), true);
  assert.equal(shouldForceOfficialRefresh(403, broker), false);
  assert.equal(shouldForceOfficialRefresh(401, panel), false);
  assert.equal(getOfficialRefreshGapMs(4000), OFFICIAL_REFRESH_MIN_GAP_MS);
  assert.equal(getOfficialRefreshGapMs(OFFICIAL_REFRESH_MIN_GAP_MS), OFFICIAL_REFRESH_MIN_GAP_MS);
  assert.equal(getOfficialRefreshGapMs(600000), 600000);
  assert.equal(OFFICIAL_REFRESH_MIN_GAP_MS, 300000);
});

test('token helper passes force flag only when requested and maps refresh failures safely', async () => {
  let captured = [];
  const spawnImpl = (command, args) => {
    captured.push(args);
    return fakeTokenChild(validTokenOutput());
  };
  const forced = await requestOfficialCliAccessToken({ spawnImpl, forceOfficialRefresh: true });
  assert.equal(forced.access_token, 'synthetic-access');
  assert.equal(captured[0].includes('--force-refresh'), true);

  captured = [];
  await requestOfficialCliAccessToken({ spawnImpl, forceOfficialRefresh: false });
  assert.equal(captured[0].includes('--force-refresh'), false);

  await assert.rejects(
    requestOfficialCliAccessToken({
      spawnImpl: () => fakeTokenChild('', 8),
      forceOfficialRefresh: true,
    }),
    (error) => error.code === 'OFFICIAL_REFRESH_FAILED',
  );
});

function makePythonForceEnvironment(mode = 'success') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-force-refresh-test-'));
  const packageDir = path.join(dir, 'colab_cli');
  const oauth2Dir = path.join(dir, 'google', 'oauth2');
  const transportDir = path.join(dir, 'google', 'auth', 'transport');
  fs.mkdirSync(packageDir, { recursive: true });
  fs.mkdirSync(oauth2Dir, { recursive: true });
  fs.mkdirSync(transportDir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'google', '__init__.py'), '');
  fs.writeFileSync(path.join(dir, 'google', 'oauth2', '__init__.py'), '');
  fs.writeFileSync(path.join(dir, 'google', 'auth', '__init__.py'), '');
  fs.writeFileSync(path.join(transportDir, '__init__.py'), '');
  fs.writeFileSync(path.join(packageDir, '__init__.py'), '');
  const initial = {
    token: 'synthetic-old-access',
    refresh_token: mode === 'missing-refresh' ? '' : 'synthetic-old-refresh',
    client_id: 'synthetic-client',
    client_secret: 'synthetic-client-secret',
    scopes: REQUIRED_SCOPES,
    token_uri: 'https://oauth2.googleapis.com/token',
    expiry: '2020-01-01T00:00:00Z',
  };
  fs.writeFileSync(path.join(packageDir, 'auth.py'), `
import json
import os

PUBLIC_SCOPES = ${JSON.stringify(REQUIRED_SCOPES)}
_saved = None

def _run_remote_flow(config):
    raise AssertionError('interactive flow must be blocked')

def _save_token_to_keyring(value):
    global _saved
    if os.environ.get('FAKE_SAVE_ERROR') == '1':
        raise RuntimeError('synthetic save failure')
    _saved = value
    path = os.environ.get('FAKE_SAVE_PATH')
    if path:
        with open(path, 'w') as handle:
            handle.write(value)

def _get_token_from_keyring():
    if os.environ.get('FAKE_READBACK_STALE') == '1':
        return os.environ['FAKE_KEYRING_JSON']
    return _saved or os.environ['FAKE_KEYRING_JSON']

def _remove_legacy_token():
    return False
`);
  fs.writeFileSync(path.join(oauth2Dir, 'credentials.py'), `
import json
import os
from datetime import datetime, timezone

class Credentials:
    @classmethod
    def from_authorized_user_info(cls, info, scopes=None):
        obj = cls()
        obj.token = info.get('token', '')
        obj.refresh_token = info.get('refresh_token', '')
        obj.client_id = info.get('client_id', '')
        obj.client_secret = info.get('client_secret', '')
        obj.scopes = list(scopes or info.get('scopes') or [])
        obj.expiry = datetime(2020, 1, 1, tzinfo=timezone.utc)
        return obj

    def refresh(self, request):
        if os.environ.get('FAKE_REFRESH_ERROR') == 'invalid_grant':
            raise RuntimeError('invalid_grant')
        self.token = 'synthetic-new-access'
        self.refresh_token = 'synthetic-new-refresh'
        self.expiry = datetime(2029, 1, 1, tzinfo=timezone.utc)

    def to_json(self):
        return json.dumps({
            'token': self.token,
            'refresh_token': self.refresh_token,
            'client_id': self.client_id,
            'client_secret': self.client_secret,
            'scopes': self.scopes,
            'token_uri': 'https://oauth2.googleapis.com/token',
            'expiry': self.expiry.isoformat(),
        })
`);
  fs.writeFileSync(path.join(transportDir, 'requests.py'), 'class Request:\n    pass\n');
  fs.writeFileSync(path.join(dir, 'keyring.py'), `
import os
def get_password(service, username):
    return os.environ['FAKE_KEYRING_JSON']
`);
  const savePath = path.join(dir, 'saved.json');
  const env = {
    ...process.env,
    PYTHONPATH: dir + (process.env.PYTHONPATH ? path.delimiter + process.env.PYTHONPATH : ''),
    FAKE_KEYRING_JSON: JSON.stringify(initial),
    FAKE_SAVE_PATH: savePath,
    FAKE_REFRESH_ERROR: mode === 'invalid-grant' ? 'invalid_grant' : '',
    FAKE_SAVE_ERROR: mode === 'save-error' ? '1' : '',
    FAKE_READBACK_STALE: mode === 'stale-readback' ? '1' : '',
  };
  return { dir, savePath, env };
}

function runPythonForce(fake) {
  return spawnSync(resolveOfficialCliPython(), [HELPER, '--force-refresh'], {
    encoding: 'utf8',
    timeout: 15000,
    env: fake.env,
  });
}

test('Python force refresh rotates, saves, reads back, and allow-lists output', { skip: process.platform === 'win32' }, () => {
  const fake = makePythonForceEnvironment();
  try {
    const result = runPythonForce(fake);
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.deepEqual(Object.keys(output).sort(), ['expiry_ms', 'scopes', 'token']);
    assert.equal(output.token, 'synthetic-new-access');
    assert.equal(output.expiry_ms, Date.UTC(2029, 0, 1));
    assert.equal(fs.existsSync(fake.savePath), true);
    const saved = JSON.parse(fs.readFileSync(fake.savePath, 'utf8'));
    assert.equal(saved.token, 'synthetic-new-access');
    assert.equal(result.stdout.includes('synthetic-new-refresh'), false);
    assert.equal(result.stdout.includes('synthetic-client-secret'), false);
    assert.equal(result.stderr.includes('synthetic-new-refresh'), false);
  } finally {
    fs.rmSync(fake.dir, { recursive: true, force: true });
  }
});

test('Python force refresh failures do not emit tokens or save successfully', { skip: process.platform === 'win32' }, async (t) => {
  for (const [mode, expected] of [
    ['invalid-grant', 8],
    ['missing-refresh', 9],
    ['save-error', 10],
    ['stale-readback', 10],
  ]) {
    await t.test(mode, () => {
      const fake = makePythonForceEnvironment(mode);
      try {
        const result = runPythonForce(fake);
        assert.equal(result.status, expected, result.stderr);
        assert.equal(result.stdout, '');
        assert.equal(result.stdout.includes('synthetic-new-access'), false);
        assert.equal(result.stderr.includes('synthetic-new-refresh'), false);
        if (mode === 'invalid-grant' || mode === 'missing-refresh' || mode === 'save-error') {
          assert.equal(fs.existsSync(fake.savePath), false);
        }
      } finally {
        fs.rmSync(fake.dir, { recursive: true, force: true });
      }
    });
  }
});

function writeState(dir, name, value) {
  fs.writeFileSync(path.join(dir, name), JSON.stringify(value), { mode: 0o600 });
  fs.chmodSync(path.join(dir, name), 0o600);
}

async function waitFor(predicate, timeoutMs = 1000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail('condition did not become true before timeout');
}

test('new-account CLI flow requires confirmation, binds wildcard identity, and imports only after success', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-new-account-test-'));
  const tempRoot = path.join(dir, 'tmp');
  const home = path.join(dir, 'home');
  fs.mkdirSync(tempRoot);
  fs.mkdirSync(home);
  const accountStore = createAccountStore({
    accountsPath: path.join(dir, 'accounts.json'),
    tokenPath: path.join(dir, 'token.json'),
    syncLegacyMirror: false,
    lockRetryMs: 2,
  });
  const imports = [];
  let refreshCalled = false;
  const spawnImpl = (command, args) => {
    const child = new EventEmitter();
    child.exitCode = null;
    child.signalCode = null;
    child.kill = () => true;
    setImmediate(() => {
      const sessionDir = args[4];
      writeState(sessionDir, 'helper.pid', {
        pid: 4242,
        started_at: 'Sat Dec 19 11:00:00 2026',
        executable: '/usr/bin/python3',
      });
      child.exitCode = 0;
      child.emit('close', 0);
    });
    return child;
  };
  const manager = createOfficialCliReauthManager({
    accountStore,
    env: { ANTIGRAVITY_SIDECAR_UI_TOKEN: 'synthetic-ui-token', COLAB_CLI_PYTHON: '/synthetic/python' },
    home,
    tempRoot,
    platform: 'darwin',
    spawnImpl,
    helperScriptPath: REAUTH_HELPER,
    pollIntervalMs: 5,
    importAccount: async (options) => {
      imports.push(options);
      return { id: EMAIL };
    },
    refreshAccount: async () => {
      refreshCalled = true;
      throw new Error('existing-account refresh must not be used');
    },
  });
  try {
    assert.throws(
      () => manager.start({ newAccount: true, confirmReplace: false, quotaProjectId: 'test-project' }),
      (error) => error.code === CLI_REAUTH_ERROR_CODES.CONFIRM_REQUIRED,
    );
    assert.deepEqual(fs.readdirSync(tempRoot), []);

    const started = manager.start({ newAccount: true, confirmReplace: true, quotaProjectId: 'test-project' });
    assert.equal(started.accountId, '');
    assert.equal(manager.isAccountActive(EMAIL), true);
    const sessionDir = path.join(tempRoot, started.sessionId);
    const running = JSON.parse(fs.readFileSync(path.join(sessionDir, 'running'), 'utf8'));
    assert.equal(running.account_id, '*');

    writeState(sessionDir, CLI_REAUTH_STATE_FILES.success, {
      status: 'success',
      completed_at: new Date().toISOString(),
    });
    await waitFor(() => manager.status().status === 'success');
    assert.equal(imports.length, 1);
    assert.equal(imports[0].force, true);
    assert.equal(imports[0].quotaProjectId, 'test-project');
    assert.equal(imports[0].forceOfficialRefresh, undefined);
    assert.equal(refreshCalled, false);
    assert.equal(manager.status().accountId, EMAIL);
    assert.equal(fs.existsSync(sessionDir), false);
  } finally {
    await manager.shutdown().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('guest CLI entry and early-401 guards are wired without a credential HTTP route', () => {
  const html = fs.readFileSync(path.join(ROOT, 'sidecars/colab/index.html'), 'utf8');
  const main = fs.readFileSync(path.join(ROOT, 'sidecars/colab/main.mjs'), 'utf8');
  const overview = fs.readFileSync(path.join(ROOT, 'sidecars/colab/native-overview.mjs'), 'utf8');
  assert.match(html, /id="oauthModeCliTab"/);
  assert.match(html, /payload\.confirm_replace_cli = true/);
  assert.match(html, /officialCliAvailable/);
  assert.match(main, /newAccount: true/);
  assert.match(main, /confirmReplace: true/);
  assert.match(main, /shouldForceOfficialRefresh\(res\.status, acc\)/);
  assert.match(main, /getOfficialRefreshGapMs\(4000\)/);
  assert.match(main, /official_cli_available: isOfficialCliLoginAvailable\(\)/);
  assert.match(overview, /oauth_mode: cliNew \? 'cli-new' : 'auto'/);
  assert.equal(/app\.api\([^\n]*(?:credential|import|code|token)/i.test(main), false);
});
