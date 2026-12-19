#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  createConfigLoader,
  normalizeQuotaProjectId,
  resolveImportDataDir,
  runImportOfficialCli,
  saveQuotaProjectConfig,
} from './import-official-cli.mjs';
import {
  IMPORT_ERROR_CODES,
  OfficialCliAuthError,
  formatImportError,
  resolveOfficialCliPython,
} from './sidecars/colab/official-colab-cli-auth.mjs';

const USAGE = 'Usage: node colab-login.mjs [--data-dir PATH] [--python PATH] [--config PATH] [--quota-project ID] [--timeout SECONDS] [--no-open] [--force]';
const HELPER_SCRIPT_PATH = fileURLToPath(new URL('./sidecars/colab/official_cli_loopback_login.py', import.meta.url));

export function parseColabLoginArgs(argv) {
  const options = {
    dataDir: '',
    pythonPath: '',
    configPath: '',
    quotaProject: '',
    timeoutSeconds: 300,
    noOpen: false,
    force: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--force') options.force = true;
    else if (arg === '--no-open') options.noOpen = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else if (['--data-dir', '--python', '--config', '--quota-project', '--timeout'].includes(arg)) {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) throw new OfficialCliAuthError(IMPORT_ERROR_CODES.INVALID_ARGUMENTS);
      if (arg === '--data-dir') options.dataDir = value;
      else if (arg === '--python') options.pythonPath = value;
      else if (arg === '--config') options.configPath = value;
      else if (arg === '--quota-project') options.quotaProject = value;
      else {
        const timeout = Number(value);
        if (!Number.isInteger(timeout) || timeout < 5 || timeout > 3600) {
          throw new OfficialCliAuthError(IMPORT_ERROR_CODES.INVALID_ARGUMENTS);
        }
        options.timeoutSeconds = timeout;
      }
      index += 1;
    } else {
      throw new OfficialCliAuthError(IMPORT_ERROR_CODES.INVALID_ARGUMENTS);
    }
  }
  return options;
}

function defaultOpenBrowser(url, { platform, spawnImpl, logger }) {
  const command = platform === 'darwin' ? 'open' : platform === 'win32' ? 'rundll32' : 'xdg-open';
  const args = platform === 'win32' ? ['url.dll,FileProtocolHandler', url] : [url];
  const child = spawnImpl(command, args, { stdio: 'ignore' });
  child?.on?.('error', () => {
    logger.error('Could not open a browser automatically; use the authorization URL printed above.');
  });
  return child;
}

async function consumeHelperOutput(child, { onAuthorizationUrl }) {
  const lines = readline.createInterface({ input: child.stdout });
  let statusOk = false;
  let errorCode = '';
  let colabHttpStatus;
  let colabErrorReason = '';
  for await (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.startsWith('AUTH_URL=')) {
      const url = line.slice('AUTH_URL='.length);
      await onAuthorizationUrl(url);
    } else if (line === 'STATUS=ok') {
      statusOk = true;
    } else if (line.startsWith('ERROR=')) {
      errorCode = line.slice('ERROR='.length);
    } else if (line.startsWith('DETAIL=colab_http_status=')) {
      const status = Number(line.slice('DETAIL=colab_http_status='.length));
      if (Number.isInteger(status) && status >= 400 && status <= 599) colabHttpStatus = status;
    } else if (line.startsWith('DETAIL=colab_error_reason=')) {
      const reason = line.slice('DETAIL=colab_error_reason='.length);
      if (/^[A-Z][A-Z0-9_]{0,63}$/.test(reason)) colabErrorReason = reason;
    }
  }
  return { statusOk, errorCode, colabHttpStatus, colabErrorReason };
}

const LOOPBACK_TEST_ENV_KEYS = [
  'ALMA_ALLOW_INSECURE_OAUTH_TEST',
  'OAUTHLIB_INSECURE_TRANSPORT',
  'COLAB_LOOPBACK_USERINFO_URL',
  'COLAB_LOOPBACK_COLAB_URL',
];

export function sanitizeLoopbackEnv(env, { allowInsecureOAuthTest = false } = {}) {
  const sanitized = { ...env };
  if (!allowInsecureOAuthTest) {
    for (const key of LOOPBACK_TEST_ENV_KEYS) delete sanitized[key];
  }
  return sanitized;
}

function waitForHelperClose(child) {
  return new Promise((resolve) => {
    child.once('error', (error) => resolve({ code: null, error }));
    child.once('exit', (code, signal) => resolve({ code, signal, error: null }));
  });
}

export async function runLoopbackHelper({
  pythonPath,
  helperScriptPath,
  configPath,
  timeoutSeconds,
  hardTimeoutGraceMs = 90_000,
  killGraceMs = 250,
  env,
  spawnImpl,
  openImpl,
  platform,
  logger,
  noOpen,
}) {
  const args = [helperScriptPath, '--timeout', String(timeoutSeconds)];
  if (configPath) args.push('--config', configPath);
  const child = spawnImpl(pythonPath, args, {
    env: { ...env, PYTHONUNBUFFERED: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  // Stderr is read and discarded: library errors can contain authorization
  // responses or credential material.
  child.stderr?.on('data', () => {});

  const openBrowser = openImpl || ((url) => defaultOpenBrowser(url, { platform, spawnImpl, logger }));
  const outputPromise = consumeHelperOutput(child, {
    onAuthorizationUrl: async (url) => {
      logger.log(`Authorize in your browser:\n${url}`);
      if (noOpen) return;
      try {
        await openBrowser(url);
      } catch {
        logger.error('Could not open a browser automatically; use the authorization URL printed above.');
      }
    },
  });
  const closePromise = waitForHelperClose(child);
  let hardTimer;
  let killTimer;
  let timedOut = false;
  let rejectHardTimeout;
  const hardTimeout = new Promise((_, reject) => {
    rejectHardTimeout = reject;
  });
  hardTimer = setTimeout(() => {
    timedOut = true;
    child.kill('SIGTERM');
    killTimer = setTimeout(() => {
      child.kill('SIGKILL');
      closePromise.then(() => {
        rejectHardTimeout(new OfficialCliAuthError(IMPORT_ERROR_CODES.LOOPBACK_TIMEOUT));
      });
    }, killGraceMs);
  }, timeoutSeconds * 1000 + hardTimeoutGraceMs);

  try {
    const raced = await Promise.race([
      Promise.all([outputPromise, closePromise]),
      hardTimeout,
    ]);
    if (timedOut) throw new OfficialCliAuthError(IMPORT_ERROR_CODES.LOOPBACK_TIMEOUT);
    const [output, close] = raced;
    if (close.code === 0 && output.statusOk) return;
    const failure = new OfficialCliAuthError(output.errorCode || IMPORT_ERROR_CODES.LOOPBACK_FAILED);
    if (output.colabHttpStatus !== undefined) failure.httpStatus = output.colabHttpStatus;
    if (output.colabErrorReason) failure.colabErrorReason = output.colabErrorReason;
    throw failure;
  } catch (error) {
    if (error instanceof OfficialCliAuthError) throw error;
    throw new OfficialCliAuthError(IMPORT_ERROR_CODES.LOOPBACK_FAILED);
  } finally {
    clearTimeout(hardTimer);
    clearTimeout(killTimer);
  }
}

export async function runColabLogin(argv = process.argv.slice(2), dependencies = {}) {
  const options = parseColabLoginArgs(argv);
  if (options.help) return { ok: true, help: true };
  const env = dependencies.env || process.env;
  const home = dependencies.home || os.homedir();
  const fsImpl = dependencies.fsImpl || fs;
  const platform = dependencies.platform || process.platform;
  const spawnImpl = dependencies.spawnImpl || spawn;
  const logger = dependencies.logger || console;
  const dataDir = resolveImportDataDir({ explicitDataDir: options.dataDir, env, home });
  const pythonPath = resolveOfficialCliPython({
    pythonPath: options.pythonPath,
    env,
    home,
    fsImpl,
    platform,
  });
  const helperScriptPath = dependencies.helperScriptPath || HELPER_SCRIPT_PATH;
  const savedQuotaProject = createConfigLoader(dataDir, fsImpl)().quota_project_id || '';
  const quotaProjectId = normalizeQuotaProjectId(
    options.quotaProject || env.COLAB_QUOTA_PROJECT || savedQuotaProject,
    { required: true }
  );
  if (options.quotaProject || env.COLAB_QUOTA_PROJECT) {
    saveQuotaProjectConfig(dataDir, quotaProjectId);
  }
  const childEnv = {
    ...sanitizeLoopbackEnv(env, {
      allowInsecureOAuthTest: dependencies.allowInsecureOAuthTest === true,
    }),
    COLAB_QUOTA_PROJECT: quotaProjectId,
  };

  await runLoopbackHelper({
    pythonPath,
    helperScriptPath,
    configPath: options.configPath,
    timeoutSeconds: options.timeoutSeconds,
    hardTimeoutGraceMs: dependencies.hardTimeoutGraceMs,
    killGraceMs: dependencies.killGraceMs,
    env: childEnv,
    spawnImpl,
    openImpl: dependencies.openImpl,
    platform,
    logger,
    noOpen: options.noOpen,
  });

  const importArgs = ['--data-dir', dataDir, '--python', pythonPath, '--quota-project', quotaProjectId];
  if (options.force) importArgs.push('--force');
  const importFn = dependencies.runImport || runImportOfficialCli;
  try {
    const result = await importFn(importArgs, {
      ...(dependencies.importDependencies || {}),
      env: childEnv,
      home,
      fsImpl,
      platform,
    });
    return { ...result, loopback: true };
  } catch (error) {
    // The official CLI credential is already saved at this point. Preserve both
    // that distinction and the actionable, static cause of the import failure.
    const cause = error instanceof OfficialCliAuthError
      ? error
      : new OfficialCliAuthError(IMPORT_ERROR_CODES.IMPORT_FAILED);
    const wrapped = new OfficialCliAuthError(IMPORT_ERROR_CODES.IMPORT_AFTER_LOGIN_FAILED);
    wrapped.causeCode = cause.code;
    wrapped.message = `${wrapped.message} 原始原因：${cause.message}`;
    throw wrapped;
  }
}

async function main() {
  const result = await runColabLogin(process.argv.slice(2));
  if (result.help) {
    console.log(USAGE);
    return;
  }
  console.log(`Login and import complete for ${result.account.email}.`);
  console.log('Refresh token stays in the official CLI. The panel will renew through the local broker.');
  console.log(`Data directory: ${result.dataDir}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(formatImportError(error));
    process.exitCode = 1;
  });
}
