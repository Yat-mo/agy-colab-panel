import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';

let tmpFileSeq = 0;
const lockWaitArray = new Int32Array(new SharedArrayBuffer(4));

export function readJsonSafe(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

export function writeJsonSafe(filePath, obj, options = {}) {
  const fsImpl = options.fsImpl || fs;
  const platform = options.platform || process.platform;
  const isPosix = platform !== 'win32';
  const enforcePrivateMode = (targetPath, mode) => {
    if (!isPosix) return;
    fsImpl.chmodSync(targetPath, mode);
  };
  const directory = path.dirname(filePath);
  fsImpl.mkdirSync(directory, { recursive: true });
  // mkdir(mode) does not change an existing directory, so always chmod afterwards on POSIX.
  enforcePrivateMode(directory, 0o700);

  const payload = JSON.stringify(obj, null, 2);
  const nonce = `${process.pid}.${Date.now()}.${++tmpFileSeq}.${crypto.randomBytes(4).toString('hex')}`;
  const tmpPath = `${filePath}.${nonce}.tmp`;
  try {
    fsImpl.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
    enforcePrivateMode(tmpPath, 0o600);
    try {
      fsImpl.renameSync(tmpPath, filePath);
    } catch (renameErr) {
      // Windows 下文件被杀软/索引器短暂占用时 rename 可能报 EPERM/EBUSY/EACCES，降级直接覆盖写
      if (renameErr && ['EPERM', 'EBUSY', 'EACCES'].includes(renameErr.code)) {
        fsImpl.writeFileSync(filePath, payload, { encoding: 'utf8', mode: 0o600 });
        // writeFile mode is ignored for an existing file; chmod is required on every POSIX write.
        enforcePrivateMode(filePath, 0o600);
        try {
          if (fsImpl.existsSync(tmpPath)) fsImpl.unlinkSync(tmpPath);
        } catch {}
      } else {
        throw renameErr;
      }
    }
    enforcePrivateMode(filePath, 0o600);
    enforcePrivateMode(directory, 0o700);
  } catch (err) {
    try {
      if (fsImpl.existsSync(tmpPath)) fsImpl.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function deriveAccountLabel(email = '') {
  const lower = String(email || '').trim().toLowerCase();
  if (!lower) return 'Colab 账号';
  const at = lower.indexOf('@');
  return at > 0 ? lower.slice(0, at) : lower;
}

export function decodeJwtEmail(idToken) {
  try {
    const parts = String(idToken || '').split('.');
    if (parts.length < 2) return '';
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const pad = b64.length % 4 === 2 ? '==' : b64.length % 4 === 3 ? '=' : '';
    const payload = JSON.parse(Buffer.from(b64 + pad, 'base64').toString('utf8'));
    return typeof payload?.email === 'string' ? payload.email.trim().toLowerCase() : '';
  } catch {
    return '';
  }
}

export const OFFICIAL_COLAB_CLI_BROKER_SOURCE = 'google-colab-cli-broker';
export const OFFICIAL_COLAB_CLI_LEGACY_SOURCE = 'google-colab-cli-access-token';
export const OFFICIAL_COLAB_CLI_AUTH_SOURCES = Object.freeze([
  OFFICIAL_COLAB_CLI_BROKER_SOURCE,
  OFFICIAL_COLAB_CLI_LEGACY_SOURCE,
]);

export function isOfficialCliBrokerAccount(acc) {
  return OFFICIAL_COLAB_CLI_AUTH_SOURCES.includes(acc?.auth_source);
}

export function normalizeAccountEntry(raw = {}) {
  const email = String(raw.email || '').trim().toLowerCase();
  const id = String(raw.id || email || 'default').trim().toLowerCase();
  const label = String(raw.label || '').trim() || deriveAccountLabel(email || id);
  const aliases = Array.isArray(raw.aliases)
    ? [...new Set(raw.aliases.map((s) => String(s || '').trim().toLowerCase()).filter(Boolean))]
    : [];
  const brokerAccount = isOfficialCliBrokerAccount(raw);
  return {
    id,
    email,
    label,
    aliases,
    access_token: String(raw.access_token || '').trim(),
    refresh_token: brokerAccount ? '' : String(raw.refresh_token || '').trim(),
    token_type: String(raw.token_type || 'Bearer'),
    scope: String(raw.scope || ''),
    expiry_date: Number(raw.expiry_date || 0),
    client_id: brokerAccount ? '' : String(raw.client_id || '').trim(),
    client_secret: brokerAccount ? '' : String(raw.client_secret || '').trim(),
    quota_project_id: String(raw.quota_project_id || '').trim(),
    token_uri: brokerAccount ? '' : String(raw.token_uri || '').trim(),
    auth_source: brokerAccount ? OFFICIAL_COLAB_CLI_BROKER_SOURCE : String(raw.auth_source || '').trim(),
    added_at: String(raw.added_at || new Date().toISOString()),
  };
}

export function isAccessTokenUnexpired(acc, now = Date.now()) {
  const accessToken = typeof acc?.access_token === 'string' ? acc.access_token.trim() : '';
  return Boolean(accessToken && acc?.expiry_date && now < acc.expiry_date);
}

export function hasUsableAccountToken(acc, now = Date.now()) {
  return Boolean(isOfficialCliBrokerAccount(acc) || acc?.refresh_token || isAccessTokenUnexpired(acc, now));
}

export function resolveAccountFromStore(store, accountHint = null) {
  if (!store || !Array.isArray(store.accounts) || !store.accounts.length) return null;
  const rawHint = String(accountHint || '').trim().toLowerCase();
  if (!rawHint) {
    return store.accounts.find((a) => a.id === store.active_account_id) || store.accounts[0];
  }
  const cleanHint = rawHint.replace(/[.。]+$/, '');
  const matchesHint = (val) => {
    const lower = String(val || '').trim().toLowerCase();
    return Boolean(lower) && (lower === rawHint || (cleanHint && lower === cleanHint));
  };

  const exact = store.accounts.find(
    (a) =>
      matchesHint(a.id) ||
      matchesHint(a.email) ||
      matchesHint(a.label) ||
      (Array.isArray(a.aliases) && a.aliases.some(matchesHint))
  );
  if (exact) return exact;

  const localMatches = store.accounts.filter((a) => {
    const email = String(a.email || '').trim().toLowerCase();
    const at = email.indexOf('@');
    if (at <= 0) return false;
    return matchesHint(email.slice(0, at));
  });
  if (localMatches.length === 1) return localMatches[0];

  const needle = cleanHint || rawHint;
  const partials = store.accounts.filter(
    (a) =>
      a.id.toLowerCase().includes(rawHint) ||
      a.email.toLowerCase().includes(rawHint) ||
      a.label.toLowerCase().includes(rawHint) ||
      (Array.isArray(a.aliases) && a.aliases.some((al) => al.includes(rawHint) || al.includes(needle))) ||
      (needle !== rawHint && (
        a.id.toLowerCase().includes(needle) ||
        a.email.toLowerCase().includes(needle) ||
        a.label.toLowerCase().includes(needle)
      ))
  );
  if (partials.length === 1) return partials[0];
  return null;
}

export function createAccountStore({
  accountsPath,
  tokenPath,
  defaultScope = '',
  syncLegacyMirror = true,
  lockTimeoutMs = 35_000,
  lockRetryMs = 25,
}) {
  let cachedStore = null;
  let cachedMtimeMs = -1;
  let lockDepth = 0;
  let brokerQueue = Promise.resolve();
  const brokerLockContext = new AsyncLocalStorage();
  const lockPath = `${accountsPath}.lock`;
  const brokerLockPath = `${accountsPath}.broker.lock`;

  function acquireAccountLock() {
    const startedAt = Date.now();
    for (;;) {
      let fd;
      try {
        fs.mkdirSync(path.dirname(accountsPath), { recursive: true });
        if (process.platform !== 'win32') fs.chmodSync(path.dirname(accountsPath), 0o700);
        fd = fs.openSync(lockPath, 'wx', 0o600);
        try {
          fs.writeFileSync(fd, String(process.pid));
        } finally {
          fs.closeSync(fd);
        }
        return () => {
          try {
            fs.unlinkSync(lockPath);
          } catch {}
        };
      } catch (error) {
        if (fd !== undefined) {
          try {
            fs.closeSync(fd);
          } catch {}
          try {
            fs.unlinkSync(lockPath);
          } catch {}
        }
        if (error?.code !== 'EEXIST') throw error;
        // Never break a lock owned by another process. A crash-left lock requires
        // an explicit administrator decision after confirming no writer is active.
        if (Date.now() - startedAt >= lockTimeoutMs) throw new Error('ACCOUNT_LOCK_TIMEOUT');
        Atomics.wait(lockWaitArray, 0, 0, lockRetryMs);
      }
    }
  }

  function withAccountLock(callback) {
    if (lockDepth > 0) return callback();
    const release = acquireAccountLock();
    lockDepth += 1;
    try {
      return callback();
    } finally {
      lockDepth -= 1;
      release();
    }
  }

  async function acquireBrokerLock() {
    const startedAt = Date.now();
    for (;;) {
      let fd;
      try {
        fs.mkdirSync(path.dirname(accountsPath), { recursive: true });
        if (process.platform !== 'win32') fs.chmodSync(path.dirname(accountsPath), 0o700);
        fd = fs.openSync(brokerLockPath, 'wx', 0o600);
        try {
          fs.writeFileSync(fd, String(process.pid));
        } finally {
          fs.closeSync(fd);
        }
        return () => {
          try {
            fs.unlinkSync(brokerLockPath);
          } catch {}
        };
      } catch (error) {
        if (fd !== undefined) {
          try {
            fs.closeSync(fd);
          } catch {}
          try {
            fs.unlinkSync(brokerLockPath);
          } catch {}
        }
        if (error?.code !== 'EEXIST') throw error;
        if (Date.now() - startedAt >= lockTimeoutMs) throw new Error('ACCOUNT_LOCK_TIMEOUT');
        // Yield to the event loop instead of blocking it while another process refreshes.
        await new Promise((resolve) => setTimeout(resolve, lockRetryMs));
      }
    }
  }

  function withBrokerLock(callback) {
    if (brokerLockContext.getStore()?.held) return callback();
    const run = brokerQueue.then(async () => {
      const release = await acquireBrokerLock();
      return brokerLockContext.run({ held: true }, async () => {
        try {
          return await callback();
        } finally {
          release();
        }
      });
    });
    brokerQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  function cloneStore(store) {
    return {
      version: store.version,
      active_account_id: store.active_account_id,
      accounts: store.accounts.map((a) => ({ ...a, aliases: [...a.aliases] })),
    };
  }

  function getAccountsMtimeMs() {
    try {
      return fs.statSync(accountsPath).mtimeMs;
    } catch {
      return -1;
    }
  }

  function syncLegacyTokenMirror(store) {
    try {
      const active = store.accounts.find((a) => a.id === store.active_account_id) || store.accounts[0] || null;
      if (!active || (!active.access_token && !active.refresh_token)) {
        try {
          if (fs.existsSync(tokenPath)) fs.unlinkSync(tokenPath);
        } catch {}
        return true;
      }
      writeJsonSafe(tokenPath, {
        access_token: active.access_token,
        refresh_token: active.refresh_token || '',
        token_type: active.token_type || 'Bearer',
        scope: active.scope || defaultScope,
        expiry_date: active.expiry_date || 0,
      });
      return true;
    } catch {
      // accounts.json is authoritative. A derived legacy mirror is best-effort and
      // must never turn a committed account write into a misleading failed import.
      return false;
    }
  }

  function loadAccountsStore() {
    const mtime = getAccountsMtimeMs();
    if (cachedStore && mtime >= 0 && mtime === cachedMtimeMs) {
      return cloneStore(cachedStore);
    }
    const raw = readJsonSafe(accountsPath, null);
    let store;
    if (raw && Array.isArray(raw.accounts)) {
      const dedup = new Map();
      for (const item of raw.accounts) {
        if (!item || typeof item !== 'object') continue;
        const norm = normalizeAccountEntry(item);
        dedup.set(norm.id, norm);
      }
      store = {
        version: 1,
        active_account_id: String(raw.active_account_id || '').trim().toLowerCase(),
        accounts: [...dedup.values()],
      };
    } else {
      store = { version: 1, active_account_id: '', accounts: [] };
      const legacy = syncLegacyMirror ? readJsonSafe(tokenPath, null) : null;
      if (legacy && legacy.access_token) {
        const email = decodeJwtEmail(legacy.id_token) || '';
        const norm = normalizeAccountEntry({
          id: email || 'default',
          email,
          label: email ? deriveAccountLabel(email) : '默认账号',
          access_token: legacy.access_token,
          refresh_token: legacy.refresh_token || '',
          token_type: legacy.token_type || 'Bearer',
          scope: legacy.scope || defaultScope,
          expiry_date: Number(legacy.expiry_date || 0),
        });
        store.accounts.push(norm);
        store.active_account_id = norm.id;
        writeJsonSafe(accountsPath, store);
      }
    }

    if (store.accounts.length === 0) {
      store.active_account_id = '';
    } else if (!store.accounts.some((a) => a.id === store.active_account_id)) {
      const preferred = store.accounts.find((a) => hasUsableAccountToken(a)) || store.accounts[0];
      store.active_account_id = preferred.id;
    }
    const needsBrokerScrub = raw && Array.isArray(raw.accounts) && raw.accounts.some((item) =>
      isOfficialCliBrokerAccount(item) && (
        item.auth_source !== OFFICIAL_COLAB_CLI_BROKER_SOURCE ||
        item.refresh_token || item.client_id || item.client_secret || item.token_uri
      )
    );
    if (needsBrokerScrub) saveAccountsStore(store);
    cachedStore = cloneStore(store);
    cachedMtimeMs = getAccountsMtimeMs();
    return store;
  }

  function saveAccountsStore(store) {
    const dedup = new Map();
    for (const item of Array.isArray(store.accounts) ? store.accounts : []) {
      const norm = normalizeAccountEntry(item);
      dedup.set(norm.id, norm);
    }
    const normalized = {
      version: 1,
      active_account_id: String(store.active_account_id || '').trim().toLowerCase(),
      accounts: [...dedup.values()],
    };
    if (normalized.accounts.length === 0) {
      normalized.active_account_id = '';
    } else if (!normalized.accounts.some((a) => a.id === normalized.active_account_id)) {
      const preferred = normalized.accounts.find((a) => hasUsableAccountToken(a)) || normalized.accounts[0];
      normalized.active_account_id = preferred.id;
    }
    if (!syncLegacyMirror && fs.existsSync(tokenPath)) {
      // Remove the derived legacy mirror before committing the authoritative file.
      // If this fails, the old accounts.json remains untouched and no new partial state is committed.
      fs.unlinkSync(tokenPath);
    }
    writeJsonSafe(accountsPath, normalized);
    if (syncLegacyMirror) syncLegacyTokenMirror(normalized);
    cachedStore = cloneStore(normalized);
    cachedMtimeMs = getAccountsMtimeMs();
    return normalized;
  }

  function resolveAccount(accountHint = null, store = loadAccountsStore()) {
    return resolveAccountFromStore(store, accountHint);
  }

  function upsertAccount(entry, { setActive = true } = {}) {
    const store = loadAccountsStore();
    const norm = normalizeAccountEntry(entry);
    const idx = store.accounts.findIndex(
      (a) => a.id === norm.id || (norm.email && a.email === norm.email)
    );
    if (idx >= 0) {
      const prev = store.accounts[idx];
      const merged = normalizeAccountEntry({
        ...prev,
        ...norm,
        id: norm.email || prev.id,
        email: norm.email || prev.email,
        label: entry.label ? String(entry.label).trim() : prev.label || norm.label,
        aliases: entry.aliases !== undefined ? norm.aliases : prev.aliases || [],
        refresh_token: Object.hasOwn(entry, 'refresh_token') ? norm.refresh_token : prev.refresh_token || '',
        client_id: entry.client_id !== undefined ? norm.client_id : prev.client_id || '',
        client_secret: entry.client_secret !== undefined ? norm.client_secret : prev.client_secret || '',
        quota_project_id: entry.quota_project_id !== undefined ? norm.quota_project_id : prev.quota_project_id,
        token_uri: entry.token_uri !== undefined ? norm.token_uri : prev.token_uri || '',
        auth_source: entry.auth_source !== undefined ? norm.auth_source : prev.auth_source || '',
        added_at: prev.added_at || norm.added_at,
      });
      store.accounts[idx] = merged;
      if (setActive) store.active_account_id = merged.id;
      const saved = saveAccountsStore(store);
      return saved.accounts.find((a) => a.id === merged.id);
    }
    store.accounts.push(norm);
    if (setActive || !store.active_account_id) {
      store.active_account_id = norm.id;
    }
    const saved = saveAccountsStore(store);
    return saved.accounts.find((a) => a.id === norm.id);
  }

  function upsertAccountWithAuthSourceCheck(entry, {
    setActive = true,
    requiredAuthSource = '',
    requiredEmail = '',
    force = false,
    conflictCode = 'CLIENT_IDENTITY_CONFLICT',
  } = {}) {
    const store = loadAccountsStore();
    const norm = normalizeAccountEntry(entry);
    const existing = store.accounts.find(
      (account) => account.id === norm.id || (norm.email && account.email === norm.email)
    );
    const allowedSources = (Array.isArray(requiredAuthSource) ? requiredAuthSource : [requiredAuthSource])
      .filter(Boolean);
    const conflict = () => {
      const error = new Error(conflictCode);
      error.code = conflictCode;
      throw error;
    };
    if (requiredEmail && (!existing || existing.email !== requiredEmail)) conflict();
    if (existing && allowedSources.length && !allowedSources.includes(existing.auth_source) && !force) {
      conflict();
    }
    return upsertAccount(entry, { setActive });
  }

  function hydrateLegacyAccountEmail(accountId, resolvedEmail) {
    const email = String(resolvedEmail || '').trim().toLowerCase();
    if (!email) return null;
    const store = loadAccountsStore();
    const idx = store.accounts.findIndex((a) => a.id === accountId);
    if (idx < 0) return null;
    const legacyAcc = store.accounts[idx];
    if (legacyAcc.email) return legacyAcc;

    const existingIdx = store.accounts.findIndex((a, i) => i !== idx && (a.id === email || a.email === email));
    const wasActive = store.active_account_id === legacyAcc.id;

    if (existingIdx >= 0) {
      const target = store.accounts[existingIdx];
      const merged = normalizeAccountEntry({
        ...legacyAcc,
        ...target,
        id: email,
        email,
        label: target.label && target.label !== '默认账号' ? target.label : deriveAccountLabel(email),
        access_token: target.access_token || legacyAcc.access_token,
        refresh_token: target.refresh_token || legacyAcc.refresh_token,
        expiry_date: Math.max(Number(target.expiry_date || 0), Number(legacyAcc.expiry_date || 0)),
      });
      store.accounts[existingIdx] = merged;
      store.accounts.splice(idx, 1);
      if (wasActive) store.active_account_id = merged.id;
      const saved = saveAccountsStore(store);
      return { account: saved.accounts.find((a) => a.id === merged.id), previousId: legacyAcc.id, merged: true };
    }

    const upgraded = normalizeAccountEntry({
      ...legacyAcc,
      id: email,
      email,
      label: legacyAcc.label && legacyAcc.label !== '默认账号' ? legacyAcc.label : deriveAccountLabel(email),
    });
    store.accounts[idx] = upgraded;
    if (wasActive) store.active_account_id = upgraded.id;
    const saved = saveAccountsStore(store);
    return { account: saved.accounts.find((a) => a.id === upgraded.id), previousId: legacyAcc.id, merged: false };
  }

  function clearAccountTokens(accountId) {
    const store = loadAccountsStore();
    const idx = store.accounts.findIndex((a) => a.id === accountId);
    if (idx < 0) return;
    store.accounts[idx] = normalizeAccountEntry({
      ...store.accounts[idx],
      access_token: '',
      refresh_token: '',
      expiry_date: 0,
    });
    saveAccountsStore(store);
  }

  function removeAccount(accountHint = null) {
    const store = loadAccountsStore();
    const target = resolveAccount(accountHint, store);
    if (!target) return { removed: null, store };
    store.accounts = store.accounts.filter((a) => a.id !== target.id);
    if (store.active_account_id === target.id) {
      const nextAcc = store.accounts.find((a) => hasUsableAccountToken(a)) || store.accounts[0] || null;
      store.active_account_id = nextAcc ? nextAcc.id : '';
    }
    const saved = saveAccountsStore(store);
    return { removed: target, store: saved };
  }

  function clearAllTokens() {
    const store = loadAccountsStore();
    store.accounts = store.accounts.map((a) =>
      normalizeAccountEntry({ ...a, access_token: '', refresh_token: '', expiry_date: 0 })
    );
    saveAccountsStore(store);
    try {
      if (fs.existsSync(tokenPath)) fs.unlinkSync(tokenPath);
    } catch {}
  }

  function clearGlobalBoundTokens() {
    const store = loadAccountsStore();
    const clearedIds = [];
    store.accounts = store.accounts.map((a) => {
      if (a.client_id) return a;
      clearedIds.push(a.id);
      return normalizeAccountEntry({ ...a, access_token: '', refresh_token: '', expiry_date: 0 });
    });
    saveAccountsStore(store);
    return clearedIds;
  }

  function setActiveAccount(accountHint) {
    const store = loadAccountsStore();
    const target = resolveAccount(accountHint, store);
    if (!target) return null;
    store.active_account_id = target.id;
    const saved = saveAccountsStore(store);
    return saved.accounts.find((a) => a.id === target.id);
  }

  function getActiveAccount(store = loadAccountsStore()) {
    return resolveAccount(null, store);
  }

  const locked = (callback) => (...args) => withAccountLock(() => callback(...args));
  return {
    withBrokerLock,
    loadAccountsStore: locked(loadAccountsStore),
    saveAccountsStore: locked(saveAccountsStore),
    resolveAccount: locked(resolveAccount),
    upsertAccount: locked(upsertAccount),
    upsertAccountWithAuthSourceCheck: locked(upsertAccountWithAuthSourceCheck),
    hydrateLegacyAccountEmail: locked(hydrateLegacyAccountEmail),
    clearAccountTokens: locked(clearAccountTokens),
    removeAccount: locked(removeAccount),
    clearAllTokens: locked(clearAllTokens),
    clearGlobalBoundTokens: locked(clearGlobalBoundTokens),
    setActiveAccount: locked(setActiveAccount),
    getActiveAccount: locked(getActiveAccount),
  };
}
