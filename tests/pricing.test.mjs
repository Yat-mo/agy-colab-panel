import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildInjectedScript } from '../sidecars/colab/native-overview.mjs';
import { resolveLiveRuntimeRate } from '../sidecars/colab/pricing.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

test('resolveLiveRuntimeRate returns exact live rate only when uniquely attributable to one runtime', () => {
  assert.deepEqual(
    resolveLiveRuntimeRate({
      accountHourlyRate: 8.72,
      sameAccountRuntimeCount: 1,
      assignmentsCount: 1,
    }),
    { cuPerHour: 8.72, isLive: true }
  );

  assert.deepEqual(
    resolveLiveRuntimeRate({
      accountHourlyRate: 1.07,
      sameAccountRuntimeCount: 1,
      assignmentsCount: null,
    }),
    { cuPerHour: 1.07, isLive: true }
  );
});

test('resolveLiveRuntimeRate returns null whenever per-runtime rate cannot be guaranteed exact', () => {
  // Multiple assignments in ccu-info (e.g. another browser Colab tab) cannot be split accurately
  assert.deepEqual(
    resolveLiveRuntimeRate({
      accountHourlyRate: 14.02,
      sameAccountRuntimeCount: 1,
      assignmentsCount: 2,
    }),
    { cuPerHour: null, isLive: false }
  );

  // Multiple active runtimes under the same account
  assert.deepEqual(
    resolveLiveRuntimeRate({
      accountHourlyRate: 12.07,
      sameAccountRuntimeCount: 2,
      assignmentsCount: 2,
    }),
    { cuPerHour: null, isLive: false }
  );

  // Missing, zero, or invalid hourly rate
  for (const badRate of [null, undefined, 0, -1, NaN, '']) {
    assert.deepEqual(
      resolveLiveRuntimeRate({
        accountHourlyRate: badRate,
        sameAccountRuntimeCount: 1,
        assignmentsCount: 1,
      }),
      { cuPerHour: null, isLive: false }
    );
  }

  // Zero active runtimes
  assert.deepEqual(
    resolveLiveRuntimeRate({
      accountHourlyRate: 1.54,
      sameAccountRuntimeCount: 0,
      assignmentsCount: 1,
    }),
    { cuPerHour: null, isLive: false }
  );
});

test('UI and sidecar do not contain hardcoded static CU pricing tables', () => {
  const html = fs.readFileSync(path.join(ROOT, 'sidecars/colab/index.html'), 'utf8');
  const mainSrc = fs.readFileSync(path.join(ROOT, 'sidecars/colab/main.mjs'), 'utf8');
  const injected = buildInjectedScript('https://127.0.0.1:443');

  for (const [label, content] of [
    ['index.html', html],
    ['main.mjs', mainSrc],
    ['native-overview injected script', injected],
  ]) {
    assert.ok(!content.includes('estimateSpecRate'), `${label} must not contain static estimateSpecRate`);
    assert.ok(!content.includes('SPEC_CU_RATES'), `${label} must not contain hardcoded SPEC_CU_RATES`);
    assert.ok(!content.includes('USD_PER_CU'), `${label} must not contain hardcoded USD_PER_CU`);
  }

  assert.ok(html.includes('getLiveRuntimeCuPerHour'), 'index.html should display live per-runtime rate when available');
  assert.ok(
    injected.includes('getLiveRuntimeCuPerHour'),
    'native-overview injected script should display live per-runtime rate when available'
  );
});
