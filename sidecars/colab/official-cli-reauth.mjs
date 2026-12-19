import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isOfficialCliBrokerAccount, writeJsonSafe } from './accounts.mjs';
import {
  OfficialCliAuthError,
  importOfficialCliAccessTokenAccount,
  refreshOfficialCliBrokerAccount,
  resolveOfficialCliPython,
} from './official-colab-cli-auth.mjs';
import { isValidQuotaProjectId } from './proxy.mjs';

export const OFFICIAL_CLI_REAUTH_FLOW = 'official-cli-reauth';
export const CLI_REAUTH_STATE_FILES = Object.freeze({
  running: 'running',
  success: 'success',
  error: 'error',
  cancel: 'cancel',
  helperPid: 'helper.pid',
});
export const DEFAULT_CLI_REAUTH_TIMEOUT_MS = 10 * 60_000;
export const DEFAULT_CLI_REAUTH_POLL_MS = 250;
export const DEFAULT_CLI_REAUTH_CANCEL_GRACE_MS = 1_500;

const HELPER_SCRIPT_PATH = fileURLToPath(new URL('./official_cli_remote_reauth.py', import.meta.url));
const MAX_STATE_FILE_BYTES = 4096;
const LAUNCHER_KILL_GRACE_MS = 250;
const PASSTHROUGH_ENV_KEYS = [
  'HOME',
  'PATH',
  'LANG',
  'LC_ALL',
  'TZ',
  'TMPDIR',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
];

export const CLI_REAUTH_ERROR_CODES = Object.freeze({
  UI_TOKEN_REQUIRED: 'UI_TOKEN_REQUIRED',
  UNSUPPORTED_PLATFORM: 'UNSUPPORTED_PLATFORM',
  ACCOUNT_NOT_FOUND: 'ACCOUNT_NOT_FOUND',
  ACCOUNT_NOT_OFFICIAL_CLI: 'ACCOUNT_NOT_OFFICIAL_CLI',
  CONFIRM_REQUIRED: 'CONFIRM_REQUIRED',
  ALREADY_RUNNING: 'ALREADY_RUNNING',
  STATE_FAILED: 'STATE_FAILED',
  QUOTA_PROJECT_REQUIRED: 'QUOTA_PROJECT_REQUIRED',
  QUOTA_PROJECT_INVALID: 'QUOTA_PROJECT_INVALID',
  INVALID_STATE: 'INVALID_STATE',
  TERMINAL_LAUNCH_FAILED: 'TERMINAL_LAUNCH_FAILED',
  TIMEOUT: 'TIMEOUT',
  CANCELLED: 'CANCELLED',
  CANCEL_FAILED: 'CANCEL_FAILED',
  PANEL_REFRESH_FAILED: 'PANEL_REFRESH_FAILED',
  REAUTH_FAILED: 'REAUTH_FAILED',
});

const ERROR_MESSAGES = Object.freeze({
  UI_TOKEN_REQUIRED: '缺少 ANTIGRAVITY_SIDECAR_UI_TOKEN，已拒绝启动官方 CLI 重新授权。',
  UNSUPPORTED_PLATFORM: '官方 CLI Terminal 重新授权仅支持 macOS，当前平台未启动任何流程。',
  ACCOUNT_NOT_FOUND: '未找到要重新授权的账号，未启动官方 CLI。',
  ACCOUNT_NOT_OFFICIAL_CLI: '只有官方 CLI broker 账号能使用终端重新授权；普通面板 OAuth 保持原流程。',
  CONFIRM_REQUIRED: '新 CLI 登录会覆盖全域 credential，必须先明确确认，才允许启动。',
  ALREADY_RUNNING: '已有一个官方 CLI 重新授权正在运行，请先完成或取消它。',
  STATE_FAILED: '无法创建本次重新授权的私有状态目录，未启动官方 CLI。',
  QUOTA_PROJECT_REQUIRED: '缺少 quota project，未启动官方 CLI；请先在面板保存有效的 Google Cloud project ID。',
  QUOTA_PROJECT_INVALID: 'quota project ID 无效，未启动官方 CLI；请检查后重试。',
  INVALID_STATE: '重新授权状态文件无效，已中止且不会读取或导入任何 credential。',
  TERMINAL_LAUNCH_FAILED: '无法启动本机 macOS Terminal，请检查 Terminal 与官方 CLI Python 后重试。',
  TIMEOUT: '等待终端重新授权超时；只有确认 helper 退出后才会清理状态目录。',
  CANCELLED: '已确认 Terminal helper 退出，并清理本次状态目录。',
  CANCEL_FAILED: '无法确认 Terminal helper 已退出，未删除状态目录，也未声称取消成功；请在 Terminal 中止进程后重试。',
  PANEL_REFRESH_FAILED: '官方 CLI credential 已保存，但面板读取、验证或更新账号失败。',
  REAUTH_FAILED: '官方 CLI 重新授权失败；请查看本机 Terminal 中的静态错误后重试。',
});

const HELPER_ERROR_CODES = new Set([
  'REAUTH_CANCELLED',
  'REAUTH_CONFIG_INVALID',
  'REAUTH_UNSUPPORTED_CLI',
  'REAUTH_KEYRING_WRITE_FAILED',
  'REAUTH_STATUS_WRITE_FAILED',
  'REAUTH_MISSING_REQUIRED_SCOPE',
  'REAUTH_NO_REFRESH_TOKEN',
  'REAUTH_USERINFO_FAILED',
  'REAUTH_COLAB_PERMISSION_DENIED',
  'REAUTH_ACCOUNT_IDENTITY_MISMATCH',
  'REAUTH_VALIDATION_FAILED',
  'REAUTH_FAILED',
]);

const HELPER_ERROR_MESSAGES = Object.freeze({
  REAUTH_CONFIG_INVALID: '官方 CLI OAuth 或 quota project 配置无效，未覆盖官方 CLI credential。',
  REAUTH_MISSING_REQUIRED_SCOPE: '授权缺少 Colab 或 userinfo.email 权限，未覆盖官方 CLI credential。',
  REAUTH_NO_REFRESH_TOKEN: 'Google 未返回 refresh token，未覆盖官方 CLI credential。',
  REAUTH_USERINFO_FAILED: '新 credential 的 Google userinfo 验证失败，未覆盖官方 CLI credential。',
  REAUTH_COLAB_PERMISSION_DENIED: '新 credential 的 Colab 只读验证失败，未覆盖官方 CLI credential；请检查 quota project 和权限。',
  REAUTH_ACCOUNT_IDENTITY_MISMATCH: 'Terminal 中授权的 Google 账号与面板目标账号不一致，未覆盖官方 CLI credential。',
  REAUTH_VALIDATION_FAILED: '新 credential 预验证失败，未覆盖官方 CLI credential。',
  REAUTH_KEYRING_WRITE_FAILED: '官方 CLI credential 保存或读回验证失败，本次重登未确认；请检查 keyring，必要时运行 node import-official-cli.mjs。',
  REAUTH_STATUS_WRITE_FAILED: '官方 CLI credential 已保存，但状态文件写入失败；请运行 node import-official-cli.mjs 读取，无需重新 OAuth。',
});

const TERMINAL_LAUNCHER = `on run argv
  if (count of argv) is not 4 then error "invalid arguments"
  set pythonPath to item 1 of argv
  set helperPath to item 2 of argv
  set stateDir to item 3 of argv
  set quotaProject to item 4 of argv
  set identityFile to stateDir & "/helper.pid"
  -- Terminal 继承的 TMPDIR 未必同 sidecar 一样（例如 app 由其他 app 启动时会带住对方 env），
  -- helper 会用 tempfile.gettempdir() 校验 state dir 的父目录，所以这里强制把 TMPDIR 对齐到 state dir 的父目录。
  set tempRoot to do shell script "dirname " & (quoted form of stateDir)
  set commandText to "exec env TMPDIR=" & (quoted form of tempRoot) & " " & (quoted form of pythonPath) & " " & (quoted form of helperPath) & " --state-dir " & (quoted form of stateDir) & " --quota-project " & (quoted form of quotaProject)
  tell application "Terminal"
    activate
    do script commandText
  end tell
  set waited to 0
  repeat while waited < 300
    try
      set identityAlias to POSIX file identityFile as alias
      exit repeat
    end try
    delay 0.1
    set waited to waited + 1
  end repeat
  try
    set identityAlias to POSIX file identityFile as alias
  on error
    error "helper identity was not created"
  end try
end run`;

// 官方 CLI 的 remote flow 需要一个真正带控制台的窗口让用户粘贴授权码：
// macOS 用 Terminal + osascript，Windows 用 cmd 窗口 + 批处理包装。
const SUPPORTED_TERMINAL_PLATFORMS = new Set(['darwin', 'win32']);
// 固定 ASCII 标题：cmd 的代码页不可靠，而 focus-terminal 要靠这个标题匹配窗口。
export const WINDOWS_TERMINAL_TITLE = 'Colab Panel - official CLI auth';

export function buildWindowsLauncherScript({
  pythonPath,
  helperScriptPath,
  stateDir,
  quotaProjectId,
  tempRoot,
}) {
  const quote = (value) => `"${String(value).replace(/"/g, '""')}"`;
  return [
    '@echo off',
    'setlocal',
    `title ${WINDOWS_TERMINAL_TITLE}`,
    // 和 macOS 一样：helper 用 tempfile.gettempdir() 校验 state dir 的父目录，
    // 所以把 TEMP/TMP 对齐到 sidecar 的 tempRoot（%TEMP% 可能来自另一套环境）。
    `set "TEMP=${tempRoot}"`,
    `set "TMP=${tempRoot}"`,
    'set "PYTHONUTF8=1"',
    `${quote(pythonPath)} ${quote(helperScriptPath)} --state-dir ${quote(stateDir)} --quota-project ${quote(quotaProjectId)}`,
    'echo.',
    'echo [Colab Panel] authorization finished; you can close this window.',
    'pause >nul',
    '',
  ].join('\r\n');
}

export class OfficialCliReauthError extends Error {
  constructor(code, { causeCode = '' } = {}) {
    const safeCode = Object.hasOwn(CLI_REAUTH_ERROR_CODES, code) ? code : CLI_REAUTH_ERROR_CODES.REAUTH_FAILED;
    super(ERROR_MESSAGES[safeCode]);
    this.name = 'OfficialCliReauthError';
    this.code = safeCode;
    if (safeCode === CLI_REAUTH_ERROR_CODES.PANEL_REFRESH_FAILED && causeCode) {
      this.causeCode = String(causeCode);
    }
  }
}

function fail(code, options) {
  throw new OfficialCliReauthError(code, options);
}

export function toSafeCliReauthError(error) {
  if (error instanceof OfficialCliReauthError) return error;
  if (error instanceof OfficialCliAuthError) {
    return new OfficialCliReauthError(CLI_REAUTH_ERROR_CODES.PANEL_REFRESH_FAILED, { causeCode: error.code });
  }
  return new OfficialCliReauthError(CLI_REAUTH_ERROR_CODES.REAUTH_FAILED);
}

export function createCliReauthPendingStarts() {
  const pending = new Map();
  return {
    begin(accountId) {
      const key = String(accountId || '').trim().toLowerCase();
      const token = { accountId: key, cancelled: false };
      pending.set(key, token);
      return token;
    },
    has(accountId) {
      return pending.has(String(accountId || '').trim().toLowerCase());
    },
    get(accountId) {
      return pending.get(String(accountId || '').trim().toLowerCase()) || null;
    },
    delete(accountId) {
      return pending.delete(String(accountId || '').trim().toLowerCase());
    },
    cancel(accountId) {
      const token = this.get(accountId);
      if (!token) return false;
      token.cancelled = true;
      return true;
    },
    cancelAll() {
      let count = 0;
      for (const token of pending.values()) {
        token.cancelled = true;
        count += 1;
      }
      return count;
    },
    get size() {
      return pending.size;
    },
  };
}

export function sanitizeCliReauthEnv(env = process.env) {
  const sanitized = {};
  for (const key of PASSTHROUGH_ENV_KEYS) {
    if (typeof env[key] === 'string' && env[key]) sanitized[key] = env[key];
  }
  return sanitized;
}

function safePublicSession(session) {
  return {
    sessionId: session.id,
    accountId: session.accountId,
    startedAt: session.startedAt,
  };
}

function safeOutcome(session, status, code = '') {
  return {
    status,
    ...(code ? { code } : {}),
    ...safePublicSession(session),
    completedAt: new Date().toISOString(),
  };
}

function isPrivateFile(fsImpl, filePath, platform) {
  try {
    const stat = fsImpl.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_STATE_FILE_BYTES) return false;
    return platform === 'win32' || (stat.mode & 0o777) === 0o600;
  } catch {
    return false;
  }
}

function readStateFile(fsImpl, filePath, expectedStatus, platform) {
  if (!isPrivateFile(fsImpl, filePath, platform)) {
    fail(CLI_REAUTH_ERROR_CODES.INVALID_STATE);
  }
  let value;
  try {
    value = JSON.parse(fsImpl.readFileSync(filePath, 'utf8'));
  } catch {
    fail(CLI_REAUTH_ERROR_CODES.INVALID_STATE);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.status !== expectedStatus) {
    fail(CLI_REAUTH_ERROR_CODES.INVALID_STATE);
  }
  const keys = Object.keys(value).sort();
  const expectedKeys = expectedStatus === 'error'
    ? ['completed_at', 'error_code', 'status']
    : ['completed_at', 'status'];
  const allowedKeys = expectedStatus === 'error'
    ? [...expectedKeys, 'detail'].sort()
    : [...expectedKeys, 'quota_project_id'].sort();
  if (!expectedKeys.every((key) => keys.includes(key)) || keys.some((key) => !allowedKeys.includes(key))) {
    fail(CLI_REAUTH_ERROR_CODES.INVALID_STATE);
  }
  if ('detail' in value &&
      (typeof value.detail !== 'string' || !/^HTTP [1-5][0-9]{2}( [A-Z][A-Z0-9_]{0,63})?$/.test(value.detail))) {
    fail(CLI_REAUTH_ERROR_CODES.INVALID_STATE);
  }
  // The helper may report the per-account project it auto-discovered.
  if ('quota_project_id' in value &&
      (typeof value.quota_project_id !== 'string' || !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(value.quota_project_id))) {
    fail(CLI_REAUTH_ERROR_CODES.INVALID_STATE);
  }
  if (!Number.isFinite(Date.parse(value.completed_at))) fail(CLI_REAUTH_ERROR_CODES.INVALID_STATE);
  if (expectedStatus === 'error' &&
      (typeof value.error_code !== 'string' || !/^[A-Z][A-Z0-9_]{0,63}$/.test(value.error_code))) {
    fail(CLI_REAUTH_ERROR_CODES.INVALID_STATE);
  }
  return value;
}

export function applyCliReauthOutcomeToAuthState(authState, reauth, {
  panelFlowActive = false,
  belongsToActiveAccount = true,
  reset = () => {},
} = {}) {
  if (panelFlowActive || (reauth.accountId && !belongsToActiveAccount)) return reauth;
  if (reauth.status === 'idle' || reauth.status === 'success') reset();
  if (reauth.status === 'running' || reauth.status === 'refreshing') {
    authState.status = 'pending';
    authState.error = reauth.error || '';
    authState.authUrl = '';
  } else if (reauth.status === 'error' && reauth.error) {
    authState.status = 'error';
    authState.error = reauth.error;
    authState.authUrl = '';
  } else if (reauth.status === 'cancelled') {
    authState.status = 'idle';
    authState.error = '';
    authState.authUrl = '';
    reset();
  }
  return reauth;
}

export function createOfficialCliReauthManager(options = {}) {
  const accountStore = options.accountStore;
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const fsImpl = options.fsImpl || fs;
  const spawnImpl = options.spawnImpl || spawn;
  const execFileImpl = options.execFileImpl || execFile;
  const killImpl = options.killImpl || ((pid, signal) => process.kill(pid, signal));
  const psPath = options.psPath || '/bin/ps';
  const tempRoot = path.resolve(options.tempRoot || os.tmpdir());
  const home = options.home || os.homedir();
  const timeoutMs = options.timeoutMs ?? DEFAULT_CLI_REAUTH_TIMEOUT_MS;
  const launchTimeoutMs = options.launchTimeoutMs ?? 35_000;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_CLI_REAUTH_POLL_MS;
  const cancelGraceMs = options.cancelGraceMs ?? DEFAULT_CLI_REAUTH_CANCEL_GRACE_MS;
  const refreshAccount = options.refreshAccount || refreshOfficialCliBrokerAccount;
  const importAccount = options.importAccount || importOfficialCliAccessTokenAccount;
  const onEvent = typeof options.onEvent === 'function' ? options.onEvent : () => {};
  const helperScriptPath = options.helperScriptPath || HELPER_SCRIPT_PATH;
  const osascriptPath = options.osascriptPath || '/usr/bin/osascript';
  const cmdPath = options.cmdPath || 'cmd.exe';
  const powershellPath = options.powershellPath || 'powershell.exe';
  let active = null;
  let lastOutcome = { status: 'idle' };
  let closed = false;

  function writeState(session, name, value) {
    writeJsonSafe(path.join(session.dir, name), value, { fsImpl, platform });
  }

  function cleanupSession(session) {
    const dir = path.resolve(session.dir);
    if (path.dirname(dir) !== tempRoot || !path.basename(dir).startsWith('.cli-reauth-')) {
      return false;
    }
    fsImpl.rmSync(dir, { recursive: true, force: true });
    return true;
  }

  function stopLauncher(session) {
    const child = session.launcher;
    if (!child || child.exitCode != null || child.signalCode != null) return;
    try {
      child.kill?.('SIGTERM');
    } catch {}
    if (session.killTimer) clearTimeout(session.killTimer);
    session.killTimer = setTimeout(() => {
      try {
        child.kill?.('SIGKILL');
      } catch {}
    }, LAUNCHER_KILL_GRACE_MS);
    session.killTimer.unref?.();
  }

  // ps 的日期会跟随 locale（中文环境会输出「六 12月/19 ...」），
  // 身份比对必须固定 C locale，否则取消时永远匹配不上。
  function identityProbeEnv() {
    if (platform === 'win32') return { ...process.env };
    return { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'C', LANG: 'C' };
  }

  function execFileAsync(command, args, timeoutMs = 2000) {
    return new Promise((resolve, reject) => {
      execFileImpl(command, args, {
        encoding: 'utf8',
        env: identityProbeEnv(),
        timeout: timeoutMs,
        // Only one PID's lstart/comm is read; output is never logged.
        maxBuffer: 64 * 1024,
        shell: false,
        windowsHide: true,
      }, (error, stdout, stderr) => {
        if (error) reject(error);
        else resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
      });
    });
  }

  function normalizeProcessValue(value) {
    return String(value || '').trim().replace(/\s+/g, ' ');
  }

  function readHelperIdentity(session) {
    const filePath = path.join(session.dir, CLI_REAUTH_STATE_FILES.helperPid);
    if (!fsImpl.existsSync(filePath) || !isPrivateFile(fsImpl, filePath, platform)) {
      fail(CLI_REAUTH_ERROR_CODES.INVALID_STATE);
    }
    let value;
    try {
      value = JSON.parse(fsImpl.readFileSync(filePath, 'utf8'));
    } catch {
      fail(CLI_REAUTH_ERROR_CODES.INVALID_STATE);
    }
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        Object.keys(value).sort().join(',') !== 'executable,pid,started_at' ||
        !Number.isInteger(value.pid) || value.pid <= 1 ||
        typeof value.started_at !== 'string' || !value.started_at.trim() || value.started_at.length > 256 ||
        typeof value.executable !== 'string' || !value.executable.trim() || value.executable.length > 512) {
      fail(CLI_REAUTH_ERROR_CODES.INVALID_STATE);
    }
    return {
      pid: value.pid,
      started_at: normalizeProcessValue(value.started_at),
      executable: normalizeProcessValue(value.executable),
    };
  }

  async function windowsProcessIdentity(pid) {
    const script = `$p = Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue; ` +
      `if ($p) { $p.StartTime.ToUniversalTime().ToString('o') + '|' + $p.Path }`;
    let stdout;
    try {
      ({ stdout } = await execFileAsync(
        powershellPath,
        ['-NoProfile', '-NonInteractive', '-Command', script],
        15_000
      ));
    } catch {
      return { exists: false };
    }
    const raw = String(stdout || '').trim();
    if (!raw) return { exists: false };
    const separator = raw.indexOf('|');
    if (separator <= 0) return { exists: false };
    const startedAt = normalizeProcessValue(raw.slice(0, separator));
    const executablePath = normalizeProcessValue(raw.slice(separator + 1));
    if (!startedAt || !executablePath) return { exists: false };
    return { exists: true, pid, started_at: startedAt, executable: executablePath };
  }

  async function processIdentity(pid) {
    if (platform === 'win32') return await windowsProcessIdentity(pid);
    let started;
    let executable;
    try {
      [started, executable] = await Promise.all([
        execFileAsync(psPath, ['-p', String(pid), '-o', 'lstart=']),
        execFileAsync(psPath, ['-p', String(pid), '-o', 'comm=']),
      ]);
    } catch (error) {
      if (error?.code === 1) return { exists: false };
      throw error;
    }
    const startedAt = normalizeProcessValue(started.stdout);
    const executablePath = normalizeProcessValue(executable.stdout);
    if (!startedAt || !executablePath) return { exists: false };
    return { exists: true, pid, started_at: startedAt, executable: executablePath };
  }

  function processNameOf(value) {
    return String(normalizeProcessValue(value)).split(/[\\/]/).pop();
  }

  function sameProcessName(left, right) {
    if (normalizeProcessValue(left) === normalizeProcessValue(right)) return true;
    // 同一个可执行文件可能有多种路径写法（家目录 symlink／firmlink、大小写），
    // 退一步只比文件名；PID 复用仍由 started_at 拦住。
    return Boolean(processNameOf(left)) && processNameOf(left) === processNameOf(right);
  }

  function identityMatches(expected, current) {
    return Boolean(
      current.exists &&
      current.pid === expected.pid &&
      normalizeProcessValue(current.started_at) === normalizeProcessValue(expected.started_at) &&
      sameProcessName(current.executable, expected.executable)
    );
  }

  async function signalHelper(session, expected, signal) {
    const current = await processIdentity(expected.pid);
    if (!identityMatches(expected, current)) return false;
    try {
      killImpl(expected.pid, signal);
      return true;
    } catch (error) {
      if (error?.code === 'ESRCH') return false;
      throw error;
    }
  }

  async function waitForHelperExit(session, expected, timeoutMs) {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    do {
      const current = await processIdentity(expected.pid);
      if (!identityMatches(expected, current)) return true;
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 50));
    } while (true);
  }

  async function stopHelper(session) {
    await session.launchPromise;
    stopLauncher(session);
    const expected = session.helperIdentity || readHelperIdentity(session);
    const current = await processIdentity(expected.pid);
    if (!identityMatches(expected, current)) return 'exited';
    await signalHelper(session, expected, 'SIGTERM');
    if (await waitForHelperExit(session, expected, cancelGraceMs)) return 'exited';
    await signalHelper(session, expected, 'SIGKILL');
    if (await waitForHelperExit(session, expected, 1000)) return 'exited';
    return 'running';
  }

  function finalize(session, outcome) {
    if (session.finished) return session.outcome;
    session.finished = true;
    session.outcome = outcome;
    clearInterval(session.pollTimer);
    clearInterval(session.identityTimer);
    clearTimeout(session.timeoutTimer);
    clearTimeout(session.launchTimer);
    session.launchTimer = null;
    session.identityTimer = null;
    session.rejectLaunch?.(new OfficialCliReauthError(CLI_REAUTH_ERROR_CODES.TERMINAL_LAUNCH_FAILED));
    if (session.killTimer) clearTimeout(session.killTimer);
    session.pollTimer = null;
    session.timeoutTimer = null;
    session.killTimer = null;
    try {
      cleanupSession(session);
    } catch {}
    if (active === session) active = null;
    lastOutcome = {
      status: outcome.status,
      ...(outcome.code ? { code: outcome.code } : {}),
      ...(outcome.error ? { error: outcome.error } : {}),
      ...(outcome.causeCode ? { causeCode: outcome.causeCode } : {}),
      sessionId: session.id,
      accountId: outcome.accountId ?? session.accountId,
      completedAt: outcome.completedAt,
    };
    session.resolveCompletion(outcome);
    try {
      onEvent(outcome);
    } catch {}
    return outcome;
  }

  function finishError(session, error, status = 'error') {
    const safe = toSafeCliReauthError(error);
    const outcome = safeOutcome(session, status, safe.code);
    outcome.error = safe.message;
    if (safe.causeCode) outcome.causeCode = safe.causeCode;
    return finalize(session, outcome);
  }

  async function poll(session) {
    if (session.finished || session.finalizing || session.polling) return;
    session.polling = true;
    try {
      const successPath = path.join(session.dir, CLI_REAUTH_STATE_FILES.success);
      const errorPath = path.join(session.dir, CLI_REAUTH_STATE_FILES.error);
      const hasSuccess = fsImpl.existsSync(successPath);
      const hasError = fsImpl.existsSync(errorPath);
      if (hasSuccess && hasError) fail(CLI_REAUTH_ERROR_CODES.INVALID_STATE);

      if (session.cancelRequested) return;

      if (hasError) {
        const state = readStateFile(fsImpl, errorPath, 'error', platform);
        const code = HELPER_ERROR_CODES.has(state.error_code)
          ? state.error_code
          : CLI_REAUTH_ERROR_CODES.REAUTH_FAILED;
        const error = new OfficialCliReauthError(CLI_REAUTH_ERROR_CODES.REAUTH_FAILED);
        error.code = code;
        const baseMessage = state.error_code === 'REAUTH_CANCELLED'
          ? ERROR_MESSAGES.CANCELLED
          : HELPER_ERROR_MESSAGES[state.error_code] || `官方 CLI 重新授权失败（${code}）；请查看本机 Terminal 后重试。`;
        // The helper only ever writes an allow-listed status snippet here.
        error.message = state.error_code !== 'REAUTH_CANCELLED' && state.detail
          ? `${baseMessage}（${state.detail}）`
          : baseMessage;
        const outcome = safeOutcome(session, 'error', code);
        outcome.error = error.message;
        finalize(session, outcome);
        return;
      }

      if (!hasSuccess) return;
      const successState = readStateFile(fsImpl, successPath, 'success', platform);
      // The helper may have auto-picked this account's own quota project.
      const effectiveProjectId = typeof successState.quota_project_id === 'string' && successState.quota_project_id
        ? successState.quota_project_id
        : session.quotaProjectId;
      session.finalizing = true;
      clearInterval(session.pollTimer);
      clearInterval(session.identityTimer);
      clearTimeout(session.timeoutTimer);
      session.pollTimer = null;
      session.identityTimer = null;
      session.timeoutTimer = null;
      try {
        let saved;
        if (session.newAccount) {
          saved = await importAccount({
            accountStore,
            quotaProjectId: effectiveProjectId,
            proxyFetch: options.proxyFetch,
            force: true,
          });
        } else {
          saved = await refreshAccount({
            accountStore,
            accountId: session.accountId,
            quotaProjectId: effectiveProjectId,
            proxyFetch: options.proxyFetch,
            forceRefresh: true,
          });
        }
        const outcome = safeOutcome(session, 'success', 'SUCCESS');
        if (session.newAccount && saved?.id) outcome.accountId = saved.id;
        finalize(session, outcome);
      } catch (error) {
        const safe = error instanceof OfficialCliAuthError
          ? new OfficialCliReauthError(CLI_REAUTH_ERROR_CODES.PANEL_REFRESH_FAILED, { causeCode: error.code })
          : new OfficialCliReauthError(CLI_REAUTH_ERROR_CODES.PANEL_REFRESH_FAILED);
        const outcome = safeOutcome(session, 'error', safe.code);
        outcome.error = safe.message;
        if (safe.causeCode) {
          outcome.causeCode = safe.causeCode;
          const cause = new OfficialCliAuthError(safe.causeCode);
          outcome.error = `${safe.message} 原始原因：${cause.message}`;
        }
        finalize(session, outcome);
      }
    } catch (error) {
      finishError(session, error);
    } finally {
      session.polling = false;
    }
  }

  function cancellationResult(session, outcome = session.outcome) {
    if (!outcome) return { ok: true, status: 'running' };
    return {
      ok: outcome.status !== 'error',
      status: outcome.status,
      ...(outcome.code ? { code: outcome.code } : {}),
      ...(outcome.error ? { error: outcome.error } : {}),
    };
  }

  async function requestCancellation(session, code, status) {
    if (session.cancelPromise) return session.cancelPromise;
    session.cancelPromise = requestCancellationImpl(session, code, status);
    try {
      return await session.cancelPromise;
    } finally {
      session.cancelPromise = null;
    }
  }

  async function requestCancellationImpl(session, code, status) {
    if (session.finished) return cancellationResult(session);
    if (session.finalizing) {
      await session.completion;
      return cancellationResult(session);
    }
    if (!session.cancelRequested) {
      session.cancelRequested = true;
      session.cancelCode = code;
      session.cancelStatus = status;
      session.cancelError = '';
      try {
        writeState(session, CLI_REAUTH_STATE_FILES.cancel, {
          status: 'cancel_requested',
          requested_at: new Date().toISOString(),
        });
      } catch {
        session.cancelRequested = false;
        session.cancelError = ERROR_MESSAGES.CANCEL_FAILED;
        return { ok: false, status: 'running', code: CLI_REAUTH_ERROR_CODES.CANCEL_FAILED, error: session.cancelError };
      }
    }

    let stopState = 'running';
    try {
      stopState = await stopHelper(session);
    } catch {
      stopState = 'running';
    }
    if (session.finished) return cancellationResult(session);
    if (stopState === 'running') {
      session.cancelError = ERROR_MESSAGES.CANCEL_FAILED;
      return { ok: false, status: 'running', code: CLI_REAUTH_ERROR_CODES.CANCEL_FAILED, error: session.cancelError };
    }

    session.cancelError = '';
    const hasSuccess = fsImpl.existsSync(path.join(session.dir, CLI_REAUTH_STATE_FILES.success));
    const hasError = fsImpl.existsSync(path.join(session.dir, CLI_REAUTH_STATE_FILES.error));
    if (hasSuccess || hasError) {
      // The helper finished before cancellation could take effect. Preserve and
      // process that outcome instead of discarding a successfully saved grant.
      session.cancelRequested = false;
      await poll(session);
      if (!session.finished) await session.completion;
      return cancellationResult(session);
    }

    const outcome = safeOutcome(session, status, code);
    if (status === 'error') outcome.error = ERROR_MESSAGES[code] || ERROR_MESSAGES.REAUTH_FAILED;
    finalize(session, outcome);
    return cancellationResult(session, outcome);
  }

  function start({ accountId, newAccount = false, confirmReplace = false, quotaProjectId: quotaProjectOverride = '' } = {}) {
    if (!SUPPORTED_TERMINAL_PLATFORMS.has(platform)) fail(CLI_REAUTH_ERROR_CODES.UNSUPPORTED_PLATFORM);
    if (typeof env.ANTIGRAVITY_SIDECAR_UI_TOKEN !== 'string' || !env.ANTIGRAVITY_SIDECAR_UI_TOKEN.trim()) {
      fail(CLI_REAUTH_ERROR_CODES.UI_TOKEN_REQUIRED);
    }
    if (closed) fail(CLI_REAUTH_ERROR_CODES.REAUTH_FAILED);
    if (active) fail(CLI_REAUTH_ERROR_CODES.ALREADY_RUNNING);
    if (newAccount && confirmReplace !== true) fail(CLI_REAUTH_ERROR_CODES.CONFIRM_REQUIRED);
    const id = String(accountId || '').trim();
    let account = null;
    if (!newAccount) {
      if (!id || !accountStore || typeof accountStore.resolveAccount !== 'function') {
        fail(CLI_REAUTH_ERROR_CODES.ACCOUNT_NOT_FOUND);
      }
      account = accountStore.resolveAccount(id);
      if (!account) fail(CLI_REAUTH_ERROR_CODES.ACCOUNT_NOT_FOUND);
      if (!isOfficialCliBrokerAccount(account)) fail(CLI_REAUTH_ERROR_CODES.ACCOUNT_NOT_OFFICIAL_CLI);
    }
    let quotaProjectValue;
    try {
      quotaProjectValue = quotaProjectOverride || (typeof options.quotaProjectId === 'function'
        ? options.quotaProjectId()
        : options.quotaProjectId);
    } catch {
      fail(CLI_REAUTH_ERROR_CODES.QUOTA_PROJECT_INVALID);
    }
    const quotaProjectId = String(quotaProjectValue || account?.quota_project_id || '').trim();
    if (!quotaProjectId) fail(CLI_REAUTH_ERROR_CODES.QUOTA_PROJECT_REQUIRED);
    if (!isValidQuotaProjectId(quotaProjectId)) fail(CLI_REAUTH_ERROR_CODES.QUOTA_PROJECT_INVALID);
    if (!fsImpl.existsSync(helperScriptPath)) fail(CLI_REAUTH_ERROR_CODES.TERMINAL_LAUNCH_FAILED);

    const pythonPath = resolveOfficialCliPython({
      pythonPath: options.pythonPath || '',
      env,
      home,
      fsImpl,
      platform,
    });
    let dir;
    try {
      dir = fsImpl.mkdtempSync(path.join(tempRoot, '.cli-reauth-'));
      if (platform !== 'win32') fsImpl.chmodSync(dir, 0o700);
    } catch {
      if (dir) {
        try {
          fsImpl.rmSync(dir, { recursive: true, force: true });
        } catch {}
      }
      fail(CLI_REAUTH_ERROR_CODES.STATE_FAILED);
    }

    const session = {
      id: path.basename(dir),
      dir,
      accountId: newAccount ? '' : account.id,
      newAccount,
      quotaProjectId,
      startedAt: new Date().toISOString(),
      launcher: null,
      helperIdentity: null,
      launchPromise: null,
      resolveLaunch: null,
      rejectLaunch: null,
      launchTimer: null,
      identityTimer: null,
      launchAcknowledged: false,
      pollTimer: null,
      timeoutTimer: null,
      killTimer: null,
      polling: false,
      finalizing: false,
      finished: false,
      cancelRequested: false,
      cancelCode: '',
      cancelStatus: 'cancelled',
      cancelError: '',
      cancelPromise: null,
      outcome: null,
      resolveCompletion: null,
      completion: null,
    };
    session.completion = new Promise((resolve) => {
      session.resolveCompletion = resolve;
    });
    session.launchPromise = new Promise((resolve, reject) => {
      session.resolveLaunch = resolve;
      session.rejectLaunch = reject;
    });
    session.launchPromise.catch(() => {});

    try {
      writeState(session, CLI_REAUTH_STATE_FILES.running, {
        status: 'running',
        created_at: session.startedAt,
        account_id: session.newAccount ? '*' : session.accountId,
      });
    } catch {
      try {
        cleanupSession(session);
      } catch {}
      fail(CLI_REAUTH_ERROR_CODES.STATE_FAILED);
    }

    active = session;
    try {
      if (platform === 'win32') {
        const launcherScriptPath = path.join(dir, 'launch.cmd');
        fsImpl.writeFileSync(
          launcherScriptPath,
          buildWindowsLauncherScript({
            pythonPath,
            helperScriptPath,
            stateDir: dir,
            quotaProjectId,
            tempRoot: path.dirname(dir),
          }),
          { encoding: 'utf8' }
        );
        // `start` 会为子进程创建一个新的控制台窗口（Node 自己 spawn python 不会带控制台，
        // 而官方 remote flow 需要用户在窗口里粘贴授权码）。/D 指定工作目录，命令用相对
        // 文件名，避免路径带空格时被 cmd 的引号规则弄坏。
        session.launcher = spawnImpl(
          cmdPath,
          ['/d', '/c', 'start', '', '/D', dir, 'cmd.exe', '/k', 'launch.cmd'],
          {
            env: sanitizeCliReauthEnv(env),
            shell: false,
            stdio: ['ignore', 'ignore', 'ignore'],
            windowsHide: true,
            detached: true,
          }
        );
      } else {
        session.launcher = spawnImpl(
          osascriptPath,
          ['-e', TERMINAL_LAUNCHER, pythonPath, helperScriptPath, dir, quotaProjectId],
          {
            env: sanitizeCliReauthEnv(env),
            shell: false,
            stdio: ['ignore', 'ignore', 'ignore'],
            windowsHide: true,
          }
        );
      }
    } catch {
      session.rejectLaunch?.(new OfficialCliReauthError(CLI_REAUTH_ERROR_CODES.TERMINAL_LAUNCH_FAILED));
      active = null;
      try {
        cleanupSession(session);
      } catch {}
      fail(CLI_REAUTH_ERROR_CODES.TERMINAL_LAUNCH_FAILED);
    }

    session.launcher?.on?.('error', () => {
      const error = new OfficialCliReauthError(CLI_REAUTH_ERROR_CODES.TERMINAL_LAUNCH_FAILED);
      session.rejectLaunch?.(error);
      finishError(session, error);
    });
    session.launcher?.on?.('close', (code) => {
      if (session.finished) return;
      // Windows 上 launcher 只是 `start`，它会立即退出（退出码 0），
      // 不代表 helper 已经起来 —— 身份文件一律交给下面的轮询确认。
      if (platform === 'win32') return;
      if (code === 0) {
        try {
          session.helperIdentity = readHelperIdentity(session);
          session.launchAcknowledged = true;
          clearTimeout(session.launchTimer);
          session.launchTimer = null;
          session.resolveLaunch?.();
        } catch (error) {
          const safe = toSafeCliReauthError(error);
          session.rejectLaunch?.(safe);
          finishError(session, safe);
        }
        return;
      }
      const error = new OfficialCliReauthError(CLI_REAUTH_ERROR_CODES.TERMINAL_LAUNCH_FAILED);
      session.rejectLaunch?.(error);
      finishError(session, error);
    });
    session.launchTimer = setTimeout(() => {
      const error = new OfficialCliReauthError(CLI_REAUTH_ERROR_CODES.TERMINAL_LAUNCH_FAILED);
      session.rejectLaunch?.(error);
      stopLauncher(session);
      finishError(session, error);
    }, launchTimeoutMs);
    session.launchTimer.unref?.();
    // 平台无关的启动确认：只要 helper 写出合法的 helper.pid 就算起来了。
    // macOS 的 AppleScript 也在等同一个文件，这里再轮询一次可以覆盖
    // Windows（`start` 立即返回）以及 AppleScript 来不及回报的情况。
    session.identityTimer = setInterval(() => {
      if (session.finished || session.launchAcknowledged) return;
      let identity;
      try {
        identity = readHelperIdentity(session);
      } catch {
        return;
      }
      session.helperIdentity = identity;
      session.launchAcknowledged = true;
      if (session.identityTimer) clearInterval(session.identityTimer);
      session.identityTimer = null;
      clearTimeout(session.launchTimer);
      session.launchTimer = null;
      session.resolveLaunch?.();
    }, 100);
    session.identityTimer.unref?.();
    session.pollTimer = setInterval(() => {
      void poll(session);
    }, pollIntervalMs);
    session.timeoutTimer = setTimeout(() => {
      void requestCancellation(session, CLI_REAUTH_ERROR_CODES.TIMEOUT, 'error');
    }, timeoutMs);
    void poll(session);

    return {
      ok: true,
      status: 'running',
      flow: OFFICIAL_CLI_REAUTH_FLOW,
      ...safePublicSession(session),
    };
  }

  async function cancel() {
    if (!active) return cancellationResult(null, lastOutcome || { status: 'idle' });
    return await requestCancellation(active, CLI_REAUTH_ERROR_CODES.CANCELLED, 'cancelled');
  }

  function status() {
    if (active) {
      return {
        status: active.finalizing ? 'refreshing' : 'running',
        flow: OFFICIAL_CLI_REAUTH_FLOW,
        ...safePublicSession(active),
        ...(active.cancelError ? { error: active.cancelError } : {}),
      };
    }
    return { flow: OFFICIAL_CLI_REAUTH_FLOW, ...lastOutcome };
  }

  function isAccountActive(accountId) {
    return Boolean(active && (!active.accountId || active.accountId === String(accountId || '').trim().toLowerCase()));
  }

  function reset() {
    if (!active) lastOutcome = { status: 'idle' };
  }

  async function shutdown() {
    closed = true;
    if (active) await cancel();
  }

  return { start, cancel, status, isAccountActive, reset, shutdown };
}
