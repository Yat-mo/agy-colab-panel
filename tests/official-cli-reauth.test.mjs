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
  CLI_REAUTH_ERROR_CODES,
  CLI_REAUTH_STATE_FILES,
  OFFICIAL_CLI_REAUTH_FLOW,
  OfficialCliReauthError,
  applyCliReauthOutcomeToAuthState,
  createCliReauthPendingStarts,
  createOfficialCliReauthManager,
  sanitizeCliReauthEnv,
} from '../sidecars/colab/official-cli-reauth.mjs';
import {
  IMPORT_ERROR_CODES,
  OFFICIAL_COLAB_CLI_BROKER_SOURCE,
  OfficialCliAuthError,
  resolveOfficialCliPython,
} from '../sidecars/colab/official-colab-cli-auth.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HELPER = path.join(ROOT, 'sidecars/colab/official_cli_remote_reauth.py');
const UI_TOKEN = 'synthetic' + '-synthetic-ui-token';
const SYNTHETIC_SECRET = 'synthetic' + '-must-not-cross-status-files';
const EMAIL = 'synthetic@example.com';

function makeContext(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cli-reauth-test-'));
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
  accountStore.upsertAccount({
    id: EMAIL,
    email: EMAIL,
    access_token: 'synthetic' + '-expired-access',
    refresh_token: '',
    client_id: '',
    client_secret: '',
    auth_source: OFFICIAL_COLAB_CLI_BROKER_SOURCE,
    quota_project_id: 'test-project',
    expiry_date: 1,
  });
  const env = {
    ANTIGRAVITY_SIDECAR_UI_TOKEN: UI_TOKEN,
    COLAB_CLI_PYTHON: '/synthetic/python',
    HOME: home,
    PATH: '/usr/bin:/bin',
    SENSITIVE_ENV: SYNTHETIC_SECRET,
  };
  const launches = [];
  const autoAcknowledge = overrides.managerOptions?.autoAcknowledge ?? true;
  const spawnImpl = (command, args, options) => {
    const child = new EventEmitter();
    child.exitCode = null;
    child.signalCode = null;
    child.kill = () => true;
    launches.push({ command, args, options, child });
    if (autoAcknowledge) {
      setImmediate(() => {
        const sessionDir = args[4];
        if (fs.existsSync(sessionDir) && !fs.existsSync(path.join(sessionDir, 'helper.pid'))) {
          writeState(sessionDir, 'helper.pid', {
            pid: 4242,
            started_at: 'Sat Dec 19 11:00:00 2026',
            executable: '/usr/bin/python3',
          });
        }
        child.exitCode = 0;
        child.emit('close', 0);
      });
    }
    return child;
  };
  const manager = createOfficialCliReauthManager({
    accountStore,
    env,
    home,
    tempRoot,
    platform: 'darwin',
    spawnImpl,
    helperScriptPath: HELPER,
    pollIntervalMs: 5,
    cancelGraceMs: 10,
    timeoutMs: 1000,
    refreshAccount: overrides.refreshAccount || (async () => ({ id: EMAIL })),
    ...overrides.managerOptions,
  });
  return { dir, tempRoot, home, accountStore, env, launches, manager };
}

function cleanup(context) {
  fs.rmSync(context.dir, { recursive: true, force: true });
}

function sessionDir(context, sessionId) {
  return path.join(context.tempRoot, sessionId);
}

function writeState(dir, name, value, mode = 0o600) {
  fs.writeFileSync(path.join(dir, name), JSON.stringify(value), { mode });
  fs.chmodSync(path.join(dir, name), mode);
}

function writeIdentity(dir, overrides = {}) {
  writeState(dir, CLI_REAUTH_STATE_FILES.helperPid, {
    pid: 4242,
    started_at: 'Sat Dec 19 11:00:00 2026',
    executable: '/usr/bin/python3',
    ...overrides,
  });
}

async function waitFor(predicate, timeoutMs = 500) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail('condition did not become true before timeout');
}

test('CLI action fails closed before creating state or launching on non-macOS or without UI token', async (t) => {
  for (const [name, options, expected] of [
    ['non-macOS', { platform: 'linux' }, CLI_REAUTH_ERROR_CODES.UNSUPPORTED_PLATFORM],
    ['missing-token', { env: { COLAB_CLI_PYTHON: '/synthetic/python' } }, CLI_REAUTH_ERROR_CODES.UI_TOKEN_REQUIRED],
    ['blank-token', { env: { ANTIGRAVITY_SIDECAR_UI_TOKEN: '   ' } }, CLI_REAUTH_ERROR_CODES.UI_TOKEN_REQUIRED],
    ['missing-quota', { managerOptions: { quotaProjectId: '   ' } }, CLI_REAUTH_ERROR_CODES.QUOTA_PROJECT_REQUIRED],
    ['invalid-quota', { managerOptions: { quotaProjectId: 'INVALID_ID' } }, CLI_REAUTH_ERROR_CODES.QUOTA_PROJECT_INVALID],
  ]) {
    await t.test(name, () => {
      const context = makeContext();
      try {
        const manager = createOfficialCliReauthManager({
          accountStore: context.accountStore,
          env: options.env || context.env,
          home: context.home,
          tempRoot: context.tempRoot,
          platform: options.platform || 'darwin',
          spawnImpl: () => {
            throw new Error('must not spawn');
          },
          helperScriptPath: HELPER,
          ...options.managerOptions,
        });
        assert.throws(() => manager.start({ accountId: EMAIL }), (error) => error.code === expected);
        assert.deepEqual(fs.readdirSync(context.tempRoot), []);
        assert.equal(context.launches.length, 0);
      } finally {
        cleanup(context);
      }
    });
  }
});

test('non-CLI and unknown accounts never enter Terminal flow; existing panel OAuth route remains', () => {
  const context = makeContext();
  try {
    context.accountStore.upsertAccount({
      id: 'panel@example.com',
      email: 'panel@example.com',
      access_token: 'synthetic',
      refresh_token: 'synthetic' + '-panel-refresh',
      auth_source: 'panel-oauth',
      expiry_date: Date.now() + 60_000,
    });
    assert.throws(
      () => context.manager.start({ accountId: 'panel@example.com' }),
      (error) => error.code === CLI_REAUTH_ERROR_CODES.ACCOUNT_NOT_OFFICIAL_CLI
    );
    assert.throws(
      () => context.manager.start({ accountId: 'missing@example.com' }),
      (error) => error.code === CLI_REAUTH_ERROR_CODES.ACCOUNT_NOT_FOUND
    );
    assert.deepEqual(fs.readdirSync(context.tempRoot), []);
    assert.equal(context.launches.length, 0);
    const main = fs.readFileSync(path.join(ROOT, 'sidecars/colab/main.mjs'), 'utf8');
    assert.match(main, /if \(target && isOfficialCliBrokerAccount\(target\)\)/);
    assert.match(main, /const \{ authUrl \} = await startOAuthFlow\(data \|\| \{\}\)/);
    assert.match(main, /app\.api\('\/api\/auth\/login'/);
    assert.match(main, /app\.api\('\/api\/auth\/cancel'/);
    assert.equal(/app\.api\([^\n]*(?:credential|import|code|token)/i.test(main), false);
  } finally {
    cleanup(context);
  }
});

test('broker drawer bypasses client-secret validation and account mutations are guarded during CLI reauth', () => {
  const html = fs.readFileSync(path.join(ROOT, 'sidecars/colab/index.html'), 'utf8');
  const main = fs.readFileSync(path.join(ROOT, 'sidecars/colab/main.mjs'), 'utf8');
  assert.match(html, /if \(targetAcc\?\.official_cli_broker\) \{\s*state\.addAccountMode = 'cli';/);
  assert.match(html, /if \(mode === 'custom' && !rawJson && !target\?\.has_custom_oauth\)/);
  assert.match(main, /async 'accounts\.label'[\s\S]*?cliReauth\.isAccountActive\(target\.id\)/);
  assert.match(main, /String\(data\?\.oauth_mode \|\| ''\)\.trim\(\)\.toLowerCase\(\) === 'cli'/);
});

test('OAuth generations, refresh startup locks, and UI failure rollback are present', () => {
  const main = fs.readFileSync(path.join(ROOT, 'sidecars/colab/main.mjs'), 'utf8');
  const html = fs.readFileSync(path.join(ROOT, 'sidecars/colab/index.html'), 'utf8');
  const overview = fs.readFileSync(path.join(ROOT, 'sidecars/colab/native-overview.mjs'), 'utf8');
  assert.match(main, /let oauthFlowGeneration = 0/);
  assert.match(main, /cliReauthPendingStarts\.begin\(targetKey\)[\s\S]*?runtime\.refreshInFlight[\s\S]*?pendingStart\.cancelled/);
  assert.match(main, /cliReauthPendingStarts\.cancelAll\(\)/);
  assert.match(main, /if \(isStaleFlow\(\)\) return staleFlowResult\(\);[\s\S]*?const savedAcc = upsertAccount/);
  assert.match(main, /oauthFlowGeneration \+= 1;\n    const pendingCancelCount = cliReauthPendingStarts\.cancelAll\(\);/);
  assert.match(overview, /state\.activeAccount = previousActive/);
  assert.match(overview, /if \(res\?\.ok === false\) throw new Error\(res\.error \|\| '取消失败'\)/);
  assert.match(html, /if \(res\?\.ok === false\) throw new Error\(res\.error \|\| '取消失败'\)/);
  assert.match(html, /res\.status === 'success' \? '重新授权已完成'/);
  assert.match(overview, /res\.status === 'success' \? '重新授权已完成'/);
  assert.match(html, /if \(res\.status === 'cancelled'\)/);
  assert.match(overview, /if \(res\.status === 'cancelled'\)/);
});

test('cancelled outcome clears stale pending only when no panel OAuth server exists', () => {
  const state = { status: 'pending', error: '', authUrl: '' };
  let resets = 0;
  applyCliReauthOutcomeToAuthState(state, { status: 'cancelled', accountId: EMAIL }, {
    panelFlowActive: false,
    belongsToActiveAccount: true,
    reset: () => { resets += 1; },
  });
  assert.equal(state.status, 'idle');
  assert.equal(resets, 1);

  const panelState = { status: 'pending', error: '', authUrl: '' };
  applyCliReauthOutcomeToAuthState(panelState, { status: 'cancelled', accountId: EMAIL }, {
    panelFlowActive: true,
    belongsToActiveAccount: true,
    reset: () => { resets += 1; },
  });
  assert.equal(panelState.status, 'pending');
  assert.equal(resets, 1);
});

test('each click creates a random private .cli-reauth directory, allow-listed running file, and no-shell Terminal launch', async () => {
  const first = makeContext();
  const second = makeContext();
  try {
    const started = first.manager.start({ accountId: EMAIL });
    assert.equal(started.ok, true);
    assert.equal(started.flow, OFFICIAL_CLI_REAUTH_FLOW);
    assert.match(started.sessionId, /^\.cli-reauth-/);
    const dir = sessionDir(first, started.sessionId);
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(dir, 'running')).mode & 0o777, 0o600);
    const runningText = fs.readFileSync(path.join(dir, 'running'), 'utf8');
    assert.deepEqual(Object.keys(JSON.parse(runningText)).sort(), ['account_id', 'created_at', 'status']);
    assert.equal(JSON.parse(runningText).account_id, EMAIL);
    assert.equal(runningText.includes(SYNTHETIC_SECRET), false);
    assert.equal(runningText.includes(UI_TOKEN), false);
    assert.equal(first.launches.length, 1);
    const launch = first.launches[0];
    assert.equal(launch.command, '/usr/bin/osascript');
    assert.equal(launch.args[0], '-e');
    assert.match(launch.args[1], /tell application "Terminal"/);
    assert.match(launch.args[1], /_run_remote_flow|do script commandText/);
    assert.equal(launch.args.includes(HELPER), true);
    assert.equal(launch.args.includes(dir), true);
    assert.equal(launch.args.length, 6);
    assert.equal(launch.args[5], 'test-project');
    assert.match(launch.args[1], /count of argv\) is not 4/);
    assert.match(launch.args[1], /--quota-project/);
    assert.equal(launch.options.shell, false);
    assert.equal(launch.options.env.ANTIGRAVITY_SIDECAR_UI_TOKEN, undefined);
    assert.equal(launch.options.env.SENSITIVE_ENV, undefined);
    assert.equal(launch.options.env.COLAB_CLI_PYTHON, undefined);
    assert.equal(launch.options.env.HOME, first.home);
    assert.throws(() => first.manager.start({ accountId: EMAIL }), (error) => error.code === CLI_REAUTH_ERROR_CODES.ALREADY_RUNNING);

    const other = second.manager.start({ accountId: EMAIL });
    assert.notEqual(other.sessionId, started.sessionId);
    await Promise.all([first.manager.cancel(), second.manager.cancel()]);
  } finally {
    cleanup(first);
    cleanup(second);
  }
});

test('success file triggers forceRefresh broker validation and success cleans only its own directory', async () => {
  const context = makeContext();
  const refreshCalls = [];
  const otherDir = path.join(context.tempRoot, '.cli-reauth-other');
  fs.mkdirSync(otherDir, { mode: 0o700 });
  fs.writeFileSync(path.join(otherDir, 'running'), '{}');
  const manager = createOfficialCliReauthManager({
    accountStore: context.accountStore,
    env: context.env,
    home: context.home,
    tempRoot: context.tempRoot,
    platform: 'darwin',
    spawnImpl: (...args) => {
      context.launches.push({ args });
      return new EventEmitter();
    },
    helperScriptPath: HELPER,
    pollIntervalMs: 5,
    refreshAccount: async (options) => {
      refreshCalls.push(options);
      return { id: EMAIL };
    },
  });
  try {
    const started = manager.start({ accountId: EMAIL });
    const dir = sessionDir(context, started.sessionId);
    writeState(dir, CLI_REAUTH_STATE_FILES.success, {
      status: 'success',
      completed_at: new Date().toISOString(),
      token: SYNTHETIC_SECRET,
    });
    // Extra fields are rejected before refresh: status files are not a credential channel.
    await waitFor(() => manager.status().status === 'error');
    assert.equal(manager.status().code, CLI_REAUTH_ERROR_CODES.INVALID_STATE);
    assert.equal(refreshCalls.length, 0);
    assert.equal(fs.existsSync(dir), false);
    assert.equal(fs.existsSync(otherDir), true);

    const second = manager.start({ accountId: EMAIL });
    const secondDir = sessionDir(context, second.sessionId);
    writeState(secondDir, CLI_REAUTH_STATE_FILES.success, {
      status: 'success',
      completed_at: new Date().toISOString(),
    });
    await waitFor(() => manager.status().status === 'success');
    assert.equal(refreshCalls.length, 1);
    assert.equal(refreshCalls[0].accountId, EMAIL);
    assert.equal(refreshCalls[0].forceRefresh, true);
    assert.equal(refreshCalls[0].quotaProjectId, 'test-project');
    assert.equal(refreshCalls[0].accountStore, context.accountStore);
    assert.equal(fs.existsSync(secondDir), false);
    assert.equal(fs.existsSync(otherDir), true);
    assert.equal(JSON.stringify(manager.status()).includes(SYNTHETIC_SECRET), false);
  } finally {
    cleanup(context);
  }
});

test('helper success is required before refresh; refresh failure is reported as partial success and cleaned', async () => {
  const context = makeContext({
    refreshAccount: async () => {
      throw new OfficialCliAuthError(IMPORT_ERROR_CODES.ACCOUNT_IDENTITY_MISMATCH);
    },
  });
  try {
    const started = context.manager.start({ accountId: EMAIL });
    const dir = sessionDir(context, started.sessionId);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(context.manager.status().status, 'running');
    writeState(dir, CLI_REAUTH_STATE_FILES.success, {
      status: 'success',
      completed_at: new Date().toISOString(),
    });
    await waitFor(() => context.manager.status().status === 'error');
    const outcome = context.manager.status();
    assert.equal(outcome.code, CLI_REAUTH_ERROR_CODES.PANEL_REFRESH_FAILED);
    assert.equal(outcome.causeCode, IMPORT_ERROR_CODES.ACCOUNT_IDENTITY_MISMATCH);
    assert.equal(fs.existsSync(dir), false);
  } finally {
    cleanup(context);
  }
});

test('helper error, malformed state, cancellation, and timeout all clean their own directories without secrets', async (t) => {
  await t.test('helper error', async () => {
    const context = makeContext();
    try {
      const started = context.manager.start({ accountId: EMAIL });
      const dir = sessionDir(context, started.sessionId);
      writeState(dir, CLI_REAUTH_STATE_FILES.error, {
        status: 'error',
        error_code: 'REAUTH_KEYRING_WRITE_FAILED',
        completed_at: new Date().toISOString(),
      });
      await waitFor(() => context.manager.status().status === 'error');
      assert.equal(context.manager.status().code, 'REAUTH_KEYRING_WRITE_FAILED');
      assert.equal(fs.existsSync(dir), false);
    } finally {
      cleanup(context);
    }
  });

  await t.test('insecure or credential-bearing state', async () => {
    for (const [name, value, mode] of [
      ['insecure', { status: 'success', completed_at: new Date().toISOString() }, 0o644],
      ['credential', { status: 'success', completed_at: new Date().toISOString(), access_token: SYNTHETIC_SECRET }, 0o600],
    ]) {
      const context = makeContext();
      try {
        const started = context.manager.start({ accountId: EMAIL });
        const dir = sessionDir(context, started.sessionId);
        writeState(dir, CLI_REAUTH_STATE_FILES.success, value, mode);
        await waitFor(() => context.manager.status().status === 'error');
        assert.equal(context.manager.status().code, CLI_REAUTH_ERROR_CODES.INVALID_STATE, name);
        assert.equal(fs.existsSync(dir), false, name);
        assert.equal(JSON.stringify(context.manager.status()).includes(SYNTHETIC_SECRET), false, name);
      } finally {
        cleanup(context);
      }
    }
  });

  await t.test('cancel', async () => {
    const context = makeContext();
    try {
      const started = context.manager.start({ accountId: EMAIL });
      const dir = sessionDir(context, started.sessionId);
      const result = await context.manager.cancel();
      assert.equal(result.status, 'cancelled');
      assert.equal(fs.existsSync(dir), false);
      assert.equal(fs.readdirSync(context.tempRoot).some((name) => name.startsWith('.cli-reauth-')), false);
    } finally {
      cleanup(context);
    }
  });

  await t.test('timeout', async () => {
    const context = makeContext({ managerOptions: { timeoutMs: 20, cancelGraceMs: 5 } });
    try {
      const started = context.manager.start({ accountId: EMAIL });
      const dir = sessionDir(context, started.sessionId);
      await waitFor(() => context.manager.status().status === 'error');
      assert.equal(context.manager.status().code, CLI_REAUTH_ERROR_CODES.TIMEOUT);
      assert.equal(fs.existsSync(dir), false);
    } finally {
      cleanup(context);
    }
  });
});

test('cancel verifies and terminates the exact helper PID before cleanup', async () => {
  let running = true;
  const signals = [];
  const context = makeContext({
    managerOptions: {
      cancelGraceMs: 20,
      execFileImpl: (command, args, options, callback) => {
        assert.equal(command, '/bin/ps');
        assert.equal(args[1], '4242');
        const field = args[args.length - 1];
        const output = !running ? '' : field === 'lstart='
          ? 'Sat Dec 19 11:00:00 2026'
          : field === 'comm=' ? '/usr/bin/python3' : '';
        setImmediate(() => callback(null, output, ''));
      },
      killImpl: (pid, signal) => {
        signals.push({ pid, signal });
        if (signal === 'SIGTERM') running = false;
      },
    },
  });
  try {
    const started = context.manager.start({ accountId: EMAIL });
    const dir = sessionDir(context, started.sessionId);
    writeIdentity(dir);
    const result = await context.manager.cancel();
    assert.equal(result.ok, true);
    assert.equal(result.status, 'cancelled');
    assert.deepEqual(signals, [{ pid: 4242, signal: 'SIGTERM' }]);
    assert.equal(fs.existsSync(dir), false);
  } finally {
    cleanup(context);
  }
});

test('cancel never signals a PID whose command does not match this helper', async () => {
  let killCalled = false;
  const context = makeContext({
    managerOptions: {
      execFileImpl: (command, args, options, callback) => {
        const field = args[args.length - 1];
        setImmediate(() => callback(null, field === 'lstart=' ? 'Sat Dec 19 11:00:00 2026' : '/usr/bin/unrelated-process', ''));
      },
      killImpl: () => { killCalled = true; },
    },
  });
  try {
    const started = context.manager.start({ accountId: EMAIL });
    const dir = sessionDir(context, started.sessionId);
    writeIdentity(dir);
    const result = await context.manager.cancel();
    assert.equal(result.ok, true);
    assert.equal(killCalled, false);
    assert.equal(fs.existsSync(dir), false);
  } finally {
    cleanup(context);
  }
});

test('cancel never signals a reused PID with a different start time', async () => {
  let killCalled = false;
  const context = makeContext({
    managerOptions: {
      execFileImpl: (command, args, options, callback) => {
        const field = args[args.length - 1];
        setImmediate(() => callback(null, field === 'lstart=' ? 'Sun Dec 20 11:00:00 2026' : '/usr/bin/python3', ''));
      },
      killImpl: () => { killCalled = true; },
    },
  });
  try {
    const started = context.manager.start({ accountId: EMAIL });
    const dir = sessionDir(context, started.sessionId);
    writeIdentity(dir);
    const result = await context.manager.cancel();
    assert.equal(result.ok, true);
    assert.equal(killCalled, false);
    assert.equal(fs.existsSync(dir), false);
  } finally {
    cleanup(context);
  }
});

test('cancel fails closed and preserves state when the helper cannot be confirmed dead', async () => {
  let running = true;
  const signals = [];
  const context = makeContext({
    managerOptions: {
      cancelGraceMs: 5,
      execFileImpl: (command, args, options, callback) => {
        const field = args[args.length - 1];
        const output = !running ? '' : field === 'lstart='
          ? 'Sat Dec 19 11:00:00 2026'
          : field === 'comm=' ? '/usr/bin/python3' : '';
        setImmediate(() => callback(null, output, ''));
      },
      killImpl: (pid, signal) => { signals.push({ pid, signal }); },
    },
  });
  try {
    const started = context.manager.start({ accountId: EMAIL });
    const dir = sessionDir(context, started.sessionId);
    writeIdentity(dir);
    const failed = await context.manager.cancel();
    assert.equal(failed.ok, false);
    assert.equal(failed.code, CLI_REAUTH_ERROR_CODES.CANCEL_FAILED);
    assert.equal(fs.existsSync(dir), true);
    assert.deepEqual(signals.map((entry) => entry.signal), ['SIGTERM', 'SIGKILL']);
    assert.match(context.manager.status().error, /无法确认/);

    running = false;
    const confirmed = await context.manager.cancel();
    assert.equal(confirmed.ok, true);
    assert.equal(fs.existsSync(dir), false);
  } finally {
    running = false;
    await context.manager.shutdown().catch(() => {});
    cleanup(context);
  }
});

test('success already written before cancel is processed instead of discarded', async () => {
  let refreshCalls = 0;
  const context = makeContext({
    refreshAccount: async () => {
      refreshCalls += 1;
      return { id: EMAIL };
    },
  });
  try {
    const started = context.manager.start({ accountId: EMAIL });
    const dir = sessionDir(context, started.sessionId);
    writeState(dir, CLI_REAUTH_STATE_FILES.success, {
      status: 'success',
      completed_at: new Date().toISOString(),
    });
    const result = await context.manager.cancel();
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.status, 'success', JSON.stringify(result));
    assert.equal(refreshCalls, 1);
    assert.equal(fs.existsSync(dir), false);
  } finally {
    await context.manager.shutdown().catch(() => {});
    cleanup(context);
  }
});

test('cancel waits for launch acknowledgment and process identity before cleanup', async () => {
  const context = makeContext({
    managerOptions: {
      autoAcknowledge: false,
      cancelGraceMs: 5,
      execFileImpl: (command, args, options, callback) => {
        setImmediate(() => callback(null, '', ''));
      },
    },
  });
  let dir = '';
  const killSignals = [];
  try {
    const started = context.manager.start({ accountId: EMAIL });
    dir = sessionDir(context, started.sessionId);
    const child = context.launches[0].child;
    child.kill = (signal) => {
      killSignals.push(signal);
      child.signalCode = signal;
      child.emit('close', null, signal);
      return true;
    };
    let settled = false;
    const cancellation = context.manager.cancel().then((result) => {
      settled = true;
      return result;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(settled, false);
    assert.equal(fs.existsSync(dir), true);
    assert.deepEqual(killSignals, []);

    writeIdentity(dir);
    context.launches[0].child.exitCode = 0;
    context.launches[0].child.emit('close', 0);
    const result = await cancellation;
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.status, 'cancelled');
    assert.equal(result.code, CLI_REAUTH_ERROR_CODES.CANCELLED);
    assert.deepEqual(killSignals, []);
    assert.equal(fs.existsSync(dir), false);
  } finally {
    const child = context.launches[0]?.child;
    if (dir && child && child.exitCode == null) {
      writeIdentity(dir);
      child.exitCode = 0;
      child.emit('close', 0);
    }
    await context.manager.shutdown().catch(() => {});
    cleanup(context);
  }
});

test('pending-start cancellation wins after a deferred refresh and before Terminal launch', async () => {
  const registry = createCliReauthPendingStarts();
  const pending = registry.begin(EMAIL);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let launched = false;
  const work = (async () => {
    await gate;
    if (pending.cancelled) return 'cancelled';
    launched = true;
    return 'started';
  })();
  assert.equal(registry.has(EMAIL), true);
  assert.equal(registry.cancelAll(), 1);
  release();
  assert.equal(await work, 'cancelled');
  assert.equal(launched, false);
  registry.delete(EMAIL);
  assert.equal(registry.size, 0);
});

test('launch acknowledgment timeout fails closed and settles cancellation waiters', async () => {
  const context = makeContext({
    managerOptions: { autoAcknowledge: false, launchTimeoutMs: 20 },
  });
  try {
    const started = context.manager.start({ accountId: EMAIL });
    const dir = sessionDir(context, started.sessionId);
    await waitFor(() => context.manager.status().status === 'error');
    assert.equal(context.manager.status().code, CLI_REAUTH_ERROR_CODES.TERMINAL_LAUNCH_FAILED);
    assert.equal(fs.existsSync(dir), false);
    const result = await context.manager.cancel();
    assert.equal(result.ok, false);
    assert.equal(result.code, CLI_REAUTH_ERROR_CODES.TERMINAL_LAUNCH_FAILED);
  } finally {
    await context.manager.shutdown().catch(() => {});
    cleanup(context);
  }
});

test('launcher errors and spawn failures clean up and never expose raw errors', async (t) => {
  await t.test('spawn throw', () => {
    const context = makeContext({
      managerOptions: {
        spawnImpl: () => {
          throw new Error(SYNTHETIC_SECRET);
        },
      },
    });
    try {
      assert.throws(
        () => context.manager.start({ accountId: EMAIL }),
        (error) => error.code === CLI_REAUTH_ERROR_CODES.TERMINAL_LAUNCH_FAILED && !error.message.includes(SYNTHETIC_SECRET)
      );
      assert.deepEqual(fs.readdirSync(context.tempRoot), []);
    } finally {
      cleanup(context);
    }
  });

  await t.test('launcher error event', async () => {
    const context = makeContext();
    try {
      const started = context.manager.start({ accountId: EMAIL });
      const dir = sessionDir(context, started.sessionId);
      context.launches[0].child.emit('error', new Error(SYNTHETIC_SECRET));
      await waitFor(() => context.manager.status().status === 'error');
      assert.equal(context.manager.status().code, CLI_REAUTH_ERROR_CODES.TERMINAL_LAUNCH_FAILED);
      assert.equal(JSON.stringify(context.manager.status()).includes(SYNTHETIC_SECRET), false);
      assert.equal(fs.existsSync(dir), false);
    } finally {
      cleanup(context);
    }
  });
});

test('launcher environment allow-list never forwards UI token or arbitrary secrets', () => {
  const env = sanitizeCliReauthEnv({
    HOME: '/synthetic/home',
    PATH: '/usr/bin',
    HTTPS_PROXY: 'http://127.0.0.1:7890',
    ANTIGRAVITY_SIDECAR_UI_TOKEN: UI_TOKEN,
    COLAB_CLI_PYTHON: '/secret/python',
    AWS_SECRET_ACCESS_KEY: SYNTHETIC_SECRET,
  });
  assert.deepEqual(env, {
    HOME: '/synthetic/home',
    PATH: '/usr/bin',
    HTTPS_PROXY: 'http://127.0.0.1:7890',
  });
});

function makeFakeHelperEnvironment({ mode = 'success', secret = SYNTHETIC_SECRET } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-remote-reauth-python-test-'));
  const home = path.join(dir, 'home');
  const tempRoot = path.join(dir, 'tmp');
  const packageDir = path.join(dir, 'colab_cli');
  const googleDir = path.join(dir, 'google', 'auth', 'transport');
  fs.mkdirSync(home);
  fs.mkdirSync(tempRoot);
  fs.mkdirSync(packageDir);
  fs.mkdirSync(googleDir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'google', '__init__.py'), '');
  fs.writeFileSync(path.join(dir, 'google', 'auth', '__init__.py'), '');
  fs.writeFileSync(path.join(googleDir, '__init__.py'), '');
  fs.writeFileSync(path.join(packageDir, '__init__.py'), '');
  fs.writeFileSync(path.join(packageDir, 'auth.py'), `
import json
import os
from pathlib import Path

class Credentials:
    def __init__(self):
        mode = os.environ.get('FAKE_REAUTH_MODE', 'success')
        self.token = ${JSON.stringify(secret + '-access')}
        self.refresh_token = None if mode == 'missing-refresh' else ${JSON.stringify(secret + '-refresh')}
        self.scopes = [
            'openid',
            'https://www.googleapis.com/auth/userinfo.email',
        ]
        if mode != 'missing-scope':
            self.scopes.append('https://www.googleapis.com/auth/colaboratory')
        self.granted_scopes = None

    def to_json(self):
        return json.dumps({'token': self.token, 'refresh_token': self.refresh_token})

def _run_remote_flow(config):
    if os.environ.get('FAKE_REAUTH_MODE') == 'cancel':
        raise KeyboardInterrupt()
    if os.environ.get('FAKE_REAUTH_MODE') == 'flow-error':
        raise RuntimeError(${JSON.stringify(secret)})
    print('synthetic remote prompt; no code is printed')
    return Credentials()

def _save_token_to_keyring(token_json):
    if os.environ.get('FAKE_REAUTH_MODE') == 'keyring-error':
        raise RuntimeError(${JSON.stringify(secret)})
    Path(os.environ['FAKE_KEYRING_PATH']).write_text(token_json)

def _get_token_from_keyring():
    mode = os.environ.get('FAKE_REAUTH_MODE', 'success')
    if mode == 'null-keyring':
        return None
    path = Path(os.environ['FAKE_KEYRING_PATH'])
    if not path.exists():
        return None
    value = path.read_text()
    if mode == 'stale-keyring':
        payload = json.loads(value)
        payload['token'] = 'stale-token'
        return json.dumps(payload)
    return value
`);
  fs.writeFileSync(path.join(googleDir, 'requests.py'), `
import json
import os
from pathlib import Path

class Response:
    def __init__(self, url, ok=True):
        self.url = url
        self.ok = ok
        self.status_code = 200 if ok else 403

    def json(self):
        if 'userinfo' in self.url:
            email = 'other@example.com' if os.environ.get('FAKE_REAUTH_MODE') == 'identity-mismatch' else ${JSON.stringify(EMAIL)}
            return {'email': email, 'email_verified': True}
        return {'ok': True}

class AuthorizedSession:
    def __init__(self, credentials):
        self.credentials = credentials

    def get(self, url, timeout=20, headers=None):
        with Path(os.environ['FAKE_REQUEST_LOG']).open('a') as handle:
            handle.write(json.dumps({'url': url, 'headers': headers or {}}) + '\\n')
        expected = {
            'https://www.googleapis.com/oauth2/v3/userinfo',
            'https://colaboratory.googleapis.com/v1beta/subscription',
        }
        if url not in expected:
            raise RuntimeError('unexpected validation endpoint')
        mode = os.environ.get('FAKE_REAUTH_MODE', 'success')
        if mode == 'userinfo-error' and 'userinfo' in url:
            return Response(url, False)
        if mode == 'colab-error' and 'colaboratory' in url:
            return Response(url, False)
        return Response(url, True)
`);
  fs.writeFileSync(path.join(packageDir, 'oauth_config.json'), JSON.stringify({
    installed: {
      client_id: 'synthetic' + '-client-id',
      client_secret: secret,
      auth_uri: 'https://accounts.google.com/o/oauth2/v2/auth',
      token_uri: 'https://oauth2.googleapis.com/token',
    },
  }));
  const sessionDir = fs.mkdtempSync(path.join(tempRoot, '.cli-reauth-'));
  fs.chmodSync(sessionDir, 0o700);
  writeState(sessionDir, 'running', { status: 'running', created_at: new Date().toISOString(), account_id: EMAIL });
  const keyringPath = path.join(dir, 'fake-keyring.json');
  const requestLogPath = path.join(dir, 'requests.jsonl');
  const env = {
    ...process.env,
    HOME: home,
    TMPDIR: tempRoot,
    PYTHONPATH: dir + (process.env.PYTHONPATH ? path.delimiter + process.env.PYTHONPATH : ''),
    FAKE_KEYRING_PATH: keyringPath,
    FAKE_REQUEST_LOG: requestLogPath,
    FAKE_REAUTH_MODE: mode,
    COLAB_LOOPBACK_USERINFO_URL: 'https://attacker.invalid/userinfo',
    COLAB_LOOPBACK_COLAB_URL: 'https://attacker.invalid/colab',
  };
  return { dir, home, tempRoot, sessionDir, keyringPath, requestLogPath, env };
}

function runPythonHelper(fake) {
  return spawnSync(resolveOfficialCliPython(), [HELPER, '--state-dir', fake.sessionDir, '--quota-project', 'test-project'], {
    encoding: 'utf8',
    timeout: 15_000,
    env: fake.env,
  });
}

test('Python helper runs official remote flow then keyring save and writes only non-credential success state', { skip: process.platform === 'win32' }, () => {
  const fake = makeFakeHelperEnvironment();
  try {
    const result = runPythonHelper(fake);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.existsSync(fake.keyringPath), true);
    const requests = fs.readFileSync(fake.requestLogPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.deepEqual(requests.map((entry) => entry.url), [
      'https://www.googleapis.com/oauth2/v3/userinfo',
      'https://colaboratory.googleapis.com/v1beta/subscription',
    ]);
    assert.equal(requests[1].headers['x-goog-user-project'], 'test-project');
    assert.equal(JSON.stringify(requests).includes('attacker.invalid'), false);
    const success = JSON.parse(fs.readFileSync(path.join(fake.sessionDir, 'success'), 'utf8'));
    assert.deepEqual(Object.keys(success).sort(), ['completed_at', 'status']);
    assert.equal(success.status, 'success');
    assert.equal(fs.statSync(path.join(fake.sessionDir, 'success')).mode & 0o777, 0o600);
    const stateText = fs.readdirSync(fake.sessionDir)
      .map((name) => fs.readFileSync(path.join(fake.sessionDir, name), 'utf8'))
      .join('\n');
    assert.equal(stateText.includes(SYNTHETIC_SECRET), false);
    assert.equal(result.stdout.includes(SYNTHETIC_SECRET), false);
    assert.equal(result.stderr.includes(SYNTHETIC_SECRET), false);
    assert.equal(result.stdout.includes('authorization_code'), false);
  } finally {
    fs.rmSync(fake.dir, { recursive: true, force: true });
  }
});

test('Python helper failures are static and do not write success or leak credential material', { skip: process.platform === 'win32' }, async (t) => {
  for (const [mode, code, keyringExpected] of [
    ['cancel', 'REAUTH_CANCELLED', false],
    ['flow-error', 'REAUTH_FAILED', false],
    ['missing-refresh', 'REAUTH_NO_REFRESH_TOKEN', false],
    ['missing-scope', 'REAUTH_MISSING_REQUIRED_SCOPE', false],
    ['userinfo-error', 'REAUTH_USERINFO_FAILED', false],
    ['colab-error', 'REAUTH_COLAB_PERMISSION_DENIED', false],
    ['identity-mismatch', 'REAUTH_ACCOUNT_IDENTITY_MISMATCH', false],
    ['keyring-error', 'REAUTH_KEYRING_WRITE_FAILED', false],
    ['null-keyring', 'REAUTH_KEYRING_WRITE_FAILED', true],
    ['stale-keyring', 'REAUTH_KEYRING_WRITE_FAILED', true],
  ]) {
    await t.test(mode, () => {
      const fake = makeFakeHelperEnvironment({ mode });
      try {
        const result = runPythonHelper(fake);
        assert.notEqual(result.status, 0);
        const error = JSON.parse(fs.readFileSync(path.join(fake.sessionDir, 'error'), 'utf8'));
        assert.deepEqual(Object.keys(error).filter((key) => key !== 'detail').sort(), ['completed_at', 'error_code', 'status']);
        if ('detail' in error) {
          assert.match(error.detail, /^HTTP [1-5][0-9]{2}( [A-Z][A-Z0-9_]{0,63})?$/);
        }
        assert.equal(error.error_code, code);
        assert.equal(fs.existsSync(path.join(fake.sessionDir, 'success')), false);
        assert.equal(fs.existsSync(fake.keyringPath), keyringExpected);
        const output = `${result.stdout}\n${result.stderr}\n${JSON.stringify(error)}`;
        assert.equal(output.includes(SYNTHETIC_SECRET), false);
      } finally {
        fs.rmSync(fake.dir, { recursive: true, force: true });
      }
    });
  }
});

test('Python helper refuses symlink, non-private, or foreign state directories and cancelled sessions', { skip: process.platform === 'win32' }, async (t) => {
  await t.test('symlink', () => {
    const fake = makeFakeHelperEnvironment();
    try {
      const link = path.join(fake.tempRoot, '.cli-reauth-link');
      fs.symlinkSync(fake.sessionDir, link);
      const result = spawnSync(resolveOfficialCliPython(), [HELPER, '--state-dir', link, '--quota-project', 'test-project'], { encoding: 'utf8', env: fake.env });
      assert.notEqual(result.status, 0);
      assert.equal(fs.existsSync(fake.keyringPath), false);
      assert.equal(fs.existsSync(path.join(fake.sessionDir, 'success')), false);
    } finally {
      fs.rmSync(fake.dir, { recursive: true, force: true });
    }
  });

  await t.test('cancelled before keyring save', () => {
    const fake = makeFakeHelperEnvironment({ mode: 'cancel-before-save' });
    try {
      fake.env.FAKE_REAUTH_MODE = 'success';
      // The fake remote flow is replaced with one that creates the cancellation
      // marker before returning, modeling a user finishing after panel cancel.
      const authPath = path.join(fake.dir, 'colab_cli', 'auth.py');
      const source = fs.readFileSync(authPath, 'utf8').replace(
        "print('synthetic remote prompt; no code is printed')",
        "Path(os.environ['FAKE_CANCEL_PATH']).write_text('{}')\n    print('synthetic remote prompt; no code is printed')"
      );
      fs.writeFileSync(authPath, source);
      fake.env.FAKE_CANCEL_PATH = path.join(fake.sessionDir, 'cancel');
      const result = runPythonHelper(fake);
      assert.equal(result.status, 130);
      assert.equal(fs.existsSync(fake.keyringPath), false);
      assert.equal(fs.existsSync(path.join(fake.sessionDir, 'success')), false);
      assert.equal(fs.existsSync(path.join(fake.sessionDir, 'error')), false);
    } finally {
      fs.rmSync(fake.dir, { recursive: true, force: true });
    }
  });
});

test('safe reauth errors discard injected credential messages', () => {
  const error = new OfficialCliReauthError(CLI_REAUTH_ERROR_CODES.REAUTH_FAILED);
  error.message = SYNTHETIC_SECRET;
  const safe = new OfficialCliReauthError(CLI_REAUTH_ERROR_CODES.REAUTH_FAILED);
  assert.equal(safe.message.includes(SYNTHETIC_SECRET), false);
  assert.equal(error.message.includes(SYNTHETIC_SECRET), true);
});

test('Windows flow opens a cmd window, waits for the helper identity instead of the launcher exit code', async () => {
  const context = makeContext();
  try {
    const launches = [];
    const manager = createOfficialCliReauthManager({
      accountStore: context.accountStore,
      env: context.env,
      home: context.home,
      tempRoot: context.tempRoot,
      platform: 'win32',
      spawnImpl: (command, args, options) => {
        launches.push({ command, args, options });
        const child = new EventEmitter();
        // `cmd /c start` 会立即以 0 退出，而这时 helper 还没起来；
        // 旧逻辑会把这个 0 当成「身份已就绪」而直接失败。
        setTimeout(() => {
          child.exitCode = 0;
          child.emit('close', 0);
        }, 0);
        return child;
      },
      helperScriptPath: HELPER,
      pollIntervalMs: 5,
      timeoutMs: 2000,
      refreshAccount: async () => ({ id: EMAIL }),
    });

    const started = manager.start({ accountId: EMAIL });
    const dir = sessionDir(context, started.sessionId);

    assert.equal(launches.length, 1);
    assert.equal(launches[0].command, 'cmd.exe');
    assert.deepEqual(
      launches[0].args,
      ['/d', '/c', 'start', '', '/D', dir, 'cmd.exe', '/k', 'launch.cmd']
    );
    assert.equal(launches[0].options.shell, false);

    const script = fs.readFileSync(path.join(dir, 'launch.cmd'), 'utf8');
    assert.match(script, /^@echo off/);
    assert.match(script, /title Colab Panel - official CLI auth/);
    assert.match(script, /set "TEMP=/);
    assert.match(script, /set "TMP=/);
    assert.match(script, /--state-dir/);
    assert.match(script, /--quota-project "test-project"/);

    // launcher 已以 0 退出，但 helper 身份未出现：流程必须还在 running。
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(manager.status().status, 'running');

    writeIdentity(dir);
    writeState(dir, CLI_REAUTH_STATE_FILES.success, {
      status: 'success',
      completed_at: new Date().toISOString(),
    });
    await waitFor(() => manager.status().status === 'success');
    await manager.cancel();
  } finally {
    cleanup(context);
  }
});
