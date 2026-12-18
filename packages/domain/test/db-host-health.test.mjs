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
  const curr = sample({ tsMs: 300_000, swapInPagesTotal: 145_000 });
  const v = d.evaluateDbHost(curr, prev, 15);
  assert.equal(v.swapInPagesPerSec, 150);
  assert.equal(v.level, 'critical');
});

test('warn on moderate swap-in', () => {
  const prev = sample({ tsMs: 0, swapInPagesTotal: 0 });
  const curr = sample({ tsMs: 300_000, swapInPagesTotal: 9_000 }); // 30 pages/s
  assert.equal(d.evaluateDbHost(curr, prev, 15).level, 'warn');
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
    swapInWarnPagesPerSec: 20,
    swapInCriticalPagesPerSec: 100,
    commitRatioWarn: 0.95,
    pingWarnMs: 2000,
  });
});

// ── shouldNotify ───────────────────────────────────────────────────────────

const H = 3_600_000;

test('shouldNotify: escalation notifies', () => {
  assert.equal(d.shouldNotify(null, 'warn', 0), true);
  assert.equal(d.shouldNotify({ level: 'ok', lastNotifiedMs: 0 }, 'critical', 10), true);
  assert.equal(d.shouldNotify({ level: 'warn', lastNotifiedMs: 0 }, 'critical', 10), true);
});

test('shouldNotify: same level within repeat window is silent', () => {
  assert.equal(d.shouldNotify({ level: 'warn', lastNotifiedMs: 0 }, 'warn', H - 1), false);
});

test('shouldNotify: same level after repeat window re-notifies', () => {
  assert.equal(d.shouldNotify({ level: 'critical', lastNotifiedMs: 0 }, 'critical', H), true);
});

test('shouldNotify: recovery to ok notifies', () => {
  assert.equal(d.shouldNotify({ level: 'critical', lastNotifiedMs: 0 }, 'ok', 5), true);
  assert.equal(d.shouldNotify({ level: 'warn', lastNotifiedMs: 0 }, 'ok', 5), true);
});

test('shouldNotify: unknown never notifies', () => {
  assert.equal(d.shouldNotify(null, 'unknown', 0), false);
  assert.equal(d.shouldNotify({ level: 'critical', lastNotifiedMs: 0 }, 'unknown', 10 * H), false);
});

test('shouldNotify: first-ever ok and ok→ok are silent', () => {
  assert.equal(d.shouldNotify(null, 'ok', 0), false);
  assert.equal(d.shouldNotify({ level: 'ok', lastNotifiedMs: 0 }, 'ok', 10 * H), false);
});

test('shouldNotify: custom repeat window', () => {
  assert.equal(d.shouldNotify({ level: 'warn', lastNotifiedMs: 0 }, 'warn', 60_000, 60_000), true);
});
