import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveOfficialCliPython } from '../sidecars/colab/official-colab-cli-auth.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HELPER = path.join(ROOT, 'sidecars/colab', 'official_cli_access_token.py');
const ACCESS_TOKEN = 'synthetic' + '-access-token';
const REFRESH_TOKEN = 'synthetic' + '-refresh-token';
const CLIENT_SECRET = 'synthetic' + '-client-secret';

function makeFakeModules(dir) {
  fs.mkdirSync(path.join(dir, 'colab_cli'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'colab_cli', '__init__.py'), '');
  fs.writeFileSync(path.join(dir, 'keyring.py'), `
def get_password(service, username):
    return 'synthetic-keyring-value'
`);
  fs.writeFileSync(path.join(dir, 'colab_cli', 'auth.py'), `
import os
from datetime import datetime
from google.oauth2.credentials import Credentials
from google.auth.transport.requests import AuthorizedSession

class AuthProvider:
    OAUTH2 = 'oauth2'

def _run_remote_flow(*args, **kwargs):
    raise AssertionError('interactive flow should have been blocked')

def get_credentials(provider=None):
    if os.environ.get('FAKE_INTERACTIVE') == '1':
        _run_remote_flow()
    credentials = Credentials(
        token='${ACCESS_TOKEN}',
        refresh_token='${REFRESH_TOKEN}',
        token_uri='https://oauth2.googleapis.com/token',
        client_id='synthetic-client-id',
        client_secret='${CLIENT_SECRET}',
        scopes=[
            'openid',
            'https://www.googleapis.com/auth/userinfo.email',
            'https://www.googleapis.com/auth/colaboratory',
        ],
        expiry=datetime(2029, 1, 1, 9, 0, 0),
    )
    if os.environ.get('FAKE_DIRECT') == '1':
        return credentials
    return AuthorizedSession(credentials)
`);
}

function runHelper(dir, extraEnv = {}) {
  const python = resolveOfficialCliPython();
  return spawnSync(python, [HELPER], {
    encoding: 'utf8',
    timeout: 15_000,
    env: {
      ...process.env,
      PYTHONPATH: dir + (process.env.PYTHONPATH ? path.delimiter + process.env.PYTHONPATH : ''),
      TZ: 'Asia/Shanghai',
      ...extraEnv,
    },
  });
}

test('helper supports the official AuthorizedSession shape and emits UTC epoch without refresh secrets', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-helper-session-test-'));
  try {
    makeFakeModules(dir);
    const result = runHelper(dir);
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.deepEqual(Object.keys(output).sort(), ['expiry_ms', 'scopes', 'token']);
    assert.equal(output.token, ACCESS_TOKEN);
    assert.equal(output.expiry_ms, Date.UTC(2029, 0, 1, 9, 0, 0));
    assert.equal(output.scopes.includes('https://www.googleapis.com/auth/colaboratory'), true);
    assert.equal(result.stdout.includes(REFRESH_TOKEN), false);
    assert.equal(result.stdout.includes(CLIENT_SECRET), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('helper also accepts direct Credentials and blocks interactive authentication', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-helper-direct-test-'));
  try {
    makeFakeModules(dir);
    const direct = runHelper(dir, { FAKE_DIRECT: '1' });
    assert.equal(direct.status, 0, direct.stderr);
    assert.equal(JSON.parse(direct.stdout).token, ACCESS_TOKEN);

    const interactive = runHelper(dir, { FAKE_INTERACTIVE: '1' });
    assert.equal(interactive.status, 4, interactive.stderr);
    assert.equal(interactive.stdout, '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
