import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  createAccountStore,
  hasUsableAccountToken,
  isAccessTokenUnexpired,
  OFFICIAL_COLAB_CLI_AUTH_SOURCES,
  OFFICIAL_COLAB_CLI_BROKER_SOURCE,
  OFFICIAL_COLAB_CLI_LEGACY_SOURCE,
} from '../sidecars/colab/accounts.mjs';
import {
  COLAB_OAUTH_SCOPE,
  GOOGLE_USERINFO_URL,
  IMPORT_ERROR_CODES,
  OFFICIAL_COLAB_CLI_AUTH_SOURCE,
  USERINFO_EMAIL_OAUTH_SCOPE,
  OfficialCliAuthError,
  formatImportError,
  getBrokerExpiryDate,
  importOfficialCliAccessTokenAccount,
  parseOfficialCliAccessTokenOutput,
  requestOfficialCliAccessToken,
  refreshOfficialCliBrokerAccount,
  resolveOfficialCliPython,
} from '../sidecars/colab/official-colab-cli-auth.mjs';
import { resolveImportDataDir, runImportOfficialCli } from '../import-official-cli.mjs';
import { resolvePanelDataDir } from '../sidecars/colab/data-dir.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NOW = Date.parse('2029-01-01T00:00:00Z');
const EXPIRY_MS = NOW + 3600_000;
const STORED_EXPIRY_MS = EXPIRY_MS;
const SCOPES = ['openid', USERINFO_EMAIL_OAUTH_SCOPE, COLAB_OAUTH_SCOPE];
const REFRESH_TOKEN = 'synthetic' + '-refresh-token';
const CLIENT_SECRET = 'synthetic' + '-client-secret';
const ACCESS_TOKEN = 'fresh' + '-access-token';
const SECRETS = [REFRESH_TOKEN, CLIENT_SECRET, ACCESS_TOKEN, `Bearer ${ACCESS_TOKEN}`];
const FRESH = { access_token: ACCESS_TOKEN, expiry_date: EXPIRY_MS, scope: SCOPES.join(' ') };

function makeStore(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cli-import-test-'));
  const accountsPath = path.join(dir, 'accounts.json');
  const tokenPath = path.join(dir, 'token.json');
  const accountStore = createAccountStore({
    accountsPath,
    tokenPath,
    syncLegacyMirror: false,
    lockRetryMs: 2,
    ...options,
  });
  return { dir, accountsPath, tokenPath, accountStore };
}

function seedBrokerAccount(accountStore, overrides = {}) {
  return accountStore.upsertAccount({
    id: 'authoritative@example.com',
    email: 'authoritative@example.com',
    label: 'Keep this label',
    aliases: ['main'],
    quota_project_id: 'existing-quota-project',
    access_token: 'expired-access',
    refresh_token: '',
    client_id: '',
    client_secret: '',
    auth_source: OFFICIAL_COLAB_CLI_LEGACY_SOURCE,
    expiry_date: NOW - 1_000,
    added_at: '2028-01-01T00:00:00.000Z',
    ...overrides,
  });
}

function jsonResponse(data, { ok = true, status = ok ? 200 : 400 } = {}) {
  return { ok, status, json: async () => data };
}

function makeFetch(options = {}) {
  const {
    email = 'authoritative@example.com',
    userinfoStatus = 200,
    colabStatus = 200,
    colabHtml = false,
    calls = [],
    upstreamError,
  } = options;
  const emailVerified = Object.hasOwn(options, 'emailVerified') ? options.emailVerified : true;
  return async (url, options = {}) => {
    calls.push({ url, options });
    if (url === GOOGLE_USERINFO_URL) {
      if (upstreamError) throw upstreamError;
      if (userinfoStatus !== 200) {
        return jsonResponse({ error: `${REFRESH_TOKEN} ${CLIENT_SECRET}` }, { ok: false, status: userinfoStatus });
      }
      return jsonResponse({
        email,
        ...(emailVerified === undefined ? {} : { email_verified: emailVerified }),
      });
    }
    if (url === 'https://colaboratory.googleapis.com/v1beta/subscription') {
      if (colabStatus !== 200) {
        return jsonResponse({ error: { message: `${CLIENT_SECRET} ${REFRESH_TOKEN}` } }, { ok: false, status: colabStatus });
      }
      if (colabHtml) {
        return { ok: true, status: 200, json: async () => { throw new Error('HTML is not JSON'); } };
      }
      return jsonResponse({ subscriptionTier: 'FREE' });
    }
    throw new Error(`unexpected URL ${url}`);
  };
}

function assertSafeError(error, expectedCode) {
  assert.equal(error.code, expectedCode);
  const output = `${error.code} ${error.message} ${formatImportError(error)}`;
  for (const secret of SECRETS) assert.equal(output.includes(secret), false, output);
  assert.equal(output.includes('Authorization'), false);
}

async function importWith(overrides = {}) {
  const context = makeStore();
  const calls = [];
  const fetchImpl = overrides.fetchImpl || makeFetch({ calls, ...overrides });
  const reader = overrides.accessTokenReader || (async () => ({
    ...FRESH,
    email: 'spoofed@example.com',
    refresh_token: REFRESH_TOKEN,
    client_secret: CLIENT_SECRET,
  }));
  try {
    const account = await importOfficialCliAccessTokenAccount({
      accountStore: context.accountStore,
      accessTokenReader: reader,
      fetchImpl,
    force: overrides.force || false,
    quotaProjectId: overrides.quotaProjectId,
    now: NOW,
      label: overrides.label,
    });
    return { ...context, account, calls };
  } catch (error) {
    fs.rmSync(context.dir, { recursive: true, force: true });
    throw error;
  }
}

test('imports only a short-lived token after authoritative userinfo and actual Colab verification', async () => {
  const { dir, accountsPath, tokenPath, accountStore, account, calls } = await importWith();
  try {
    assert.equal(account.id, 'authoritative@example.com');
    assert.equal(account.email, 'authoritative@example.com');
    assert.notEqual(account.email, 'spoofed@example.com');
    assert.equal(account.access_token, ACCESS_TOKEN);
    assert.equal(account.refresh_token, '');
    assert.equal(account.client_id, '');
    assert.equal(account.client_secret, '');
    assert.equal(account.auth_source, OFFICIAL_COLAB_CLI_AUTH_SOURCE);
    assert.equal(account.expiry_date, STORED_EXPIRY_MS);
    assert.equal(calls.length, 2);
    for (const call of calls) {
      assert.equal(call.options.method, 'GET');
      assert.equal(call.options.headers.Authorization, `Bearer ${ACCESS_TOKEN}`);
      assert.equal(new URL(call.url).search, '');
      assert.equal(call.url.includes(ACCESS_TOKEN), false);
    }
    assert.equal(fs.existsSync(accountsPath), true);
    assert.equal(fs.existsSync(tokenPath), false);
    assert.equal(accountStore.loadAccountsStore().accounts.length, 1);
    const serialized = fs.readFileSync(accountsPath, 'utf8');
    assert.equal(serialized.includes(REFRESH_TOKEN), false);
    assert.equal(serialized.includes(CLIENT_SECRET), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('import stores the quota project on the broker account', async () => {
  const { dir, account } = await importWith({ quotaProjectId: 'synthetic-project' });
  try {
    assert.equal(account.quota_project_id, 'synthetic-project');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('reader, userinfo, missing email_verified, and Colab failures never write an account', async (t) => {
  for (const [name, options, code] of [
    ['reader', { readerError: true }, IMPORT_ERROR_CODES.CREDENTIAL_READ_FAILED],
    ['userinfo', { userinfoStatus: 403 }, IMPORT_ERROR_CODES.USERINFO_FAILED],
    ['unverified', { emailVerified: false }, IMPORT_ERROR_CODES.USERINFO_FAILED],
    ['missing-verified-field', { emailVerified: undefined }, IMPORT_ERROR_CODES.USERINFO_FAILED],
    ['colab', { colabStatus: 403 }, IMPORT_ERROR_CODES.COLAB_PERMISSION_DENIED],
  ]) {
    await t.test(name, async () => {
      const { dir, accountsPath, accountStore } = makeStore();
      try {
        const reader = options.readerError
          ? async () => { throw new OfficialCliAuthError(IMPORT_ERROR_CODES.CREDENTIAL_READ_FAILED); }
          : async () => FRESH;
        await assert.rejects(
          importOfficialCliAccessTokenAccount({
            accountStore,
            accessTokenReader: reader,
            fetchImpl: makeFetch(options),
            now: NOW,
          }),
          (error) => {
            assertSafeError(error, code);
            return true;
          }
        );
        assert.equal(fs.existsSync(accountsPath), false);
        assert.equal(accountStore.loadAccountsStore().accounts.length, 0);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});

test('repeat imports deduplicate, other auth sources require force, and force clears old secrets', async () => {
  const { dir, accountStore, accountsPath, tokenPath } = makeStore();
  try {
    accountStore.upsertAccount({
      id: 'authoritative@example.com',
      email: 'authoritative@example.com',
      label: 'Keep this label',
      aliases: ['main', 'Work'],
      quota_project_id: 'existing-quota-project',
      client_id: 'old-client',
      client_secret: CLIENT_SECRET,
      refresh_token: REFRESH_TOKEN,
      access_token: 'old-access',
      auth_source: 'other-login',
      expiry_date: 1,
      added_at: '2028-01-01T00:00:00.000Z',
    });
    const before = fs.readFileSync(accountsPath, 'utf8');
    await assert.rejects(
      importOfficialCliAccessTokenAccount({
        accountStore,
        accessTokenReader: async () => FRESH,
        fetchImpl: makeFetch(),
        now: NOW,
      }),
      (error) => {
        assertSafeError(error, IMPORT_ERROR_CODES.CLIENT_IDENTITY_CONFLICT);
        assert.match(error.message, /--force/);
        return true;
      }
    );
    assert.equal(fs.readFileSync(accountsPath, 'utf8'), before);

    const forced = await importOfficialCliAccessTokenAccount({
      accountStore,
      accessTokenReader: async () => FRESH,
      fetchImpl: makeFetch(),
      force: true,
      now: NOW,
    });
    assert.equal(forced.refresh_token, '');
    assert.equal(forced.client_id, '');
    assert.equal(forced.client_secret, '');
    assert.equal(forced.label, 'Keep this label');
    assert.deepEqual(forced.aliases, ['main', 'work']);
    assert.equal(forced.quota_project_id, 'existing-quota-project');
    assert.equal(forced.added_at, '2028-01-01T00:00:00.000Z');

    const repeated = await importOfficialCliAccessTokenAccount({
      accountStore,
      accessTokenReader: async () => FRESH,
      fetchImpl: makeFetch(),
      now: NOW,
    });
    assert.equal(repeated.id, forced.id);
    assert.equal(accountStore.loadAccountsStore().accounts.length, 1);
    assert.equal(fs.existsSync(tokenPath), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('safe errors never expose injected upstream bodies, original messages, headers, or tokens', async () => {
  const hostile = new Error(`failed ${REFRESH_TOKEN} ${CLIENT_SECRET} Authorization: Bearer ${ACCESS_TOKEN}`);
  const { dir, accountStore } = makeStore();
  try {
    await assert.rejects(
      importOfficialCliAccessTokenAccount({
        accountStore,
        accessTokenReader: async () => FRESH,
        fetchImpl: makeFetch({ upstreamError: hostile }),
        now: NOW,
      }),
      (error) => {
        assertSafeError(error, IMPORT_ERROR_CODES.USERINFO_FAILED);
        return true;
      }
    );
    const custom = new (class extends Error {
      constructor() {
        super(CLIENT_SECRET);
        this.code = IMPORT_ERROR_CODES.USERINFO_FAILED;
      }
    })();
    assert.equal(formatImportError(custom).includes(CLIENT_SECRET), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('partial-success formatting allow-lists cause codes and discards injected messages', () => {
  const conflict = new OfficialCliAuthError(IMPORT_ERROR_CODES.IMPORT_AFTER_LOGIN_FAILED);
  conflict.causeCode = IMPORT_ERROR_CODES.CLIENT_IDENTITY_CONFLICT;
  conflict.message = `${CLIENT_SECRET} injected`;
  const output = formatImportError(conflict);
  assert.ok(output.includes('--force'));
  assert.equal(output.includes(CLIENT_SECRET), false);
  assert.equal(output.includes('injected'), false);

  for (const causeCode of ['toString', '__proto__', 'constructor', IMPORT_ERROR_CODES.IMPORT_AFTER_LOGIN_FAILED, '', null, undefined, 'UNKNOWN']) {
    const error = new OfficialCliAuthError(IMPORT_ERROR_CODES.IMPORT_AFTER_LOGIN_FAILED);
    error.causeCode = causeCode;
    error.message = `${CLIENT_SECRET} injected`;
    const formatted = formatImportError(error);
    assert.equal(formatted.includes('原始原因'), false);
    assert.equal(formatted.includes(CLIENT_SECRET), false);
    assert.equal(formatted.includes('injected'), false);
  }
});

test('conflict check and write use one locked account-store operation', async () => {
  const { dir } = makeStore();
  let called = false;
  const accountStore = {
    withBrokerLock: async (callback) => callback(),
    upsertAccountWithAuthSourceCheck: (entry, options) => {
      called = true;
      assert.deepEqual(options.requiredAuthSource, OFFICIAL_COLAB_CLI_AUTH_SOURCES);
      assert.equal(options.force, false);
      assert.equal(entry.refresh_token, '');
      assert.equal(entry.client_secret, '');
      return { ...entry, aliases: [] };
    },
  };
  try {
    const account = await importOfficialCliAccessTokenAccount({
      accountStore,
      accessTokenReader: async () => FRESH,
      fetchImpl: makeFetch(),
      now: NOW,
    });
    assert.equal(called, true);
    assert.equal(account.email, 'authoritative@example.com');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('HTML 200 Colab responses are rejected by both import and broker refresh', async (t) => {
  await t.test('import', async () => {
    const { dir, accountStore } = makeStore();
    try {
      await assert.rejects(
        importOfficialCliAccessTokenAccount({
          accountStore,
          accessTokenReader: async () => FRESH,
          fetchImpl: makeFetch({ colabHtml: true }),
          now: NOW,
        }),
        (error) => {
          assertSafeError(error, IMPORT_ERROR_CODES.COLAB_PERMISSION_DENIED);
          return true;
        }
      );
      assert.equal(accountStore.loadAccountsStore().accounts.length, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await t.test('broker-refresh', async () => {
    const { dir, accountStore, accountsPath } = makeStore();
    try {
      seedBrokerAccount(accountStore);
      const before = fs.readFileSync(accountsPath, 'utf8');
      await assert.rejects(
        refreshOfficialCliBrokerAccount({
          accountStore,
          accountId: 'authoritative@example.com',
          accessTokenReader: async () => FRESH,
          fetchImpl: makeFetch({ colabHtml: true }),
          now: NOW,
        }),
        (error) => {
          assertSafeError(error, IMPORT_ERROR_CODES.COLAB_PERMISSION_DENIED);
          return true;
        }
      );
      assert.equal(fs.readFileSync(accountsPath, 'utf8'), before);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('broker refreshes an expired legacy account, migrates its source, and preserves metadata without long-lived secrets', async () => {
  const { dir, accountStore, accountsPath, tokenPath } = makeStore();
  const calls = [];
  try {
    seedBrokerAccount(accountStore);
    const saved = await refreshOfficialCliBrokerAccount({
      accountStore,
      accountId: 'authoritative@example.com',
      accessTokenReader: async () => FRESH,
      fetchImpl: makeFetch({ calls }),
      now: NOW,
    });
    assert.equal(saved.access_token, ACCESS_TOKEN);
    assert.equal(saved.expiry_date, STORED_EXPIRY_MS);
    assert.equal(saved.auth_source, OFFICIAL_COLAB_CLI_AUTH_SOURCE);
    assert.equal(saved.refresh_token, '');
    assert.equal(saved.client_id, '');
    assert.equal(saved.client_secret, '');
    assert.equal(saved.label, 'Keep this label');
    assert.deepEqual(saved.aliases, ['main']);
    assert.equal(saved.quota_project_id, 'existing-quota-project');
    assert.equal(saved.added_at, '2028-01-01T00:00:00.000Z');
    assert.equal(calls.length, 2);
    assert.equal(fs.existsSync(tokenPath), false);
    const serialized = fs.readFileSync(accountsPath, 'utf8');
    assert.equal(serialized.includes(REFRESH_TOKEN), false);
    assert.equal(serialized.includes(CLIENT_SECRET), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('broker rejects account mismatch and Colab failure without changing the saved account', async (t) => {
  for (const [name, options, code] of [
    ['account-mismatch', { email: 'different@example.com' }, IMPORT_ERROR_CODES.ACCOUNT_IDENTITY_MISMATCH],
    ['colab-denied', { colabStatus: 403 }, IMPORT_ERROR_CODES.COLAB_PERMISSION_DENIED],
  ]) {
    await t.test(name, async () => {
      const { dir, accountStore, accountsPath } = makeStore();
      try {
        seedBrokerAccount(accountStore);
        const before = fs.readFileSync(accountsPath, 'utf8');
        await assert.rejects(
          refreshOfficialCliBrokerAccount({
            accountStore,
            accountId: 'authoritative@example.com',
            accessTokenReader: async () => FRESH,
            fetchImpl: makeFetch(options),
            now: NOW,
          }),
          (error) => {
            assertSafeError(error, code);
            return true;
          }
        );
        assert.equal(fs.readFileSync(accountsPath, 'utf8'), before);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});

test('broker does not overwrite an account whose auth source changed during refresh', async () => {
  const { dir, accountStore } = makeStore();
  try {
    seedBrokerAccount(accountStore);
    const latest = accountStore.resolveAccount('authoritative@example.com');
    await assert.rejects(
      refreshOfficialCliBrokerAccount({
        accountStore,
        accountId: 'authoritative@example.com',
        accessTokenReader: async () => {
          accountStore.upsertAccount({
            ...latest,
            access_token: 'panel-access',
            refresh_token: REFRESH_TOKEN,
            client_secret: CLIENT_SECRET,
            auth_source: 'panel-oauth',
          });
          return FRESH;
        },
        fetchImpl: makeFetch(),
        now: NOW,
      }),
      (error) => {
        assertSafeError(error, IMPORT_ERROR_CODES.ACCOUNT_IDENTITY_MISMATCH);
        return true;
      }
    );
    const after = accountStore.resolveAccount('authoritative@example.com');
    assert.equal(after.auth_source, 'panel-oauth');
    assert.equal(after.refresh_token, REFRESH_TOKEN);
    assert.equal(after.client_secret, CLIENT_SECRET);
    assert.equal(after.access_token, 'panel-access');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('legacy short-lived accounts reimport without force and remain renewable after expiry', async () => {
  const { dir, accountStore } = makeStore();
  try {
    seedBrokerAccount(accountStore);
    const imported = await importOfficialCliAccessTokenAccount({
      accountStore,
      accessTokenReader: async () => FRESH,
      fetchImpl: makeFetch(),
      now: NOW,
    });
    assert.equal(imported.auth_source, OFFICIAL_COLAB_CLI_AUTH_SOURCE);
    assert.equal(accountStore.loadAccountsStore().accounts.length, 1);
    assert.equal(hasUsableAccountToken({ ...imported, expiry_date: NOW - 1 }, NOW), true);
    assert.equal(hasUsableAccountToken({ auth_source: 'panel-oauth', access_token: 'expired', expiry_date: NOW - 1 }, NOW), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a stale panel refresh cannot reintroduce long-lived secrets after broker import', async () => {
  const { dir, accountStore } = makeStore();
  try {
    accountStore.upsertAccount({
      id: 'authoritative@example.com',
      email: 'authoritative@example.com',
      access_token: 'old-panel-access',
      refresh_token: REFRESH_TOKEN,
      client_id: 'old-panel-client',
      client_secret: CLIENT_SECRET,
      auth_source: 'panel-oauth',
      expiry_date: NOW + 60_000,
    });
    const stale = accountStore.resolveAccount('authoritative@example.com');
    await importOfficialCliAccessTokenAccount({
      accountStore,
      accessTokenReader: async () => FRESH,
      fetchImpl: makeFetch(),
      force: true,
      now: NOW,
    });
    await assert.rejects(
      async () => accountStore.upsertAccountWithAuthSourceCheck({
        ...stale,
        access_token: 'new-panel-access',
        refresh_token: 'new-panel-refresh',
        client_secret: 'new-panel-secret',
        auth_source: 'panel-oauth',
      }, {
        setActive: false,
        requiredAuthSource: ['panel-oauth', ''],
        requiredEmail: stale.email,
      }),
      (error) => error.code === 'CLIENT_IDENTITY_CONFLICT'
    );
    const after = accountStore.resolveAccount('authoritative@example.com');
    assert.equal(after.auth_source, OFFICIAL_COLAB_CLI_AUTH_SOURCE);
    assert.equal(after.refresh_token, '');
    assert.equal(after.client_secret, '');
    assert.equal(after.access_token, ACCESS_TOKEN);
    const main = fs.readFileSync(path.join(ROOT, 'sidecars/colab/main.mjs'), 'utf8');
    const normalRefresh = main.slice(main.indexOf('const oauthCfg = getAccountOAuthConfig'), main.indexOf('// ==================== Colab REST API 客户端'));
    assert.match(normalRefresh, /upsertAccountWithAuthSourceCheck\(/);
    assert.match(normalRefresh, /requiredAuthSource: \['panel-oauth', ''\]/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('broker refresh preserves metadata changed while the helper is running', async () => {
  const { dir, accountStore } = makeStore();
  try {
    seedBrokerAccount(accountStore);
    const latest = accountStore.resolveAccount('authoritative@example.com');
    const saved = await refreshOfficialCliBrokerAccount({
      accountStore,
      accountId: 'authoritative@example.com',
      accessTokenReader: async () => {
        accountStore.upsertAccount({ ...latest, label: 'new-label' });
        return FRESH;
      },
      fetchImpl: makeFetch(),
      now: NOW,
    });
    assert.equal(saved.label, 'new-label');
    assert.deepEqual(saved.aliases, ['main']);
    assert.equal(saved.quota_project_id, 'existing-quota-project');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('loading a legacy broker account immediately scrubs and persists long-lived fields', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-broker-scrub-test-'));
  const accountsPath = path.join(dir, 'accounts.json');
  const tokenPath = path.join(dir, 'token.json');
  try {
    fs.writeFileSync(accountsPath, JSON.stringify({
      version: 1,
      active_account_id: 'authoritative@example.com',
      accounts: [{
        id: 'authoritative@example.com',
        email: 'authoritative@example.com',
        label: 'Legacy',
        aliases: [],
        access_token: 'still-valid',
        refresh_token: REFRESH_TOKEN,
        token_type: 'Bearer',
        scope: SCOPES.join(' '),
        expiry_date: NOW + 60_000,
        client_id: 'old-client',
        client_secret: CLIENT_SECRET,
        quota_project_id: '',
        token_uri: 'https://oauth2.googleapis.com/token',
        auth_source: OFFICIAL_COLAB_CLI_LEGACY_SOURCE,
        added_at: '2028-01-01T00:00:00.000Z',
      }],
    }));
    const store = createAccountStore({ accountsPath, tokenPath, lockRetryMs: 2 });
    const loaded = store.loadAccountsStore();
    assert.equal(loaded.accounts[0].auth_source, OFFICIAL_COLAB_CLI_BROKER_SOURCE);
    assert.equal(loaded.accounts[0].refresh_token, '');
    assert.equal(loaded.accounts[0].client_id, '');
    assert.equal(loaded.accounts[0].client_secret, '');
    assert.equal(loaded.accounts[0].token_uri, '');
    const persisted = JSON.parse(fs.readFileSync(accountsPath, 'utf8'));
    assert.equal(persisted.accounts[0].auth_source, OFFICIAL_COLAB_CLI_BROKER_SOURCE);
    assert.equal(persisted.accounts[0].refresh_token, '');
    assert.equal(persisted.accounts[0].client_secret, '');
    if (fs.existsSync(tokenPath)) {
      assert.equal(JSON.parse(fs.readFileSync(tokenPath, 'utf8')).refresh_token, '');
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('legacy mirror failure is best-effort and does not misreport the authoritative account write', () => {
  const { dir, accountStore, accountsPath, tokenPath } = makeStore({ syncLegacyMirror: true });
  try {
    fs.mkdirSync(tokenPath);
    assert.doesNotThrow(() => accountStore.upsertAccount({
      id: 'authoritative@example.com',
      email: 'authoritative@example.com',
      access_token: 'new-access',
      expiry_date: NOW + 60_000,
    }));
    const saved = JSON.parse(fs.readFileSync(accountsPath, 'utf8'));
    assert.equal(saved.accounts[0].access_token, 'new-access');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('broker reuses a still-valid token after waiting for the lock instead of refreshing again', async () => {
  const { dir, accountStore } = makeStore();
  let readerCalls = 0;
  try {
    seedBrokerAccount(accountStore, { access_token: 'still-valid', expiry_date: NOW + 60_000 });
    const saved = await refreshOfficialCliBrokerAccount({
      accountStore,
      accountId: 'authoritative@example.com',
      accessTokenReader: async () => {
        readerCalls += 1;
        return FRESH;
      },
      fetchImpl: makeFetch(),
      now: NOW,
    });
    assert.equal(readerCalls, 0);
    assert.equal(saved.access_token, 'still-valid');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('main getValidAccessToken invokes the broker for official CLI accounts', () => {
  const main = fs.readFileSync(path.join(ROOT, 'sidecars/colab/main.mjs'), 'utf8');
  const functionBody = main.slice(main.indexOf('async function getValidAccessToken'), main.indexOf('// ==================== Colab REST API 客户端'));
  assert.match(functionBody, /isOfficialCliBrokerAccount\(token\)/);
  assert.match(functionBody, /refreshOfficialCliBrokerAccount\(\{/);
  assert.match(functionBody, /accountId: token\.id/);
});

test('broker expiry uses the official timestamp verbatim and never extends it', () => {
  assert.equal(getBrokerExpiryDate(EXPIRY_MS, NOW), EXPIRY_MS);
  assert.equal(getBrokerExpiryDate(NOW + 500, NOW), NOW + 500);
});

test('helper output is allow-listed and rejects secrets, whitespace tokens, expiry, and missing scopes', () => {
  const valid = JSON.stringify({ token: ACCESS_TOKEN, expiry_ms: EXPIRY_MS, scopes: SCOPES });
  assert.deepEqual(parseOfficialCliAccessTokenOutput(valid, { now: NOW }), FRESH);
  for (const value of [
    '{bad json',
    JSON.stringify({ token: ACCESS_TOKEN, expiry_ms: EXPIRY_MS, scopes: SCOPES, refresh_token: REFRESH_TOKEN }),
    JSON.stringify({ token: ACCESS_TOKEN, expiry_ms: EXPIRY_MS, scopes: SCOPES, client_secret: CLIENT_SECRET }),
    JSON.stringify({ token: '   ', expiry_ms: EXPIRY_MS, scopes: SCOPES }),
    JSON.stringify({ token: ACCESS_TOKEN, expiry_ms: NOW - 1, scopes: SCOPES }),
    JSON.stringify({ token: ACCESS_TOKEN, expiry_ms: EXPIRY_MS, scopes: ['openid'] }),
  ]) {
    assert.throws(
      () => parseOfficialCliAccessTokenOutput(value, { now: NOW }),
      (error) => error.code === IMPORT_ERROR_CODES.INVALID_CREDENTIAL
    );
  }
});

function fakePythonProcess({ code = 0, stdout = '', error = null, neverClose = false } = {}) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdout.setEncoding = () => {};
  child.stderr.setEncoding = () => {};
  child.kill = () => true;
  setImmediate(() => {
    if (error) child.emit('error', error);
    if (stdout) child.stdout.emit('data', stdout);
    if (!neverClose) child.emit('close', code);
  });
  return child;
}

test('helper subprocess uses no shell, no token argv/env, and maps exit codes safely', async () => {
  const calls = [];
  const output = JSON.stringify({ token: ACCESS_TOKEN, expiry_ms: EXPIRY_MS, scopes: SCOPES });
  const value = await requestOfficialCliAccessToken({
    pythonPath: '/synthetic/python',
    env: { SYNTHETIC_ENV: 'present' },
    now: NOW,
    spawnImpl: (command, args, options) => {
      calls.push({ command, args, options });
      return fakePythonProcess({ stdout: output });
    },
  });
  assert.deepEqual(value, FRESH);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, '/synthetic/python');
  assert.equal(calls[0].options.shell, false);
  assert.deepEqual(calls[0].options.env, { SYNTHETIC_ENV: 'present' });
  assert.equal(calls[0].args.length, 1);
  assert.match(calls[0].args[0], /official_cli_access_token\.py$/);
  assert.equal(calls[0].args.join(' ').includes(REFRESH_TOKEN), false);
  assert.equal(calls[0].args.join(' ').includes(CLIENT_SECRET), false);

  for (const [code, expected] of [
    [3, IMPORT_ERROR_CODES.CREDENTIAL_NOT_FOUND],
    [4, IMPORT_ERROR_CODES.INTERACTIVE_AUTH_REQUIRED],
    [5, IMPORT_ERROR_CODES.CREDENTIAL_READ_FAILED],
  ]) {
    await assert.rejects(
      requestOfficialCliAccessToken({
        pythonPath: '/synthetic/python',
        now: NOW,
        spawnImpl: () => fakePythonProcess({ code }),
      }),
      (error) => error.code === expected
    );
  }
});

test('hard timeout rejects immediately and escalates to SIGKILL without waiting for close', async () => {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdout.setEncoding = () => {};
  child.stderr.setEncoding = () => {};
  const signals = [];
  child.kill = (signal) => {
    signals.push({ signal, at: Date.now() });
    return true;
  };
  const started = Date.now();
  const pending = requestOfficialCliAccessToken({
    pythonPath: '/synthetic/python',
    spawnImpl: () => child,
    timeoutMs: 20,
    killGraceMs: 40,
    now: NOW,
  });
  await assert.rejects(pending, (error) => {
    assertSafeError(error, IMPORT_ERROR_CODES.KEYRING_TIMEOUT);
    return true;
  });
  assert.ok(Date.now() - started < 35);
  assert.deepEqual(signals.map((entry) => entry.signal), ['SIGTERM']);
  await new Promise((resolve) => setTimeout(resolve, 70));
  assert.deepEqual(signals.map((entry) => entry.signal), ['SIGTERM', 'SIGKILL']);
});

test('resolves official Python through colab symlink and uv overrides, then fallback', { skip: process.platform === 'win32' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cli-python-test-'));
  try {
    const toolBin = path.join(dir, 'tool', 'bin');
    const linkBin = path.join(dir, 'links');
    fs.mkdirSync(toolBin, { recursive: true });
    fs.mkdirSync(linkBin, { recursive: true });
    fs.writeFileSync(path.join(toolBin, 'colab'), 'synthetic');
    fs.writeFileSync(path.join(toolBin, 'python'), 'synthetic');
    fs.symlinkSync(path.join(toolBin, 'colab'), path.join(linkBin, 'colab'));
    assert.equal(resolveOfficialCliPython({ env: { PATH: linkBin }, home: dir, platform: 'darwin' }), path.join(toolBin, 'python'));
    assert.equal(resolveOfficialCliPython({ pythonPath: '/explicit/python', env: {}, home: dir }), '/explicit/python');
    assert.equal(resolveOfficialCliPython({ env: { COLAB_CLI_PYTHON: '/env/python' }, home: dir }), '/env/python');

    const uvBin = path.join(dir, 'uv-tools', 'google-colab-cli', 'bin');
    fs.mkdirSync(uvBin, { recursive: true });
    fs.writeFileSync(path.join(uvBin, 'python'), 'synthetic');
    assert.equal(
      resolveOfficialCliPython({ env: { PATH: '', UV_TOOL_DIR: path.join(dir, 'uv-tools') }, home: dir, platform: 'darwin' }),
      path.join(uvBin, 'python')
    );
    const emptyHome = path.join(dir, 'empty-home');
    fs.mkdirSync(emptyHome);
    assert.equal(resolveOfficialCliPython({ env: { PATH: '' }, home: emptyHome, platform: 'darwin' }), 'python3');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('data directory uses explicit, env, then the same plugin_data fallback as main', () => {
  const home = path.join(os.tmpdir(), 'synthetic' + '-home');
  const sidecar = path.join(home, '.gemini', 'antigravity', 'sidecar_data', 'agy-colab-panel', 'colab', 'data');
  const fallback = path.join(home, '.gemini', 'antigravity', 'plugin_data', 'agy-colab-panel');
  fs.mkdirSync(sidecar, { recursive: true });
  fs.writeFileSync(path.join(sidecar, 'bridge.json'), '{}');
  try {
    assert.equal(resolveImportDataDir({ explicitDataDir: '/explicit', env: { ANTIGRAVITY_EXECUTABLE_DATA_DIR: '/env' }, home }), path.resolve('/explicit'));
    assert.equal(resolveImportDataDir({ env: { ANTIGRAVITY_EXECUTABLE_DATA_DIR: '/env' }, home }), path.resolve('/env'));
    assert.equal(resolveImportDataDir({ env: {}, home }), fallback);
    assert.notEqual(resolveImportDataDir({ env: {}, home }), sidecar);
    assert.equal(
      resolveImportDataDir({ env: { ANTIGRAVITY_EXECUTABLE_DATA_DIR: 'relative-panel-data' }, home }),
      path.resolve(home, 'relative-panel-data')
    );
    assert.equal(
      resolvePanelDataDir({ env: { ANTIGRAVITY_EXECUTABLE_DATA_DIR: 'relative-panel-data' }, home }),
      path.resolve(home, 'relative-panel-data')
    );
    assert.equal(
      resolveImportDataDir({ explicitDataDir: '   ', env: { ANTIGRAVITY_EXECUTABLE_DATA_DIR: '/env-data' }, home }),
      path.resolve('/env-data')
    );
    assert.equal(
      resolveImportDataDir({ env: { ANTIGRAVITY_EXECUTABLE_DATA_DIR: '   ' }, home }),
      resolvePanelDataDir({ env: { ANTIGRAVITY_EXECUTABLE_DATA_DIR: '   ' }, home })
    );
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('CLI passes options and returns no refresh token, client secret, or bridge token', async () => {
  const { dir, accountStore, tokenPath } = makeStore();
  try {
    const result = await runImportOfficialCli(['--data-dir', dir, '--python', '/synthetic/python', '--force'], {
      home: dir,
      env: { COLAB_QUOTA_PROJECT: 'synthetic-project' },
      accountStore,
      accessTokenReader: async () => FRESH,
      fetchImpl: makeFetch(),
      now: NOW,
    });
    assert.equal(result.dataDir, dir);
    assert.equal(result.account.email, 'authoritative@example.com');
    assert.equal(result.account.refresh_token, '');
    assert.equal(result.account.client_secret, '');
    assert.equal(result.account.quota_project_id, 'synthetic-project');
    const config = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
    assert.equal(config.quota_project_id, 'synthetic-project');
    assert.equal(fs.existsSync(tokenPath), false);
    const serialized = JSON.stringify(result);
    assert.equal(serialized.includes(REFRESH_TOKEN), false);
    assert.equal(serialized.includes(CLIENT_SECRET), false);
    assert.equal(serialized.includes('bridge'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('import validates quota project before credential reader or network', async (t) => {
  for (const [name, env, savedValue, expectedCode] of [
    ['missing', {}, '', IMPORT_ERROR_CODES.QUOTA_PROJECT_REQUIRED],
    ['invalid-env', { COLAB_QUOTA_PROJECT: 'INVALID_ID' }, '', IMPORT_ERROR_CODES.QUOTA_PROJECT_INVALID],
    ['invalid-saved', {}, 'INVALID_ID', IMPORT_ERROR_CODES.QUOTA_PROJECT_INVALID],
  ]) {
    await t.test(name, async () => {
      const { dir } = makeStore();
      let readerCalls = 0;
      let networkCalls = 0;
      try {
        if (savedValue) {
          fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ quota_project_id: savedValue }));
        }
        await assert.rejects(
          runImportOfficialCli(['--data-dir', dir], {
            home: dir,
            env,
            accessTokenReader: async () => {
              readerCalls += 1;
              return FRESH;
            },
            fetchImpl: async () => {
              networkCalls += 1;
              return jsonResponse({});
            },
            now: NOW,
          }),
          (error) => error.code === expectedCode
        );
        assert.equal(readerCalls, 0);
        assert.equal(networkCalls, 0);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});

test('env-only import persists project and immediate broker refresh uses the account fallback', async () => {
  const { dir, accountStore } = makeStore();
  const importCalls = [];
  try {
    const result = await runImportOfficialCli(['--data-dir', dir], {
      home: dir,
      env: { COLAB_QUOTA_PROJECT: 'synthetic-project' },
      accountStore,
      accessTokenReader: async () => FRESH,
      fetchImpl: makeFetch({ calls: importCalls }),
      now: NOW,
    });
    const configPath = path.join(dir, 'config.json');
    assert.equal(JSON.parse(fs.readFileSync(configPath, 'utf8')).quota_project_id, 'synthetic-project');
    const importColab = importCalls.find((call) => call.url === 'https://colaboratory.googleapis.com/v1beta/subscription');
    assert.equal(importColab.options.headers['x-goog-user-project'], 'synthetic-project');
    const importUserinfo = importCalls.find((call) => call.url === GOOGLE_USERINFO_URL);
    assert.equal(importUserinfo.options.headers['x-goog-user-project'], undefined);

    fs.writeFileSync(configPath, JSON.stringify({ quota_project_id: '' }));
    const refreshCalls = [];
    await refreshOfficialCliBrokerAccount({
      accountStore,
      accountId: result.account.id,
      accessTokenReader: async () => FRESH,
      fetchImpl: makeFetch({ calls: refreshCalls }),
      forceRefresh: true,
      now: NOW + 1_000,
    });
    const refreshColab = refreshCalls.find((call) => call.url === 'https://colaboratory.googleapis.com/v1beta/subscription');
    assert.equal(refreshColab.options.headers['x-goog-user-project'], 'synthetic-project');
    const refreshUserinfo = refreshCalls.find((call) => call.url === GOOGLE_USERINFO_URL);
    assert.equal(refreshUserinfo.options.headers['x-goog-user-project'], undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a legacy-only token.json is never migrated into accounts.json during import', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-legacy-only-test-'));
  const accountsPath = path.join(dir, 'accounts.json');
  const tokenPath = path.join(dir, 'token.json');
  const oldRefresh = 'legacy' + '-old-refresh';
  const oldAccess = 'legacy' + '-old-access';
  try {
    fs.writeFileSync(tokenPath, JSON.stringify({
      access_token: oldAccess,
      refresh_token: oldRefresh,
      token_type: 'Bearer',
      expiry_date: NOW + 60_000,
    }));
    const result = await runImportOfficialCli(['--data-dir', dir], {
      home: dir,
      env: { COLAB_QUOTA_PROJECT: 'synthetic-project' },
      accessTokenReader: async () => FRESH,
      fetchImpl: makeFetch(),
      now: NOW,
    });
    assert.equal(result.account.email, 'authoritative@example.com');
    assert.equal(fs.existsSync(tokenPath), false);
    const saved = JSON.parse(fs.readFileSync(accountsPath, 'utf8'));
    assert.equal(saved.accounts.length, 1);
    assert.equal(saved.accounts[0].id, 'authoritative@example.com');
    assert.equal(saved.accounts[0].refresh_token, '');
    const serialized = JSON.stringify(saved);
    assert.equal(serialized.includes(oldRefresh), false);
    assert.equal(serialized.includes(oldAccess), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('empty or whitespace access tokens are never valid and main uses the shared check', () => {
  assert.equal(isAccessTokenUnexpired({ access_token: '', expiry_date: NOW + 100_000 }, NOW), false);
  assert.equal(isAccessTokenUnexpired({ access_token: '   ', expiry_date: NOW + 100_000 }, NOW), false);
  assert.equal(isAccessTokenUnexpired({ access_token: 'valid', expiry_date: NOW + 100_000 }, NOW), true);
  assert.equal(isAccessTokenUnexpired({ access_token: 'expired', expiry_date: NOW - 1 }, NOW), false);
  const main = fs.readFileSync(path.join(ROOT, 'sidecars/colab/main.mjs'), 'utf8');
  const functionBody = main.slice(main.indexOf('async function getValidAccessToken'), main.indexOf('// ==================== Colab REST API 客户端'));
  assert.match(functionBody, /const notExpired = isAccessTokenUnexpired\(token\)/);
});

test('ordinary panel OAuth marks its own auth source instead of retaining the import marker', () => {
  const main = fs.readFileSync(path.join(ROOT, 'sidecars/colab/main.mjs'), 'utf8');
  const payload = main.slice(main.indexOf('const accPayload = {'), main.indexOf('const savedAcc = upsertAccount'));
  assert.match(payload, /auth_source: 'panel-oauth'/);
  assert.match(payload, /token_uri: OAUTH_TOKEN_URL/);
});

test('web credential import routes and files stay absent; UI only adds local Terminal reauth', () => {
  const main = fs.readFileSync(path.join(ROOT, 'sidecars/colab/main.mjs'), 'utf8');
  const html = fs.readFileSync(path.join(ROOT, 'sidecars/colab/index.html'), 'utf8');
  assert.equal(main.includes('import-official-cli'), false);
  assert.equal(main.includes('importOfficialCli'), false);
  assert.equal(main.includes('auth-route'), false);
  assert.equal(/app\.api\([^\n]*(?:credential|import|code|token)/i.test(main), false);
  assert.equal(html.includes('/api/auth/import-official-cli'), false);
  assert.equal(fs.existsSync(path.join(ROOT, 'sidecars/colab/auth-route.mjs')), false);
  assert.equal(fs.existsSync(path.join(ROOT, 'tests/auth-route.test.mjs')), false);
  // The user explicitly requested a panel button in v1.8.0. It may launch a
  // local Terminal, but must not become an HTTP credential/import channel.
  assert.match(html, /state\.addAccountMode = 'cli'/);
  assert.match(html, /授权码只在终端输入/);
  // Windows 也要能用：文案必须同时提到命令提示符，不能只写 macOS Terminal。
  assert.match(html, /Windows：命令提示符/);
});
