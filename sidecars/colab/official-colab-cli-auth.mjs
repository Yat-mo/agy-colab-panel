import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  OFFICIAL_COLAB_CLI_AUTH_SOURCES,
  OFFICIAL_COLAB_CLI_BROKER_SOURCE,
  isAccessTokenUnexpired,
  isOfficialCliBrokerAccount,
} from './accounts.mjs';
import { isValidQuotaProjectId } from './proxy.mjs';

export { OFFICIAL_COLAB_CLI_AUTH_SOURCES, OFFICIAL_COLAB_CLI_BROKER_SOURCE } from './accounts.mjs';
export const OFFICIAL_COLAB_CLI_AUTH_SOURCE = OFFICIAL_COLAB_CLI_BROKER_SOURCE;
export const OFFICIAL_COLAB_CLI_KEYRING_SERVICE = 'google-colab-cli';
export const OFFICIAL_COLAB_CLI_KEYRING_USERNAME = 'oauth_token';
export const GOOGLE_USERINFO_URL = 'https://www.googleapis.com/oauth2/v3/userinfo';
export const COLAB_API_BASE = 'https://colaboratory.googleapis.com';
export const COLAB_VALIDATION_PATH = '/v1beta/subscription';
export const COLAB_OAUTH_SCOPE = 'https://www.googleapis.com/auth/colaboratory';
export const USERINFO_EMAIL_OAUTH_SCOPE = 'https://www.googleapis.com/auth/userinfo.email';

const MAX_HELPER_OUTPUT_LENGTH = 64 * 1024;
const DEFAULT_HELPER_TIMEOUT_MS = 15_000;
const DEFAULT_KILL_GRACE_MS = 250;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const HELPER_SCRIPT_PATH = fileURLToPath(new URL('./official_cli_access_token.py', import.meta.url));
export function getBrokerExpiryDate(expiryDate) {
  const expiry = Number(expiryDate);
  if (!Number.isFinite(expiry)) throw new OfficialCliAuthError(IMPORT_ERROR_CODES.INVALID_CREDENTIAL);
  // Use the official expiry verbatim. Artificial early expiry can make the official
  // library return the same still-valid token repeatedly and cause a refresh storm.
  return expiry;
}

export const IMPORT_ERROR_CODES = Object.freeze({
  INVALID_ARGUMENTS: 'INVALID_ARGUMENTS',
  INVALID_CREDENTIAL: 'INVALID_CREDENTIAL',
  CREDENTIAL_NOT_FOUND: 'CREDENTIAL_NOT_FOUND',
  INTERACTIVE_AUTH_REQUIRED: 'INTERACTIVE_AUTH_REQUIRED',
  CREDENTIAL_READ_FAILED: 'CREDENTIAL_READ_FAILED',
  OFFICIAL_REFRESH_FAILED: 'OFFICIAL_REFRESH_FAILED',
  KEYRING_UNAVAILABLE: 'KEYRING_UNAVAILABLE',
  KEYRING_TIMEOUT: 'KEYRING_TIMEOUT',
  USERINFO_FAILED: 'USERINFO_FAILED',
  COLAB_PERMISSION_DENIED: 'COLAB_PERMISSION_DENIED',
  CLIENT_IDENTITY_CONFLICT: 'CLIENT_IDENTITY_CONFLICT',
  ACCOUNT_IDENTITY_MISMATCH: 'ACCOUNT_IDENTITY_MISMATCH',
  ACCOUNT_STORAGE_FAILED: 'ACCOUNT_STORAGE_FAILED',
  LOOPBACK_CONFIG_INVALID: 'LOOPBACK_CONFIG_INVALID',
  LOOPBACK_UNSUPPORTED_CLI: 'LOOPBACK_UNSUPPORTED_CLI',
  LOOPBACK_TIMEOUT: 'LOOPBACK_TIMEOUT',
  LOOPBACK_CANCELLED: 'LOOPBACK_CANCELLED',
  LOOPBACK_STATE_MISMATCH: 'LOOPBACK_STATE_MISMATCH',
  LOOPBACK_FAILED: 'LOOPBACK_FAILED',
  NO_REFRESH_TOKEN: 'NO_REFRESH_TOKEN',
  MISSING_REQUIRED_SCOPE: 'MISSING_REQUIRED_SCOPE',
  KEYRING_WRITE_FAILED: 'KEYRING_WRITE_FAILED',
  QUOTA_PROJECT_REQUIRED: 'QUOTA_PROJECT_REQUIRED',
  QUOTA_PROJECT_INVALID: 'QUOTA_PROJECT_INVALID',
  IMPORT_AFTER_LOGIN_FAILED: 'IMPORT_AFTER_LOGIN_FAILED',
  IMPORT_FAILED: 'IMPORT_FAILED',
});

const IMPORT_ERROR_MESSAGES = Object.freeze({
  INVALID_ARGUMENTS: '命令行参数无效；用法：node import-official-cli.mjs [--data-dir PATH] [--python PATH] [--force]。',
  INVALID_CREDENTIAL: '官方 CLI 返回的短期 credential 无效；请先运行 colab usage 完成 OAuth2 登录。',
  CREDENTIAL_NOT_FOUND: '未找到 google-colab-cli OAuth2 token；请先运行 colab usage 完成登录。',
  INTERACTIVE_AUTH_REQUIRED: '官方 CLI 需要重新交互登录；请先在终端运行 colab usage，再重试导入。',
  CREDENTIAL_READ_FAILED: '读取官方 CLI 短期 credential 失败；请检查官方 CLI 版本、Python 和 keyring。',
  OFFICIAL_REFRESH_FAILED: '官方 CLI 强制刷新失败；refresh grant 可能已失效，需要重新授权。',
  KEYRING_UNAVAILABLE: '无法启动官方 CLI Python；请使用 --python 指定其解释器。',
  KEYRING_TIMEOUT: '读取官方 CLI 钥匙串超时；请解锁钥匙串后重试。',
  USERINFO_FAILED: 'Google userinfo 验证失败，未写入账号；请检查网络和 OAuth2 权限。',
  COLAB_PERMISSION_DENIED: 'Colab 只读 API 验证失败，未写入账号；请确认该 credential 具有实际 Colab 权限。',
  CLIENT_IDENTITY_CONFLICT: '既有同邮箱账号使用其他登录方式；未作更改，明确使用 --force 才允许替换。',
  ACCOUNT_IDENTITY_MISMATCH: '官方 CLI 当前登录账号与面板账号不一致，未续期；请切换回原账号或重新导入。',
  ACCOUNT_STORAGE_FAILED: '账号存储不可用或写入锁超时，未完成导入。',
  LOOPBACK_CONFIG_INVALID: 'Loopback OAuth 配置无效；请检查 --config 中的 client_id、client_secret、auth_uri 和 token_uri。',
  LOOPBACK_UNSUPPORTED_CLI: '当前官方 CLI 或 Python 环境不支持 loopback 登录所需的 OAuth 库；请升级 google-colab-cli 后重试。',
  LOOPBACK_TIMEOUT: '等待浏览器授权超时；请重新运行 node colab-login.mjs，并在时限内完成授权。',
  LOOPBACK_CANCELLED: '浏览器授权已取消或被拒绝，未写入官方 CLI credential。',
  LOOPBACK_STATE_MISMATCH: 'OAuth state 校验失败，已中止登录；请重新运行 node colab-login.mjs。',
  LOOPBACK_FAILED: 'Loopback 登录失败；请检查本机回环端口、浏览器和网络后重试。',
  NO_REFRESH_TOKEN: 'Google 未返回 refresh token，未覆盖官方 CLI 登录；请重新授权并确保使用 offline access。',
  MISSING_REQUIRED_SCOPE: '授权缺少 Colab 或 userinfo.email 权限，未覆盖官方 CLI 登录；请在授权页勾选所需权限。',
  KEYRING_WRITE_FAILED: '写入官方 CLI 钥匙串失败；请解锁钥匙串后重试。',
  QUOTA_PROJECT_REQUIRED: 'Colab API 需要 quota project；请使用 --quota-project YOUR_PROJECT_ID 或设置 COLAB_QUOTA_PROJECT，并确认该项目已启用 colaboratory.googleapis.com。',
  QUOTA_PROJECT_INVALID: 'quota project ID 格式无效；应使用小写字母开头、仅含小写字母、数字和连字符的 6–30 字符 Google Cloud project ID。',
  IMPORT_AFTER_LOGIN_FAILED: 'Loopback 登录已成功并写入官方 CLI，但面板导入失败；请运行 node import-official-cli.mjs 重试导入，无需重新登录。',
  IMPORT_FAILED: '导入失败，未写入账号；请检查本地 credential 和网络后重试。',
});

export class OfficialCliAuthError extends Error {
  constructor(code) {
    const safeCode = Object.hasOwn(IMPORT_ERROR_CODES, code) ? code : IMPORT_ERROR_CODES.IMPORT_FAILED;
    super(IMPORT_ERROR_MESSAGES[safeCode]);
    this.name = 'OfficialCliAuthError';
    this.code = safeCode;
  }
}

export function toSafeImportError(error) {
  const code = error instanceof OfficialCliAuthError ? error.code : IMPORT_ERROR_CODES.IMPORT_FAILED;
  const safe = new OfficialCliAuthError(code);
  if (code === IMPORT_ERROR_CODES.IMPORT_AFTER_LOGIN_FAILED && error instanceof OfficialCliAuthError) {
    const causeCode = error.causeCode;
    if (Object.hasOwn(IMPORT_ERROR_CODES, causeCode) && causeCode !== IMPORT_ERROR_CODES.IMPORT_AFTER_LOGIN_FAILED) {
      const cause = new OfficialCliAuthError(causeCode);
      safe.causeCode = causeCode;
      safe.message = `${safe.message} 原始原因：${cause.message}`;
    }
  }
  if (code === IMPORT_ERROR_CODES.COLAB_PERMISSION_DENIED && error instanceof OfficialCliAuthError &&
      Number.isInteger(error.httpStatus) && error.httpStatus >= 400 && error.httpStatus <= 599) {
    safe.httpStatus = error.httpStatus;
  }
  if (code === IMPORT_ERROR_CODES.COLAB_PERMISSION_DENIED && error instanceof OfficialCliAuthError &&
      typeof error.colabErrorReason === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.colabErrorReason)) {
    safe.colabErrorReason = error.colabErrorReason;
  }
  return safe;
}

export function formatImportError(error) {
  const safe = toSafeImportError(error);
  const details = [];
  if (safe.httpStatus !== undefined) details.push(`HTTP ${safe.httpStatus}`);
  if (safe.colabErrorReason) details.push(safe.colabErrorReason);
  const suffix = details.length ? `（${details.join('；')}）` : '';
  return `${safe.code}: ${safe.message}${suffix}`;
}

function fail(code) {
  throw new OfficialCliAuthError(code);
}

function normalizeEmail(value) {
  const email = String(value || '').trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : '';
}

function normalizeScopes(value) {
  const values = Array.isArray(value) ? value : String(value || '').split(/\s+/);
  return [...new Set(values.map((scope) => String(scope || '').trim()).filter(Boolean))];
}

function responseIsOk(response) {
  if (!response) return false;
  if (typeof response.ok === 'boolean') return response.ok;
  return typeof response.status === 'number' && response.status >= 200 && response.status < 300;
}

async function fetchResponse(fetchImpl, url, options, errorCode, timeoutMs) {
  if (typeof fetchImpl !== 'function') fail(errorCode);
  try {
    return await fetchImpl(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    fail(errorCode);
  }
}

async function fetchJson(fetchImpl, url, options, errorCode, timeoutMs) {
  const response = await fetchResponse(fetchImpl, url, options, errorCode, timeoutMs);
  if (!responseIsOk(response)) fail(errorCode);
  try {
    return await response.json();
  } catch {
    fail(errorCode);
  }
}

export function resolveOfficialCliPython({
  pythonPath = '',
  env = process.env,
  home = os.homedir(),
  fsImpl = fs,
  platform = process.platform,
} = {}) {
  const explicit = String(pythonPath || env.COLAB_CLI_PYTHON || '').trim();
  if (explicit) return explicit;
  const executable = platform === 'win32' ? 'python.exe' : 'python';
  const candidates = [];
  const addUvCandidate = (toolDir) => {
    if (!toolDir) return;
    candidates.push(path.join(
      toolDir,
      'google-colab-cli',
      platform === 'win32' ? 'Scripts' : 'bin',
      executable
    ));
  };

  for (const directory of String(env.PATH || '').split(path.delimiter)) {
    if (!directory) continue;
    try {
      const colabPath = path.join(directory, platform === 'win32' ? 'colab.exe' : 'colab');
      if (!fsImpl.existsSync(colabPath)) continue;
      const realColabPath = fsImpl.realpathSync(colabPath);
      const binDir = path.dirname(realColabPath);
      candidates.push(path.join(binDir, executable));
      if (platform !== 'win32') candidates.push(path.join(binDir, 'python3'));
    } catch {}
  }
  addUvCandidate(env.UV_TOOL_DIR);
  if (env.XDG_DATA_HOME) addUvCandidate(path.join(env.XDG_DATA_HOME, 'uv', 'tools'));
  if (platform !== 'win32') addUvCandidate(path.join(home, '.local', 'share', 'uv', 'tools'));

  for (const candidate of candidates) {
    try {
      if (fsImpl.existsSync(candidate) && fsImpl.statSync(candidate).isFile()) return candidate;
    } catch {}
  }
  return platform === 'win32' ? 'python' : 'python3';
}

export function parseOfficialCliAccessTokenOutput(input, { now = Date.now() } = {}) {
  let raw = input;
  if (typeof input === 'string') {
    try {
      raw = JSON.parse(input);
    } catch {
      throw new OfficialCliAuthError(IMPORT_ERROR_CODES.INVALID_CREDENTIAL);
    }
  }
  try {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail(IMPORT_ERROR_CODES.INVALID_CREDENTIAL);
    const keys = Object.keys(raw).sort();
    if (keys.join(',') !== 'expiry_ms,scopes,token') fail(IMPORT_ERROR_CODES.INVALID_CREDENTIAL);
    const accessToken = typeof raw.token === 'string' ? raw.token.trim() : '';
    if (!accessToken) fail(IMPORT_ERROR_CODES.INVALID_CREDENTIAL);
    const expiryDate = Number(raw.expiry_ms);
    if (!Number.isFinite(expiryDate) || expiryDate <= Number(now)) fail(IMPORT_ERROR_CODES.INVALID_CREDENTIAL);
    const scopes = normalizeScopes(raw.scopes);
    if (!scopes.includes(COLAB_OAUTH_SCOPE) || !scopes.includes(USERINFO_EMAIL_OAUTH_SCOPE)) {
      fail(IMPORT_ERROR_CODES.INVALID_CREDENTIAL);
    }
    return { access_token: accessToken, expiry_date: expiryDate, scope: scopes.join(' ') };
  } catch (error) {
    throw toSafeImportError(error);
  }
}

export const OFFICIAL_REFRESH_MIN_GAP_MS = 5 * 60_000;

export function shouldForceOfficialRefresh(httpStatus, account) {
  return Number(httpStatus) === 401 && isOfficialCliBrokerAccount(account);
}

export function getOfficialRefreshGapMs(requestedGapMs = 0) {
  const requested = Number(requestedGapMs);
  return Math.max(Number.isFinite(requested) && requested > 0 ? requested : 0, OFFICIAL_REFRESH_MIN_GAP_MS);
}

export function requestOfficialCliAccessToken(options = {}) {
  const pythonPath = options.pythonPath || resolveOfficialCliPython({
    env: options.env || process.env,
    home: options.home,
    fsImpl: options.fsImpl || fs,
    platform: options.platform || process.platform,
  });
  const spawnImpl = options.spawnImpl || spawn;
  const timeoutMs = options.timeoutMs ?? DEFAULT_HELPER_TIMEOUT_MS;
  const killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  const scriptPath = options.scriptPath || HELPER_SCRIPT_PATH;
  const env = options.env || process.env;
  const helperArgs = [scriptPath];
  if (options.forceOfficialRefresh === true) helperArgs.push('--force-refresh');

  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnImpl(pythonPath, helperArgs, {
        env,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch {
      reject(new OfficialCliAuthError(IMPORT_ERROR_CODES.KEYRING_UNAVAILABLE));
      return;
    }

    let stdout = '';
    let settled = false;
    let timedOut = false;
    let outputTooLarge = false;
    let timer = null;
    let killTimer = null;
    const settle = (callback, value, preserveKillTimer = false) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      timer = null;
      if (killTimer && !preserveKillTimer) clearTimeout(killTimer);
      callback(value);
    };
    const terminate = () => {
      try {
        child.kill?.('SIGTERM');
      } catch {}
      killTimer = setTimeout(() => {
        try {
          child.kill?.('SIGKILL');
        } catch {}
      }, killGraceMs);
    };

    timer = setTimeout(() => {
      timedOut = true;
      terminate();
      settle(reject, new OfficialCliAuthError(IMPORT_ERROR_CODES.KEYRING_TIMEOUT), true);
    }, timeoutMs);

    child.stdout?.setEncoding?.('utf8');
    child.stderr?.setEncoding?.('utf8');
    child.stdout?.on?.('data', (chunk) => {
      if (settled) return;
      stdout += String(chunk);
      if (stdout.length > MAX_HELPER_OUTPUT_LENGTH && !outputTooLarge) {
        outputTooLarge = true;
        terminate();
        settle(reject, new OfficialCliAuthError(IMPORT_ERROR_CODES.CREDENTIAL_READ_FAILED), true);
      }
    });
    child.stderr?.on?.('data', () => {});
    child.on?.('error', () => {
      settle(reject, new OfficialCliAuthError(IMPORT_ERROR_CODES.KEYRING_UNAVAILABLE));
    });
    child.on?.('close', (code) => {
      if (settled) return;
      if (timedOut) {
        settle(reject, new OfficialCliAuthError(IMPORT_ERROR_CODES.KEYRING_TIMEOUT));
      } else if (outputTooLarge) {
        settle(reject, new OfficialCliAuthError(IMPORT_ERROR_CODES.CREDENTIAL_READ_FAILED));
      } else if (code === 3) {
        settle(reject, new OfficialCliAuthError(IMPORT_ERROR_CODES.CREDENTIAL_NOT_FOUND));
      } else if (code === 4) {
        settle(reject, new OfficialCliAuthError(IMPORT_ERROR_CODES.INTERACTIVE_AUTH_REQUIRED));
      } else if (code === 8) {
        settle(reject, new OfficialCliAuthError(IMPORT_ERROR_CODES.OFFICIAL_REFRESH_FAILED));
      } else if (code === 9) {
        settle(reject, new OfficialCliAuthError(IMPORT_ERROR_CODES.NO_REFRESH_TOKEN));
      } else if (code === 10) {
        settle(reject, new OfficialCliAuthError(IMPORT_ERROR_CODES.KEYRING_WRITE_FAILED));
      } else if (code !== 0) {
        settle(reject, new OfficialCliAuthError(IMPORT_ERROR_CODES.CREDENTIAL_READ_FAILED));
      } else {
        try {
          settle(resolve, parseOfficialCliAccessTokenOutput(stdout, { now: options.now ?? Date.now() }));
        } catch (error) {
          settle(reject, error);
        }
      }
    });
  });
}

async function fetchAuthoritativeEmail(accessToken, { fetchImpl, userinfoUrl, timeoutMs }) {
  const data = await fetchJson(
    fetchImpl,
    userinfoUrl,
    {
      method: 'GET',
      headers: { Authorization: `Bearer ${accessToken}` },
      redirect: 'error',
    },
    IMPORT_ERROR_CODES.USERINFO_FAILED,
    timeoutMs
  );
  const email = normalizeEmail(data?.email);
  if (!email || data?.email_verified !== true) fail(IMPORT_ERROR_CODES.USERINFO_FAILED);
  return email;
}

async function verifyColabPermission(accessToken, { fetchImpl, colabUrl, timeoutMs, quotaProjectId = '' }) {
  const projectId = String(quotaProjectId || '').trim();
  if (projectId && !isValidQuotaProjectId(projectId)) fail(IMPORT_ERROR_CODES.QUOTA_PROJECT_INVALID);
  const headers = { Authorization: `Bearer ${accessToken}` };
  if (projectId) headers['x-goog-user-project'] = projectId;
  const response = await fetchResponse(
    fetchImpl,
    colabUrl,
    {
      method: 'GET',
      headers,
      redirect: 'error',
    },
    IMPORT_ERROR_CODES.COLAB_PERMISSION_DENIED,
    timeoutMs
  );
  if (!responseIsOk(response)) {
    const error = new OfficialCliAuthError(IMPORT_ERROR_CODES.COLAB_PERMISSION_DENIED);
    error.httpStatus = response.status;
    throw error;
  }
  let payload;
  try {
    payload = await response.json();
  } catch {
    fail(IMPORT_ERROR_CODES.COLAB_PERMISSION_DENIED);
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    fail(IMPORT_ERROR_CODES.COLAB_PERMISSION_DENIED);
  }
}

async function importOfficialCliAccessTokenAccountImpl({
  accountStore,
  proxyFetch = globalThis.fetch,
  fetchImpl,
  accessTokenReader = requestOfficialCliAccessToken,
  readerOptions = {},
  force = false,
  quotaProjectId = '',
  label = '',
  now = Date.now,
  userinfoUrl = GOOGLE_USERINFO_URL,
  colabUrl = `${COLAB_API_BASE}${COLAB_VALIDATION_PATH}`,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
}) {
  try {
    if (!accountStore || typeof accountStore.upsertAccountWithAuthSourceCheck !== 'function') {
      fail(IMPORT_ERROR_CODES.ACCOUNT_STORAGE_FAILED);
    }
    const customLabel = String(label || '').trim();
    if (customLabel.length > 80) fail(IMPORT_ERROR_CODES.INVALID_ARGUMENTS);
    const nowMs = typeof now === 'function' ? Number(now()) : Number(now);
    const timestamp = Number.isFinite(nowMs) ? nowMs : Date.now();
    const fetch = fetchImpl || proxyFetch;

    // Official code owns refresh and keyring rotation. Only a short-lived token crosses IPC.
    const fresh = await accessTokenReader({ ...readerOptions, now: timestamp });
    const email = await fetchAuthoritativeEmail(fresh.access_token, {
      fetchImpl: fetch,
      userinfoUrl,
      timeoutMs: requestTimeoutMs,
    });
    await verifyColabPermission(fresh.access_token, {
      fetchImpl: fetch,
      colabUrl,
      timeoutMs: requestTimeoutMs,
      quotaProjectId,
    });

    const entry = {
      id: email,
      email,
      label: customLabel,
      access_token: fresh.access_token,
      refresh_token: '',
      token_type: 'Bearer',
      scope: fresh.scope,
      expiry_date: getBrokerExpiryDate(fresh.expiry_date, timestamp),
      client_id: '',
      client_secret: '',
      token_uri: '',
      auth_source: OFFICIAL_COLAB_CLI_AUTH_SOURCE,
      ...(quotaProjectId ? { quota_project_id: quotaProjectId } : {}),
      added_at: new Date(timestamp).toISOString(),
    };
    try {
      const saved = accountStore.upsertAccountWithAuthSourceCheck(entry, {
        setActive: true,
        requiredAuthSource: OFFICIAL_COLAB_CLI_AUTH_SOURCES,
        force,
      });
      if (!saved) fail(IMPORT_ERROR_CODES.ACCOUNT_STORAGE_FAILED);
      return saved;
    } catch (error) {
      if (error?.code === IMPORT_ERROR_CODES.CLIENT_IDENTITY_CONFLICT) {
        fail(IMPORT_ERROR_CODES.CLIENT_IDENTITY_CONFLICT);
      }
      if (error instanceof OfficialCliAuthError) throw error;
      fail(IMPORT_ERROR_CODES.ACCOUNT_STORAGE_FAILED);
    }
  } catch (error) {
    throw toSafeImportError(error);
  }
}

export async function importOfficialCliAccessTokenAccount(options) {
  const { accountStore } = options || {};
  if (!accountStore || typeof accountStore.withBrokerLock !== 'function') {
    throw new OfficialCliAuthError(IMPORT_ERROR_CODES.ACCOUNT_STORAGE_FAILED);
  }
  return accountStore.withBrokerLock(() => importOfficialCliAccessTokenAccountImpl(options));
}

async function refreshOfficialCliBrokerAccountImpl({
  accountStore,
  accountId,
  quotaProjectId = '',
  proxyFetch = globalThis.fetch,
  fetchImpl,
  accessTokenReader = requestOfficialCliAccessToken,
  readerOptions = {},
  forceRefresh = false,
  forceOfficialRefresh = false,
  now = Date.now,
  userinfoUrl = GOOGLE_USERINFO_URL,
  colabUrl = `${COLAB_API_BASE}${COLAB_VALIDATION_PATH}`,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
}) {
  try {
    if (!accountStore || typeof accountStore.resolveAccount !== 'function' ||
        typeof accountStore.upsertAccountWithAuthSourceCheck !== 'function') {
      fail(IMPORT_ERROR_CODES.ACCOUNT_STORAGE_FAILED);
    }
    const latest = accountStore.resolveAccount(accountId);
    if (!latest || !isOfficialCliBrokerAccount(latest)) {
      fail(IMPORT_ERROR_CODES.ACCOUNT_IDENTITY_MISMATCH);
    }
    const nowMs = typeof now === 'function' ? Number(now()) : Number(now);
    const timestamp = Number.isFinite(nowMs) ? nowMs : Date.now();
    if (!forceRefresh && isAccessTokenUnexpired(latest, timestamp)) return latest;
    const fetch = fetchImpl || proxyFetch;
    const fresh = await accessTokenReader({ ...readerOptions, now: timestamp, forceOfficialRefresh });
    const email = await fetchAuthoritativeEmail(fresh.access_token, {
      fetchImpl: fetch,
      userinfoUrl,
      timeoutMs: requestTimeoutMs,
    });
    if (email !== latest.email) fail(IMPORT_ERROR_CODES.ACCOUNT_IDENTITY_MISMATCH);
    await verifyColabPermission(fresh.access_token, {
      fetchImpl: fetch,
      colabUrl,
      timeoutMs: requestTimeoutMs,
      quotaProjectId: quotaProjectId || latest.quota_project_id || '',
    });

    const entry = {
      id: latest.email,
      email: latest.email,
      access_token: fresh.access_token,
      refresh_token: '',
      token_type: 'Bearer',
      client_id: '',
      client_secret: '',
      token_uri: '',
      auth_source: OFFICIAL_COLAB_CLI_AUTH_SOURCE,
      scope: fresh.scope || latest.scope,
      expiry_date: getBrokerExpiryDate(fresh.expiry_date, timestamp),
    };
    const saved = accountStore.upsertAccountWithAuthSourceCheck(entry, {
      setActive: false,
      requiredAuthSource: OFFICIAL_COLAB_CLI_AUTH_SOURCES,
      requiredEmail: latest.email,
      conflictCode: IMPORT_ERROR_CODES.ACCOUNT_IDENTITY_MISMATCH,
    });
    if (!saved) fail(IMPORT_ERROR_CODES.ACCOUNT_STORAGE_FAILED);
    return saved;
  } catch (error) {
    if (error?.code === IMPORT_ERROR_CODES.ACCOUNT_IDENTITY_MISMATCH ||
        error?.code === IMPORT_ERROR_CODES.CLIENT_IDENTITY_CONFLICT) {
      fail(IMPORT_ERROR_CODES.ACCOUNT_IDENTITY_MISMATCH);
    }
    if (error instanceof OfficialCliAuthError) throw error;
    if (error?.code === 'ACCOUNT_LOCK_TIMEOUT') fail(IMPORT_ERROR_CODES.ACCOUNT_STORAGE_FAILED);
    throw toSafeImportError(error);
  }
}

export async function refreshOfficialCliBrokerAccount(options) {
  const { accountStore } = options || {};
  if (!accountStore || typeof accountStore.withBrokerLock !== 'function') {
    throw new OfficialCliAuthError(IMPORT_ERROR_CODES.ACCOUNT_STORAGE_FAILED);
  }
  return accountStore.withBrokerLock(() => refreshOfficialCliBrokerAccountImpl(options));
}
