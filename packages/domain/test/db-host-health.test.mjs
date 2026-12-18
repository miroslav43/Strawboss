// DB-host health evaluation tests — dependency-free `node --test` (node_modules is
// root-owned, so no test runner can be added). Run against the compiled package:
//   pnpm --filter @strawboss/domain build && pnpm --filter @strawboss/domain test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const d = require('../dist/index.js');

const MiB = 1024 * 1024;
const L = 'supabase_project_ref="apcrwzrwnowzpwhgbuzq",supabase_identifier="apcrwzrwnowzpwhgbuzq"';

// Lines copied from the live Supabase privileged metrics endpoint (2026-12-18, Micro),
// plus a decoy series from another service_type that must be ignored.
const FIXTURE = `# HELP node_memory_Committed_AS_bytes Memory information field Committed_AS_bytes.
# TYPE node_memory_Committed_AS_bytes gauge
node_memory_Committed_AS_bytes{${L},service_type="db"} 1.323466752e+09
# HELP node_memory_MemAvailable_bytes Memory information field MemAvailable_bytes.
# TYPE node_memory_MemAvailable_bytes gauge
node_memory_MemAvailable_bytes{${L},service_type="gotrue"} 1.0e+03
node_memory_MemAvailable_bytes{${L},service_type="db"} 5.66034432e+08
# HELP node_memory_SwapTotal_bytes Memory information field SwapTotal_bytes.
node_memory_SwapTotal_bytes{${L},service_type="db"} 1.073737728e+09
# HELP node_vmstat_pswpin /proc/vmstat information field pswpin.
# TYPE node_vmstat_pswpin untyped
node_vmstat_pswpin{${L},service_type="db"} 45036
node_memory_MemTotal_bytes{${L},service_type="db"} 9.48191232e+08
node_memory_SwapFree_bytes{${L},service_type="db"} 8.57296896e+08
node_memory_CommitLimit_bytes{${L},service_type="db"} 1.547833344e+09 1734540000000
`;

const sample = (over = {}) => ({
  tsMs: 1_000_000,
  memTotalBytes: 904 * MiB,
  memAvailableBytes: 540 * MiB,
  swapTotalBytes: 1024 * MiB,
  swapFreeBytes: 800 * MiB,
  committedAsBytes: 850 * MiB,
  commitLimitBytes: 1000 * MiB,
  swapInPagesTotal: 45_036,
  ...over,
});

// ── parseNodeMetrics ───────────────────────────────────────────────────────

test('parses real metrics text', () => {
  const s = d.parseNodeMetrics(FIXTURE, 123);
  assert.deepEqual(s, {
    tsMs: 123,
    memTotalBytes: 948_191_232,
    memAvailableBytes: 566_034_432,
    swapTotalBytes: 1_073_737_728,
    swapFreeBytes: 857_296_896,
    committedAsBytes: 1_323_466_752,
    commitLimitBytes: 1_547_833_344,
    swapInPagesTotal: 45_036,
  });
});

test('parses unlabeled series', () => {
  const text = FIXTURE.replaceAll(`{${L},service_type="db"}`, '');
  const s = d.parseNodeMetrics(text, 1);
  assert.equal(s.memTotalBytes, 948_191_232);
  assert.equal(s.swapInPagesTotal, 45_036);
});

test('returns null when a metric is missing', () => {
  const text = FIXTURE.split('\n')
    .filter((l) => !l.startsWith('node_vmstat_pswpin'))
    .join('\n');
  assert.equal(d.parseNodeMetrics(text, 1), null);
});

test('returns null on garbage / non-finite values', () => {
  assert.equal(d.parseNodeMetrics('<html>502 Bad Gateway</html>', 1), null);
  const nan = FIXTURE.replace('9.48191232e+08', 'NaN');
  assert.equal(d.parseNodeMetrics(nan, 1), null);
});

// ── evaluateDbHost ─────────────────────────────────────────────────────────

test('ok on healthy sample', () => {
  const prev = sample({ tsMs: 0 });
  const curr = sample({ tsMs: 300_000 });
  const v = d.evaluateDbHost(curr, prev, 15);
  assert.equal(v.level, 'ok');
  assert.deepEqual(v.reasons, []);
  assert.equal(v.swapInPagesPerSec, 0);
});

test('warn on low memory', () => {
  const v = d.evaluateDbHost(sample({ memAvailableBytes: 120 * MiB }), null, 15);
  assert.equal(v.level, 'warn');
  assert.equal(v.reasons.length, 1);
});

test('critical on very low memory', () => {
  const v = d.evaluateDbHost(sample({ memAvailableBytes: 60 * MiB }), null, 15);
  assert.equal(v.level, 'critical');
});

test('critical on swap thrash', () => {
  const prev = sample({ tsMs: 0, swapInPagesTotal: 100_000 });
  const curr = sample({ tsMs: 300_000, swapInPagesTotal: 190_000 });
  const v = d.evaluateDbHost(curr, prev, 15);
  assert.equal(v.swapInPagesPerSec, 300);
  assert.equal(v.level, 'critical');
});

test('warn on moderate swap-in', () => {
  const prev = sample({ tsMs: 0, swapInPagesTotal: 0 });
  const curr = sample({ tsMs: 300_000, swapInPagesTotal: 18_000 }); // 60 pages/s
  assert.equal(d.evaluateDbHost(curr, prev, 15).level, 'warn');
});

test('healthy Micro baseline swap-in (~12-35 pages/s) is ok', () => {
  // Measured 2026-12-18 on the healthy Micro: 12.2 pages/s average, 35 right after boot.
  const prev = sample({ tsMs: 0, swapInPagesTotal: 45_036 });
  const curr = sample({ tsMs: 300_000, swapInPagesTotal: 45_036 + 35 * 300 });
  assert.equal(d.evaluateDbHost(curr, prev, 15).level, 'ok');
});

test('warn on commit ratio', () => {
  const v = d.evaluateDbHost(sample({ committedAsBytes: 960 * MiB }), null, 15);
  assert.equal(v.level, 'warn');
});

test('warn on slow ping', () => {
  assert.equal(d.evaluateDbHost(sample(), null, 2_500).level, 'warn');
});

test('critical when ping failed', () => {
  const v = d.evaluateDbHost(sample(), null, null);
  assert.equal(v.level, 'critical');
  assert.ok(v.reasons.some((r) => r.includes('ping')));
});

test('critical when ping failed even without metrics', () => {
  assert.equal(d.evaluateDbHost(null, null, null).level, 'critical');
});

test('unknown when metrics missing but ping ok', () => {
  const v = d.evaluateDbHost(null, sample(), 15);
  assert.equal(v.level, 'unknown');
  assert.equal(v.swapInPagesPerSec, null);
});

test('counter reset gives null rate', () => {
  const prev = sample({ tsMs: 0, swapInPagesTotal: 3_000_000_000 });
  const curr = sample({ tsMs: 300_000, swapInPagesTotal: 10 });
  const v = d.evaluateDbHost(curr, prev, 15);
  assert.equal(v.swapInPagesPerSec, null);
  assert.equal(v.level, 'ok');
});

test('non-positive time delta gives null rate', () => {
  const prev = sample({ tsMs: 300_000, swapInPagesTotal: 0 });
  const curr = sample({ tsMs: 300_000, swapInPagesTotal: 999_999 });
  assert.equal(d.evaluateDbHost(curr, prev, 15).swapInPagesPerSec, null);
});

test('default thresholds are the decided values', () => {
  assert.deepEqual(d.DEFAULT_DB_HOST_THRESHOLDS, {
    memAvailableWarnBytes: 150 * MiB,
    memAvailableCriticalBytes: 80 * MiB,
    swapInWarnPagesPerSec: 50,
    swapInCriticalPagesPerSec: 250,
    commitRatioWarn: 0.95,
    pingWarnMs: 2000,
  });
});

// ── stepNotify (hysteresis) ────────────────────────────────────────────────

const H = 3_600_000;
const MIN5 = 300_000;

/** Feed a sequence of observed levels 5 min apart; return each step's notify flag + final state. */
function run(levels, start = null, opts) {
  let state = start;
  const notified = [];
  levels.forEach((lvl, i) => {
    const r = d.stepNotify(state, lvl, i * MIN5, opts);
    notified.push(r.notify);
    state = r.state;
  });
  return { notified, state };
}

test('stepNotify: a single alarm sample does not notify', () => {
  const { notified, state } = run(['warn']);
  assert.deepEqual(notified, [false]);
  assert.equal(state.level, 'ok');
});

test('stepNotify: two consecutive alarm samples notify once', () => {
  const { notified, state } = run(['warn', 'warn', 'warn']);
  assert.deepEqual(notified, [false, true, false]);
  assert.equal(state.level, 'warn');
});

test('stepNotify: flapping ok/warn never notifies', () => {
  const { notified, state } = run(['warn', 'ok', 'warn', 'ok', 'critical', 'ok']);
  assert.deepEqual(notified, [false, false, false, false, false, false]);
  assert.equal(state.level, 'ok');
});

test('stepNotify: warn then critical confirms at the latest level', () => {
  const { notified, state } = run(['warn', 'critical']);
  assert.deepEqual(notified, [false, true]);
  assert.equal(state.level, 'critical');
});

test('stepNotify: confirmed warn escalating to critical notifies at once', () => {
  const { notified, state } = run(['warn', 'warn', 'critical']);
  assert.deepEqual(notified, [false, true, true]);
  assert.equal(state.level, 'critical');
});

test('stepNotify: confirmed critical easing to warn is silent', () => {
  const { notified, state } = run(['critical', 'critical', 'warn']);
  assert.deepEqual(notified, [false, true, false]);
  assert.equal(state.level, 'warn');
});

test('stepNotify: recovery needs two ok samples', () => {
  const { notified, state } = run(['critical', 'critical', 'ok', 'ok', 'ok']);
  assert.deepEqual(notified, [false, true, false, true, false]);
  assert.equal(state.level, 'ok');
});

test('stepNotify: an alarm sample interrupts a pending recovery', () => {
  const { notified, state } = run(['warn', 'warn', 'ok', 'warn', 'ok']);
  assert.deepEqual(notified, [false, true, false, false, false]);
  assert.equal(state.level, 'warn');
});

test('stepNotify: a standing alarm repeats after repeatMs', () => {
  const start = { level: 'critical', lastNotifiedMs: 0 };
  assert.equal(d.stepNotify(start, 'critical', H - 1).notify, false);
  const r = d.stepNotify(start, 'critical', H);
  assert.equal(r.notify, true);
  assert.equal(r.state.lastNotifiedMs, H);
});

test('stepNotify: unknown never notifies and leaves the state alone', () => {
  const start = { level: 'critical', lastNotifiedMs: 0, pendingCount: 1 };
  const r = d.stepNotify(start, 'unknown', 10 * H);
  assert.equal(r.notify, false);
  assert.deepEqual(r.state, start);
  assert.equal(d.stepNotify(null, 'unknown', 0).notify, false);
});

test('stepNotify: first-ever ok and ok→ok are silent', () => {
  const { notified } = run(['ok', 'ok', 'ok']);
  assert.deepEqual(notified, [false, false, false]);
});

test('stepNotify: confirmSamples option', () => {
  const { notified } = run(['warn', 'warn', 'warn'], null, { confirmSamples: 3 });
  assert.deepEqual(notified, [false, false, true]);
});
