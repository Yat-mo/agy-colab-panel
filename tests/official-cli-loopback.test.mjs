import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { runColabLogin, runLoopbackHelper, sanitizeLoopbackEnv } from '../colab-login.mjs';
import { IMPORT_ERROR_CODES, OfficialCliAuthError, formatImportError } from '../sidecars/colab/official-colab-cli-auth.mjs';

const PYTHON = path.join(os.homedir(), '.local/share/uv/tools/google-colab-cli/bin/python');
const SCOPES = [
  'openid',
  'https://www.googleapis.com/auth/userinfo.profile',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/cloud-platform',
  'https://www.googleapis.com/auth/colaboratory',
  'https://www.googleapis.com/auth/drive.file',
];

async function createProvider({ wrongState = false, scopes = SCOPES, colabHtml = false, colabStatus = 200, colabReason = '' } = {}) {
  const state = { authQueries: [], tokenParams: null, tokenClientAuthenticated: false, userinfoCalls: 0, colabCalls: 0, colabQuotaProject: '' };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/auth') {
      const query = Object.fromEntries(url.searchParams);
      state.authQueries.push(query);
      const callback = new URL(query.redirect_uri);
      callback.searchParams.set('code', 'synthetic-authorization-code');
      callback.searchParams.set('state', wrongState ? 'wrong-state' : query.state);
      res.writeHead(302, { Location: callback.toString() });
      res.end();
      return;
    }
    if (url.pathname === '/token') {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        const params = new URLSearchParams(body);
        state.tokenParams = Object.fromEntries(params);
        state.tokenClientAuthenticated = Boolean(params.get('client_id') || req.headers.authorization);
        if (params.get('grant_type') !== 'authorization_code' ||
            params.get('code') !== 'synthetic-authorization-code' ||
            !params.get('code_verifier') || !params.get('redirect_uri')) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end('{}');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          access_token: 'synthetic-access-token',
          refresh_token: 'synthetic-refresh-token',
          token_type: 'Bearer',
          expires_in: 3600,
          scope: scopes.join(' '),
        }));
      });
      return;
    }
    if (url.pathname === '/userinfo') {
      state.userinfoCalls += 1;
      if (req.headers.authorization !== 'Bearer synthetic-access-token') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end('{}');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ email: 'synthetic@example.com', email_verified: true }));
      return;
    }
    if (url.pathname === '/subscription') {
      state.colabCalls += 1;
      state.colabQuotaProject = req.headers['x-goog-user-project'] || '';
      if (state.colabQuotaProject !== 'synthetic-project') {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { status: 'PERMISSION_DENIED', details: [{ reason: 'SERVICE_DISABLED' }] } }));
        return;
      }
      if (req.headers.authorization !== 'Bearer synthetic-access-token') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end('{}');
        return;
      }
      if (colabStatus !== 200) {
        res.writeHead(colabStatus, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          error: {
            status: 'PERMISSION_DENIED',
            message: 'sensitive-upstream-message',
            details: colabReason ? [{ reason: colabReason, metadata: { consumer: 'sensitive-project' } }] : [],
          },
        }));
        return;
      }
      if (colabHtml) {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html><body>not the Colab API</body></html>');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    state,
    port: server.address().port,
    close: () => new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections?.();
    }),
  };
}

function createFakeEnvironment(provider, scopes = SCOPES) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-loopback-test-'));
  const home = path.join(dir, 'home');
  const packageDir = path.join(dir, 'colab_cli');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(packageDir, { recursive: true });
  fs.writeFileSync(path.join(packageDir, '__init__.py'), '');
  fs.writeFileSync(path.join(packageDir, 'auth.py'), `
import os
from pathlib import Path
PUBLIC_SCOPES = ${JSON.stringify(scopes)}
def _save_token_to_keyring(token_json):
    Path(os.environ['FAKE_KEYRING_PATH']).write_text(token_json)
`);
  const configPath = path.join(dir, 'oauth_config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    installed: {
      client_id: 'synthetic-client-id',
      client_secret: 'synthetic-client-secret',
      auth_uri: `http://127.0.0.1:${provider.port}/auth`,
      token_uri: `http://127.0.0.1:${provider.port}/token`,
      redirect_uris: ['http://127.0.0.1'],
    },
  }));
  const keyringPath = path.join(dir, 'fake-keyring.json');
  const env = {
    ...process.env,
    HOME: home,
    PYTHONPATH: dir + (process.env.PYTHONPATH ? path.delimiter + process.env.PYTHONPATH : ''),
    FAKE_KEYRING_PATH: keyringPath,
    COLAB_QUOTA_PROJECT: 'synthetic-project',
    ALMA_ALLOW_INSECURE_OAUTH_TEST: '1',
    OAUTHLIB_INSECURE_TRANSPORT: '1',
    COLAB_LOOPBACK_USERINFO_URL: `http://127.0.0.1:${provider.port}/userinfo`,
    COLAB_LOOPBACK_COLAB_URL: `http://127.0.0.1:${provider.port}/subscription`,
  };
  return { dir, home, configPath, keyringPath, env };
}

async function runSyntheticLogin(provider, fake, { onImport } = {}) {
  let importCalled = false;
  const result = await runColabLogin([
    '--data-dir', path.join(fake.dir, 'panel-data'),
    '--python', PYTHON,
    '--config', fake.configPath,
    '--timeout', '20',
  ], {
    env: fake.env,
    allowInsecureOAuthTest: true,
    home: fake.home,
    logger: { log() {}, error() {} },
    openImpl: async (url) => {
      const response = await fetch(url, { redirect: 'follow' });
      await response.text();
    },
    runImport: async (args) => {
      importCalled = true;
      await onImport?.(args);
      return {
        ok: true,
        account: { email: 'synthetic@example.com', expiry_date: Date.now() + 3600_000 },
        dataDir: args[1],
      };
    },
  });
  return { result, importCalled: () => importCalled };
}

test('loopback login completes browser callback, PKCE, validation, keyring write, then import', { timeout: 60_000 }, async () => {
  const provider = await createProvider();
  const fake = createFakeEnvironment(provider);
  try {
    const { result, importCalled } = await runSyntheticLogin(provider, fake, {
      onImport: (args) => {
        assert.equal(args[args.indexOf('--quota-project') + 1], 'synthetic-project');
      },
    });
    assert.equal(result.loopback, true);
    assert.equal(importCalled(), true);
    assert.equal(provider.state.authQueries.length, 1);
    assert.ok(provider.state.authQueries[0].code_challenge);
    assert.equal(provider.state.authQueries[0].code_challenge_method, 'S256');
    assert.ok(provider.state.tokenParams.code_verifier);
    assert.equal(provider.state.tokenClientAuthenticated, true);
    assert.equal(provider.state.userinfoCalls, 1);
    assert.equal(provider.state.colabCalls, 1);
    assert.equal(provider.state.colabQuotaProject, 'synthetic-project');
    const panelConfig = JSON.parse(fs.readFileSync(path.join(fake.dir, 'panel-data', 'config.json'), 'utf8'));
    assert.equal(panelConfig.quota_project_id, 'synthetic-project');
    const saved = JSON.parse(fs.readFileSync(fake.keyringPath, 'utf8'));
    assert.equal(saved.refresh_token, 'synthetic-refresh-token');
    assert.equal(saved.client_id, 'synthetic-client-id');
    assert.ok(saved.scopes.includes('https://www.googleapis.com/auth/colaboratory'));
  } finally {
    await provider.close();
    fs.rmSync(fake.dir, { recursive: true, force: true });
  }
});

test('import failure after successful login is reported as partial success, not OAuth failure', { timeout: 60_000 }, async () => {
  const provider = await createProvider();
  const fake = createFakeEnvironment(provider);
  try {
    await assert.rejects(
      runSyntheticLogin(provider, fake, {
        onImport: () => {
          throw new OfficialCliAuthError(IMPORT_ERROR_CODES.CLIENT_IDENTITY_CONFLICT);
        },
      }),
      (error) => {
        assert.equal(error.code, IMPORT_ERROR_CODES.IMPORT_AFTER_LOGIN_FAILED);
        assert.equal(error.causeCode, IMPORT_ERROR_CODES.CLIENT_IDENTITY_CONFLICT);
        assert.ok(error.message.includes('--force'));
        assert.ok(formatImportError(error).includes('--force'));
        return true;
      }
    );
    assert.equal(fs.existsSync(fake.keyringPath), true);
  } finally {
    await provider.close();
    fs.rmSync(fake.dir, { recursive: true, force: true });
  }
});

test('loopback state mismatch aborts before keyring write and import', { timeout: 60_000 }, async () => {
  const provider = await createProvider({ wrongState: true });
  const fake = createFakeEnvironment(provider);
  let importCalled = false;
  try {
    await assert.rejects(
      runColabLogin([
        '--data-dir', path.join(fake.dir, 'panel-data'),
        '--python', PYTHON,
        '--config', fake.configPath,
        '--timeout', '20',
      ], {
        env: fake.env,
        allowInsecureOAuthTest: true,
        home: fake.home,
        logger: { log() {}, error() {} },
        openImpl: async (url) => {
          const response = await fetch(url, { redirect: 'follow' });
          await response.text();
        },
        runImport: async () => {
          importCalled = true;
          return { ok: true };
        },
      }),
      (error) => error.code === IMPORT_ERROR_CODES.LOOPBACK_STATE_MISMATCH
    );
    assert.equal(importCalled, false);
    assert.equal(fs.existsSync(fake.keyringPath), false);
  } finally {
    await provider.close();
    fs.rmSync(fake.dir, { recursive: true, force: true });
  }
});

test('missing Colab scope aborts before validation, keyring write, and import', { timeout: 60_000 }, async () => {
  const provider = await createProvider({ scopes: ['openid'] });
  const fake = createFakeEnvironment(provider);
  let importCalled = false;
  try {
    await assert.rejects(
      runColabLogin([
        '--data-dir', path.join(fake.dir, 'panel-data'),
        '--python', PYTHON,
        '--config', fake.configPath,
        '--timeout', '20',
      ], {
        env: fake.env,
        allowInsecureOAuthTest: true,
        home: fake.home,
        logger: { log() {}, error() {} },
        openImpl: async (url) => {
          const response = await fetch(url, { redirect: 'follow' });
          await response.text();
        },
        runImport: async () => {
          importCalled = true;
          return { ok: true };
        },
      }),
      (error) => error.code === IMPORT_ERROR_CODES.MISSING_REQUIRED_SCOPE
    );
    assert.equal(importCalled, false);
    assert.ok(provider.state.authQueries[0].scope.includes('https://www.googleapis.com/auth/colaboratory'));
    assert.equal(provider.state.userinfoCalls, 0);
    assert.equal(provider.state.colabCalls, 0);
    assert.equal(fs.existsSync(fake.keyringPath), false);
  } finally {
    await provider.close();
    fs.rmSync(fake.dir, { recursive: true, force: true });
  }
});

test('an explicit missing config path fails instead of silently using the built-in client', { timeout: 60_000 }, async () => {
  const provider = await createProvider();
  const fake = createFakeEnvironment(provider);
  let importCalled = false;
  try {
    await assert.rejects(
      runColabLogin([
        '--data-dir', path.join(fake.dir, 'panel-data'),
        '--python', PYTHON,
        '--config', path.join(fake.dir, 'missing-oauth-config.json'),
        '--timeout', '20',
      ], {
        env: fake.env,
        allowInsecureOAuthTest: true,
        home: fake.home,
        logger: { log() {}, error() {} },
        runImport: async () => {
          importCalled = true;
          return { ok: true };
        },
      }),
      (error) => error.code === IMPORT_ERROR_CODES.LOOPBACK_CONFIG_INVALID
    );
    assert.equal(importCalled, false);
    assert.equal(provider.state.authQueries.length, 0);
    assert.equal(fs.existsSync(fake.keyringPath), false);
  } finally {
    await provider.close();
    fs.rmSync(fake.dir, { recursive: true, force: true });
  }
});

test('an HTML 200 response is not accepted as Colab API validation', { timeout: 60_000 }, async () => {
  const provider = await createProvider({ colabHtml: true });
  const fake = createFakeEnvironment(provider);
  try {
    await assert.rejects(
      runSyntheticLogin(provider, fake),
      (error) => error.code === IMPORT_ERROR_CODES.COLAB_PERMISSION_DENIED
    );
    assert.equal(provider.state.colabCalls, 1);
    assert.equal(fs.existsSync(fake.keyringPath), false);
  } finally {
    await provider.close();
    fs.rmSync(fake.dir, { recursive: true, force: true });
  }
});

test('Colab HTTP status is preserved in safe CLI diagnostics without response bodies', { timeout: 60_000 }, async () => {
  const provider = await createProvider({ colabStatus: 403, colabReason: 'SERVICE_DISABLED' });
  const fake = createFakeEnvironment(provider);
  try {
    await assert.rejects(
      runSyntheticLogin(provider, fake),
      (error) => {
        assert.equal(error.code, IMPORT_ERROR_CODES.COLAB_PERMISSION_DENIED);
        assert.equal(error.httpStatus, 403);
        assert.equal(error.colabErrorReason, 'SERVICE_DISABLED');
        assert.ok(formatImportError(error).includes('HTTP 403'));
        assert.ok(formatImportError(error).includes('SERVICE_DISABLED'));
        assert.equal(formatImportError(error).includes('sensitive-upstream-message'), false);
        assert.equal(formatImportError(error).includes('sensitive-project'), false);
        return true;
      }
    );
    assert.equal(fs.existsSync(fake.keyringPath), false);
  } finally {
    await provider.close();
    fs.rmSync(fake.dir, { recursive: true, force: true });
  }
});

test('quota project is required and validated before opening a browser', async (t) => {
  for (const [name, value, expectedCode] of [
    ['missing', '', IMPORT_ERROR_CODES.QUOTA_PROJECT_REQUIRED],
    ['invalid', 'INVALID_ID', IMPORT_ERROR_CODES.QUOTA_PROJECT_INVALID],
  ]) {
    await t.test(name, async () => {
      const provider = await createProvider();
      const fake = createFakeEnvironment(provider);
      let importCalled = false;
      try {
        if (value) fake.env.COLAB_QUOTA_PROJECT = value;
        else delete fake.env.COLAB_QUOTA_PROJECT;
        await assert.rejects(
          runColabLogin([
            '--data-dir', path.join(fake.dir, 'panel-data'),
            '--python', PYTHON,
            '--config', fake.configPath,
            '--timeout', '20',
          ], {
            env: fake.env,
            allowInsecureOAuthTest: true,
            home: fake.home,
            logger: { log() {}, error() {} },
            runImport: async () => {
              importCalled = true;
              return { ok: true };
            },
          }),
          (error) => error.code === expectedCode
        );
        assert.equal(importCalled, false);
        assert.equal(provider.state.authQueries.length, 0);
        assert.equal(fs.existsSync(fake.keyringPath), false);
      } finally {
        await provider.close();
        fs.rmSync(fake.dir, { recursive: true, force: true });
      }
    });
  }
});

test('production removes loopback test switches while explicit test mode preserves them', () => {
  const env = {
    ALMA_ALLOW_INSECURE_OAUTH_TEST: '1',
    OAUTHLIB_INSECURE_TRANSPORT: '1',
    COLAB_LOOPBACK_USERINFO_URL: 'https://example.invalid/userinfo',
    COLAB_LOOPBACK_COLAB_URL: 'https://example.invalid/subscription',
    KEEP_ME: 'yes',
  };
  const cleaned = sanitizeLoopbackEnv(env);
  assert.equal(cleaned.ALMA_ALLOW_INSECURE_OAUTH_TEST, undefined);
  assert.equal(cleaned.OAUTHLIB_INSECURE_TRANSPORT, undefined);
  assert.equal(cleaned.COLAB_LOOPBACK_USERINFO_URL, undefined);
  assert.equal(cleaned.COLAB_LOOPBACK_COLAB_URL, undefined);
  assert.equal(cleaned.KEEP_ME, 'yes');
  assert.equal(env.ALMA_ALLOW_INSECURE_OAUTH_TEST, '1');
  const allowed = sanitizeLoopbackEnv(env, { allowInsecureOAuthTest: true });
  assert.equal(allowed.ALMA_ALLOW_INSECURE_OAUTH_TEST, '1');
  assert.equal(allowed.COLAB_LOOPBACK_COLAB_URL, 'https://example.invalid/subscription');
});

test('hard timeout sends SIGKILL after SIGTERM and waits for process exit', async () => {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  const signals = [];
  child.kill = (signal) => {
    signals.push(signal);
    if (signal === 'SIGKILL') {
      setImmediate(() => {
        child.emit('exit', null, 'SIGKILL');
        child.stdout.end();
        child.stderr.end();
      });
    }
    return true;
  };
  const startedAt = Date.now();
  await assert.rejects(
    runLoopbackHelper({
      pythonPath: '/fake/python',
      helperScriptPath: '/fake/helper.py',
      configPath: '',
      timeoutSeconds: 0,
      hardTimeoutGraceMs: 10,
      killGraceMs: 20,
      env: {},
      spawnImpl: () => child,
      openImpl: () => {},
      platform: 'darwin',
      logger: { log() {}, error() {} },
      noOpen: true,
    }),
    (error) => error.code === IMPORT_ERROR_CODES.LOOPBACK_TIMEOUT
  );
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
  assert.ok(Date.now() - startedAt >= 25);
});

test('default Colab validation uses the official colaboratory host', () => {
  const helper = fs.readFileSync(new URL('../sidecars/colab/official_cli_loopback_login.py', import.meta.url), 'utf8');
  assert.ok(helper.includes('https://colaboratory.googleapis.com/v1beta/subscription'));
  assert.equal(helper.includes('https://colab.googleapis.com/v1beta/subscription'), false);
});
