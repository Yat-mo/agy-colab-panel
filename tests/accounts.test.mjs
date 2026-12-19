import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createAccountStore,
  decodeJwtEmail,
  deriveAccountLabel,
  escapeHtml,
  hasUsableAccountToken,
  normalizeAccountEntry,
  resolveAccountFromStore,
  writeJsonSafe,
} from '../sidecars/colab/accounts.mjs';

function makeTempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-acc-test-'));
  const accountsPath = path.join(dir, 'accounts.json');
  const tokenPath = path.join(dir, 'token.json');
  const storeApi = createAccountStore({
    accountsPath,
    tokenPath,
    defaultScope: 'openid https://www.googleapis.com/auth/userinfo.email',
  });
  return { dir, accountsPath, tokenPath, storeApi };
}

test('escapeHtml escapes all HTML special characters', () => {
  assert.equal(escapeHtml(`<script>"a" & 'b'</script>`), '&lt;script&gt;&quot;a&quot; &amp; &#39;b&#39;&lt;/script&gt;');
  assert.equal(escapeHtml(null), '');
});

test('decodeJwtEmail extracts lowercase email from JWT payload', () => {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ email: 'Alice.Test@Example.COM' })).toString('base64url');
  assert.equal(decodeJwtEmail(`${header}.${payload}.sig`), 'alice.test@example.com');
  assert.equal(decodeJwtEmail('invalid'), '');
});

test('deriveAccountLabel derives prefix from email', () => {
  assert.equal(deriveAccountLabel('Researcher@gmail.com'), 'researcher');
  assert.equal(deriveAccountLabel(''), 'Colab 账号');
});

test('writeJsonSafe handles rapid sequential writes cleanly without leftover tmp files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-write-test-'));
  try {
    const file = path.join(dir, 'state.json');
    for (let i = 0; i < 10; i++) {
      writeJsonSafe(file, { step: i });
    }
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(parsed.step, 9);
    const leftovers = fs.readdirSync(dir).filter((f) => f.endsWith('.tmp'));
    assert.deepEqual(leftovers, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('writeJsonSafe forces POSIX directory 0700 and file 0600 on new and existing files', { skip: process.platform === 'win32' }, () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-mode-test-'));
  const dir = path.join(parent, 'private');
  const file = path.join(dir, 'accounts.json');
  try {
    fs.mkdirSync(dir, { mode: 0o755 });
    fs.chmodSync(dir, 0o755);
    fs.writeFileSync(file, '{"old":true}', { mode: 0o644 });
    fs.chmodSync(file, 0o644);
    writeJsonSafe(file, { fresh: true });
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    fs.chmodSync(dir, 0o755);
    fs.chmodSync(file, 0o644);
    writeJsonSafe(file, { fresh: false });
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('writeJsonSafe chmods existing destination after rename-failure direct-write fallback', { skip: process.platform === 'win32' }, () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-fallback-test-'));
  const dir = path.join(parent, 'private');
  const file = path.join(dir, 'accounts.json');
  try {
    fs.mkdirSync(dir, { mode: 0o755 });
    fs.writeFileSync(file, '{"old":true}', { mode: 0o644 });
    fs.chmodSync(dir, 0o755);
    fs.chmodSync(file, 0o644);
    const fsImpl = {
      ...fs,
      renameSync() {
        const error = new Error('synthetic rename failure');
        error.code = 'EPERM';
        throw error;
      },
    };
    writeJsonSafe(file, { fallback: true }, { fsImpl, platform: 'linux' });
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { fallback: true });
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.readdirSync(dir).some((name) => name.endsWith('.tmp')), false);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('writeJsonSafe retains Windows non-chmod fallback behavior', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-colab-windows-test-'));
  const file = path.join(parent, 'state.json');
  const chmodCalls = [];
  try {
    const fsImpl = {
      ...fs,
      chmodSync(target, mode) {
        chmodCalls.push([target, mode]);
      },
      renameSync() {
        const error = new Error('synthetic Windows rename failure');
        error.code = 'EBUSY';
        throw error;
      },
    };
    writeJsonSafe(file, { windows: true }, { fsImpl, platform: 'win32' });
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { windows: true });
    assert.deepEqual(chmodCalls, []);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('legacy token.json migrates automatically into accounts.json and hydrates email without duplicates', () => {
  const { dir, accountsPath, tokenPath, storeApi } = makeTempStore();
  try {
    fs.writeFileSync(
      tokenPath,
      JSON.stringify({
        access_token: 'legacy-access',
        refresh_token: 'legacy-refresh',
        expiry_date: Date.now() + 3600_000,
      }),
      'utf8'
    );

    const migrated = storeApi.loadAccountsStore();
    assert.equal(migrated.accounts.length, 1);
    assert.equal(migrated.active_account_id, 'default');
    assert.equal(migrated.accounts[0].label, '默认账号');
    assert.equal(fs.existsSync(accountsPath), true);

    const hydrated = storeApi.hydrateLegacyAccountEmail('default', 'owner@gmail.com');
    assert.equal(hydrated.previousId, 'default');
    assert.equal(hydrated.account.id, 'owner@gmail.com');
    assert.equal(hydrated.account.email, 'owner@gmail.com');
    assert.equal(hydrated.account.label, 'owner');

    const reloaded = storeApi.loadAccountsStore();
    assert.equal(reloaded.accounts.length, 1);
    assert.equal(reloaded.active_account_id, 'owner@gmail.com');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveAccountFromStore supports exact, alias, trailing punctuation, local-part, and rejects ambiguous partials', () => {
  const store = {
    version: 1,
    active_account_id: 'alice@gmail.com',
    accounts: [
      normalizeAccountEntry({
        id: 'alice@gmail.com',
        email: 'alice@gmail.com',
        label: '主号',
        aliases: ['main', 'pro'],
        access_token: 'tok-a',
        refresh_token: 'ref-a',
      }),
      normalizeAccountEntry({
        id: 'bob.lab@example.com',
        email: 'bob.lab@example.com',
        label: '备用号',
        aliases: ['backup'],
        access_token: 'tok-b',
        refresh_token: 'ref-b',
      }),
      normalizeAccountEntry({
        id: 'bob.dev@example.com',
        email: 'bob.dev@example.com',
        label: '开发号',
        access_token: 'tok-c',
        refresh_token: 'ref-c',
      }),
    ],
  };

  assert.equal(resolveAccountFromStore(store, null)?.id, 'alice@gmail.com');
  assert.equal(resolveAccountFromStore(store, '主号。')?.id, 'alice@gmail.com');
  assert.equal(resolveAccountFromStore(store, 'BACKUP')?.id, 'bob.lab@example.com');
  assert.equal(resolveAccountFromStore(store, 'bob.dev')?.id, 'bob.dev@example.com');
  assert.equal(resolveAccountFromStore(store, '开发')?.id, 'bob.dev@example.com');
  // "bob" matches both bob.lab and bob.dev -> ambiguous -> null
  assert.equal(resolveAccountFromStore(store, 'bob'), null);
});

test('multi-account upsert, switch, remove, and legacy token.json mirror sync', () => {
  const { dir, tokenPath, storeApi } = makeTempStore();
  try {
    storeApi.upsertAccount({
      id: 'a@example.com',
      email: 'a@example.com',
      label: 'A',
      access_token: 'tok-a',
      refresh_token: 'ref-a',
      expiry_date: Date.now() + 60_000,
    });
    storeApi.upsertAccount({
      id: 'b@example.com',
      email: 'b@example.com',
      label: 'B',
      access_token: 'tok-b',
      refresh_token: 'ref-b',
      expiry_date: Date.now() + 60_000,
    });

    assert.equal(storeApi.getActiveAccount()?.id, 'b@example.com');
    assert.equal(JSON.parse(fs.readFileSync(tokenPath, 'utf8')).access_token, 'tok-b');

    storeApi.setActiveAccount('a');
    assert.equal(storeApi.getActiveAccount()?.id, 'a@example.com');
    assert.equal(JSON.parse(fs.readFileSync(tokenPath, 'utf8')).access_token, 'tok-a');

    const { removed, store } = storeApi.removeAccount('a@example.com');
    assert.equal(removed?.id, 'a@example.com');
    assert.equal(store.active_account_id, 'b@example.com');
    assert.equal(JSON.parse(fs.readFileSync(tokenPath, 'utf8')).access_token, 'tok-b');

    storeApi.clearAllTokens();
    assert.equal(hasUsableAccountToken(storeApi.getActiveAccount()), false);
    assert.equal(fs.existsSync(tokenPath), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('per-account custom OAuth credentials persist and survive clearGlobalBoundTokens', () => {
  const { dir, storeApi } = makeTempStore();
  try {
    storeApi.upsertAccount({
      id: 'shared@example.com',
      email: 'shared@example.com',
      label: 'Shared',
      access_token: 'tok-shared',
      refresh_token: 'ref-shared',
      expiry_date: Date.now() + 60_000,
    });
    storeApi.upsertAccount({
      id: 'custom@example.com',
      email: 'custom@example.com',
      label: 'Custom',
      client_id: 'custom-client-123.apps.googleusercontent.com',
      client_secret: 'GOCSPX-custom',
      quota_project_id: 'proj-custom',
      access_token: 'tok-custom',
      refresh_token: 'ref-custom',
      expiry_date: Date.now() + 60_000,
    });

    const cleared = storeApi.clearGlobalBoundTokens();
    assert.deepEqual(cleared, ['shared@example.com']);

    const sharedAcc = storeApi.resolveAccount('shared@example.com');
    const customAcc = storeApi.resolveAccount('custom@example.com');
    assert.equal(hasUsableAccountToken(sharedAcc), false);
    assert.equal(hasUsableAccountToken(customAcc), true);
    assert.equal(customAcc.client_id, 'custom-client-123.apps.googleusercontent.com');
    assert.equal(customAcc.client_secret, 'GOCSPX-custom');
    assert.equal(customAcc.quota_project_id, 'proj-custom');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('syncLegacyMirror false writes only accounts.json and explicit empty secrets clear old values', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-no-mirror-test-'));
  const accountsPath = path.join(dir, 'accounts.json');
  const tokenPath = path.join(dir, 'token.json');
  const store = createAccountStore({ accountsPath, tokenPath, syncLegacyMirror: false, lockRetryMs: 2 });
  try {
    store.upsertAccount({
      id: 'user@example.com',
      email: 'user@example.com',
      access_token: 'old-access',
      refresh_token: 'old-refresh',
      client_id: 'old-client',
      client_secret: 'old-secret',
      auth_source: 'other-login',
    });
    fs.writeFileSync(tokenPath, JSON.stringify({ access_token: 'old-access', refresh_token: 'old-refresh' }));
    store.upsertAccount({
      id: 'user@example.com',
      email: 'user@example.com',
      access_token: 'new-access',
      refresh_token: '',
      client_id: '',
      client_secret: '',
      auth_source: 'google-colab-cli-access-token',
      expiry_date: Date.now() + 60_000,
    });
    const saved = store.resolveAccount('user@example.com');
    assert.equal(saved.access_token, 'new-access');
    assert.equal(saved.refresh_token, '');
    assert.equal(saved.client_id, '');
    assert.equal(saved.client_secret, '');
    assert.equal(fs.existsSync(tokenPath), false);
    assert.equal(fs.existsSync(`${accountsPath}.lock`), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('account lock never breaks a foreign lock; explicit manual removal is required', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lock-test-'));
  const accountsPath = path.join(dir, 'accounts.json');
  const tokenPath = path.join(dir, 'token.json');
  const lockPath = `${accountsPath}.lock`;
  try {
    fs.writeFileSync(lockPath, 'foreign-process');
    const lockedStore = createAccountStore({
      accountsPath,
      tokenPath,
      syncLegacyMirror: false,
      lockTimeoutMs: 20,
      lockRetryMs: 2,
    });
    assert.throws(
      () => lockedStore.upsertAccount({ id: 'blocked@example.com', email: 'blocked@example.com', access_token: 'token' }),
      /ACCOUNT_LOCK_TIMEOUT/
    );
    assert.equal(fs.existsSync(accountsPath), false);
    assert.equal(fs.existsSync(lockPath), true);

    const old = Date.now() / 1000 - 10;
    fs.utimesSync(lockPath, old, old);
    assert.throws(
      () => lockedStore.upsertAccount({ id: 'still-blocked@example.com', email: 'still-blocked@example.com', access_token: 'token' }),
      /ACCOUNT_LOCK_TIMEOUT/
    );
    assert.equal(fs.existsSync(lockPath), true);

    // Simulate an administrator confirming no writer is active, then removing it explicitly.
    fs.unlinkSync(lockPath);
    lockedStore.upsertAccount({ id: 'manual@example.com', email: 'manual@example.com', access_token: 'token' });
    assert.equal(lockedStore.resolveAccount('manual@example.com').id, 'manual@example.com');
    assert.equal(fs.existsSync(lockPath), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('two processes serialize read-modify-write and preserve both accounts', async () => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { pathToFileURL } = await import('node:url');
  const execFileAsync = promisify(execFile);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lock-process-test-'));
  const accountsPath = path.join(dir, 'accounts.json');
  const tokenPath = path.join(dir, 'token.json');
  const moduleUrl = pathToFileURL(path.resolve(path.dirname(new URL(import.meta.url).pathname), '../sidecars/colab/accounts.mjs')).href;
  const code = `
    const { createAccountStore } = await import(process.env.MODULE_URL);
    const store = createAccountStore({
      accountsPath: process.env.ACCOUNTS_PATH,
      tokenPath: process.env.TOKEN_PATH,
      syncLegacyMirror: false,
      lockTimeoutMs: 5000,
      lockRetryMs: 5,
    });
    store.upsertAccount({
      id: process.env.ACCOUNT_ID,
      email: process.env.ACCOUNT_ID,
      access_token: 'synthetic-token',
      expiry_date: Date.now() + 60000,
    });
  `;
  try {
    await Promise.all(['a@example.com', 'b@example.com'].map((id) => execFileAsync(
      process.execPath,
      ['--input-type=module', '-e', code],
      {
        env: {
          ...process.env,
          MODULE_URL: moduleUrl,
          ACCOUNTS_PATH: accountsPath,
          TOKEN_PATH: tokenPath,
          ACCOUNT_ID: id,
        },
      }
    )));
    const saved = JSON.parse(fs.readFileSync(accountsPath, 'utf8'));
    assert.deepEqual(saved.accounts.map((account) => account.id).sort(), ['a@example.com', 'b@example.com']);
    assert.equal(fs.existsSync(`${accountsPath}.lock`), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('broker lock serializes async callbacks in one store and releases afterwards', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-broker-lock-test-'));
  const store = createAccountStore({
    accountsPath: path.join(dir, 'accounts.json'),
    tokenPath: path.join(dir, 'token.json'),
    syncLegacyMirror: false,
    lockRetryMs: 2,
  });
  let active = 0;
  let maxActive = 0;
  try {
    await Promise.all([1, 2, 3].map(() => store.withBrokerLock(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 20));
      active -= 1;
    })));
    assert.equal(maxActive, 1);
    assert.equal(fs.existsSync(path.join(dir, 'accounts.json.broker.lock')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('broker lock supports nested calls in the same async context without self-deadlock', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-broker-nested-test-'));
  const store = createAccountStore({
    accountsPath: path.join(dir, 'accounts.json'),
    tokenPath: path.join(dir, 'token.json'),
    syncLegacyMirror: false,
    lockTimeoutMs: 100,
    lockRetryMs: 2,
  });
  try {
    let called = false;
    await store.withBrokerLock(async () => {
      await store.withBrokerLock(async () => {
        called = true;
      });
    });
    assert.equal(called, true);
    assert.equal(fs.existsSync(path.join(dir, 'accounts.json.broker.lock')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('broker lock times out on a foreign lock and allows explicit manual removal', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-broker-foreign-test-'));
  const accountsPath = path.join(dir, 'accounts.json');
  const brokerLockPath = `${accountsPath}.broker.lock`;
  const store = createAccountStore({
    accountsPath,
    tokenPath: path.join(dir, 'token.json'),
    syncLegacyMirror: false,
    lockTimeoutMs: 20,
    lockRetryMs: 2,
  });
  try {
    fs.writeFileSync(brokerLockPath, 'foreign-process');
    await assert.rejects(store.withBrokerLock(async () => {}), /ACCOUNT_LOCK_TIMEOUT/);
    assert.equal(fs.existsSync(brokerLockPath), true);
    fs.unlinkSync(brokerLockPath);
    let called = false;
    await store.withBrokerLock(async () => {
      called = true;
    });
    assert.equal(called, true);
    assert.equal(fs.existsSync(brokerLockPath), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('broker lock serializes helper-sized work across processes', async () => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { pathToFileURL, fileURLToPath } = await import('node:url');
  const execFileAsync = promisify(execFile);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-broker-process-test-'));
  const accountsPath = path.join(dir, 'accounts.json');
  const tokenPath = path.join(dir, 'token.json');
  const eventLog = path.join(dir, 'events.log');
  const moduleUrl = pathToFileURL(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../sidecars/colab/accounts.mjs')).href;
  const code = `
    import fs from 'node:fs';
    const { createAccountStore } = await import(process.env.MODULE_URL);
    const store = createAccountStore({
      accountsPath: process.env.ACCOUNTS_PATH,
      tokenPath: process.env.TOKEN_PATH,
      syncLegacyMirror: false,
      lockTimeoutMs: 5000,
      lockRetryMs: 5,
    });
    await store.withBrokerLock(async () => {
      fs.appendFileSync(process.env.EVENT_LOG, 'start:' + process.env.ACCOUNT_ID + '\\n');
      await new Promise((resolve) => setTimeout(resolve, 60));
      fs.appendFileSync(process.env.EVENT_LOG, 'end:' + process.env.ACCOUNT_ID + '\\n');
    });
  `;
  try {
    await Promise.all(['A', 'B'].map((id) => execFileAsync(
      process.execPath,
      ['--input-type=module', '-e', code],
      {
        env: {
          ...process.env,
          MODULE_URL: moduleUrl,
          ACCOUNTS_PATH: accountsPath,
          TOKEN_PATH: tokenPath,
          EVENT_LOG: eventLog,
          ACCOUNT_ID: id,
        },
      }
    )));
    const events = fs.readFileSync(eventLog, 'utf8').trim().split('\n');
    const forward = ['start:A', 'end:A', 'start:B', 'end:B'];
    const reverse = ['start:B', 'end:B', 'start:A', 'end:A'];
    assert.ok(
      JSON.stringify(events) === JSON.stringify(forward) || JSON.stringify(events) === JSON.stringify(reverse),
      JSON.stringify(events)
    );
    assert.equal(fs.existsSync(`${accountsPath}.broker.lock`), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
