#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAccountStore, writeJsonSafe } from './sidecars/colab/accounts.mjs';
import { resolvePanelDataDir } from './sidecars/colab/data-dir.mjs';
import {
  IMPORT_ERROR_CODES,
  OfficialCliAuthError,
  formatImportError,
  importOfficialCliAccessTokenAccount,
  resolveOfficialCliPython,
} from './sidecars/colab/official-colab-cli-auth.mjs';
import { createColabProxyFetcher, isValidQuotaProjectId } from './sidecars/colab/proxy.mjs';

const USAGE = 'Usage: node import-official-cli.mjs [--data-dir PATH] [--python PATH] [--quota-project ID] [--force]';

function parseArgs(argv) {
  const options = { dataDir: '', pythonPath: '', quotaProject: '', force: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--force') {
      options.force = true;
    } else if (arg === '--data-dir' || arg === '--python' || arg === '--quota-project') {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) throw new OfficialCliAuthError(IMPORT_ERROR_CODES.INVALID_ARGUMENTS);
      if (arg === '--data-dir') options.dataDir = value;
      else if (arg === '--python') options.pythonPath = value;
      else options.quotaProject = value;
      index += 1;
    } else if (arg === '--help' || arg === '-h') {
      return { ...options, help: true };
    } else {
      throw new OfficialCliAuthError(IMPORT_ERROR_CODES.INVALID_ARGUMENTS);
    }
  }
  return options;
}

export function resolveImportDataDir({ explicitDataDir = '', env = process.env, home = os.homedir() } = {}) {
  return resolvePanelDataDir({ explicitDataDir, env, home });
}

export function normalizeQuotaProjectId(value, { required = false } = {}) {
  const id = String(value || '').trim();
  if (!id) {
    if (required) throw new OfficialCliAuthError(IMPORT_ERROR_CODES.QUOTA_PROJECT_REQUIRED);
    return '';
  }
  if (!isValidQuotaProjectId(id)) throw new OfficialCliAuthError(IMPORT_ERROR_CODES.QUOTA_PROJECT_INVALID);
  return id;
}

export function saveQuotaProjectConfig(dataDir, quotaProjectId) {
  const id = normalizeQuotaProjectId(quotaProjectId, { required: true });
  const configPath = path.join(dataDir, 'config.json');
  let saved = {};
  try {
    saved = JSON.parse(fs.readFileSync(configPath, 'utf8')) || {};
  } catch {}
  fs.mkdirSync(dataDir, { recursive: true });
  if (process.platform !== 'win32') fs.chmodSync(dataDir, 0o700);
  writeJsonSafe(configPath, { ...saved, quota_project_id: id });
  return id;
}

export function createConfigLoader(dataDir, fsImpl = fs) {
  const configPath = path.join(dataDir, 'config.json');
  let cache = { mtimeMs: -1, value: null };
  const readConfig = (file) => {
    try {
      return JSON.parse(fsImpl.readFileSync(file, 'utf8'));
    } catch {
      return {};
    }
  };
  return () => {
    let mtimeMs = -1;
    try {
      mtimeMs = fsImpl.statSync(configPath).mtimeMs;
    } catch {}
    if (cache.value && mtimeMs >= 0 && cache.mtimeMs === mtimeMs) return { ...cache.value };
    const saved = readConfig(configPath) || {};
    const value = {
      quota_project_id: typeof saved.quota_project_id === 'string' ? saved.quota_project_id.trim() : '',
      proxy_enabled: Boolean(saved.proxy_enabled),
      proxy_url: typeof saved.proxy_url === 'string' ? saved.proxy_url.trim() : '',
      proxy_bypass: typeof saved.proxy_bypass === 'string' ? saved.proxy_bypass.trim() : '',
    };
    cache = { mtimeMs, value: { ...value } };
    return value;
  };
}

export async function runImportOfficialCli(argv = process.argv.slice(2), dependencies = {}) {
  const options = parseArgs(argv);
  if (options.help) return { ok: true, help: true, dataDir: '' };
  const fsImpl = dependencies.fsImpl || fs;
  const home = dependencies.home || os.homedir();
  const env = dependencies.env || process.env;
  const dataDir = resolveImportDataDir({ explicitDataDir: options.dataDir, env, home });
  const explicitQuotaProjectId = normalizeQuotaProjectId(options.quotaProject || env.COLAB_QUOTA_PROJECT || '');
  if (explicitQuotaProjectId) saveQuotaProjectConfig(dataDir, explicitQuotaProjectId);
  const getConfig = dependencies.getConfig || createConfigLoader(dataDir, fsImpl);
  const resolvedQuotaProjectId = normalizeQuotaProjectId(
    explicitQuotaProjectId || getConfig().quota_project_id || '',
    { required: true }
  );
  const accountStore = dependencies.accountStore || createAccountStore({
    accountsPath: path.join(dataDir, 'accounts.json'),
    tokenPath: path.join(dataDir, 'token.json'),
    syncLegacyMirror: false,
    lockTimeoutMs: dependencies.lockTimeoutMs,
    lockRetryMs: dependencies.lockRetryMs,
  });
  const proxyFetcherFactory = dependencies.createProxyFetcher || createColabProxyFetcher;
  const proxyFetch = dependencies.proxyFetch || proxyFetcherFactory({ getConfig, env });
  const account = await importOfficialCliAccessTokenAccount({
    accountStore,
    proxyFetch,
    fetchImpl: dependencies.fetchImpl,
    accessTokenReader: dependencies.accessTokenReader,
    readerOptions: {
      pythonPath: resolveOfficialCliPython({
        pythonPath: options.pythonPath,
        env,
        home,
        fsImpl,
        platform: dependencies.platform || process.platform,
      }),
      env,
      home,
      fsImpl,
      platform: dependencies.platform || process.platform,
      spawnImpl: dependencies.spawnImpl,
      scriptPath: dependencies.helperScriptPath,
      timeoutMs: dependencies.keyringTimeoutMs,
      killGraceMs: dependencies.keyringKillGraceMs,
    },
    force: options.force,
    quotaProjectId: resolvedQuotaProjectId,
    now: dependencies.now,
    requestTimeoutMs: dependencies.requestTimeoutMs,
    userinfoUrl: dependencies.userinfoUrl,
    colabUrl: dependencies.colabUrl,
  });
  return { ok: true, account, dataDir };
}

async function main() {
  const result = await runImportOfficialCli(process.argv.slice(2));
  if (result.help) {
    console.log(USAGE);
    return;
  }
  console.log(`Import complete. Reopen the Colab panel to use ${result.account.email}.`);
  console.log(`Access token expiry: ${new Date(result.account.expiry_date).toISOString()}`);
  console.log('Refresh token stays in the official CLI. The panel will renew through the local broker.');
  console.log(`Data directory: ${result.dataDir}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(formatImportError(error));
    process.exitCode = 1;
  });
}
