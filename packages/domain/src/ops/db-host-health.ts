/**
 * DB-host health evaluation — pure, no I/O.
 *
 * WHY: on 14/15/18 Dec 2026 the Supabase DB host (then Nano, 411 MB RAM) ran out of
 * memory and thrashed swap for hours; Postgres and GoTrue stalled and every login
 * failed. Nothing told us until users complained. The backend's db-host-watchdog job
 * reads Supabase's privileged metrics endpoint (Prometheus text, node_exporter fields)
 * every few minutes plus a `SELECT 1` ping, and this module turns those into a verdict
 * and decides whether that verdict is worth a notification.
 *
 * The thresholds sit well before the failure seen in December: at the outage MemAvailable
 * was a few MiB and swap-in ran at thousands of pages/s; a healthy Micro has ~540 MiB
 * available and zero swap-in.
 */

export interface DbHostSample {
  /** When the sample was taken (epoch ms) — used for the swap-in rate. */
  tsMs: number;
  memTotalBytes: number;
  memAvailableBytes: number;
  swapTotalBytes: number;
  swapFreeBytes: number;
  committedAsBytes: number;
  commitLimitBytes: number;
  /** Cumulative pages swapped in since boot (`node_vmstat_pswpin`, a counter). */
  swapInPagesTotal: number;
}

export type DbHostLevel = 'ok' | 'warn' | 'critical' | 'unknown';

export interface DbHostThresholds {
  memAvailableWarnBytes: number;
  memAvailableCriticalBytes: number;
  swapInWarnPagesPerSec: number;
  swapInCriticalPagesPerSec: number;
  /** Committed_AS / CommitLimit at or above which the kernel is close to refusing allocations. */
  commitRatioWarn: number;
  pingWarnMs: number;
}

const MiB = 1024 * 1024;

export const DEFAULT_DB_HOST_THRESHOLDS: DbHostThresholds = {
  memAvailableWarnBytes: 150 * MiB,
  memAvailableCriticalBytes: 80 * MiB,
  // A healthy Micro swaps in ~12 pages/s on average (35 right after boot, measured
  // 2026-12-18); the Nano that failed averaged ~130 since boot and far more in outages.
  swapInWarnPagesPerSec: 50,
  swapInCriticalPagesPerSec: 250,
  commitRatioWarn: 0.95,
  pingWarnMs: 2000,
};

export interface DbHostVerdict {
  level: DbHostLevel;
  /** Short English reasons, one per triggered rule, with the measured value. */
  reasons: string[];
  /** Pages/s swapped in since the previous sample; null when it cannot be computed. */
  swapInPagesPerSec: number | null;
}

type SampleField = Exclude<keyof DbHostSample, 'tsMs'>;

const METRIC_FIELDS: Record<string, SampleField> = {
  node_memory_MemTotal_bytes: 'memTotalBytes',
  node_memory_MemAvailable_bytes: 'memAvailableBytes',
  node_memory_SwapTotal_bytes: 'swapTotalBytes',
  node_memory_SwapFree_bytes: 'swapFreeBytes',
  node_memory_Committed_AS_bytes: 'committedAsBytes',
  node_memory_CommitLimit_bytes: 'commitLimitBytes',
  node_vmstat_pswpin: 'swapInPagesTotal',
};

// name, optional {labels}, value, optional timestamp
const SERIES_LINE = /^([A-Za-z_:][A-Za-z0-9_:]*)(\{[^}]*\})?\s+(\S+)(\s+-?\d+)?\s*$/;

/**
 * Extract the host memory fields from Prometheus exposition text. For each metric the
 * first series labelled `service_type="db"` (or carrying no labels at all) wins — the
 * endpoint also exposes other services' series. Returns null if any field is missing or
 * not a finite number (e.g. the endpoint answered with an HTML error page).
 */
export function parseNodeMetrics(text: string, tsMs: number): DbHostSample | null {
  const found: Partial<Record<SampleField, number>> = {};
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const m = SERIES_LINE.exec(line);
    if (!m) continue;
    const field = METRIC_FIELDS[m[1]];
    if (!field || found[field] !== undefined) continue;
    const labels = m[2];
    if (labels !== undefined && !labels.includes('service_type="db"')) continue;
    const value = Number(m[3]);
    if (!Number.isFinite(value)) return null;
    found[field] = value;
  }
  const fields = Object.values(METRIC_FIELDS);
  if (fields.some((f) => found[f] === undefined)) return null;
  return { tsMs, ...(found as Record<SampleField, number>) };
}

function swapInRate(curr: DbHostSample, prev: DbHostSample | null): number | null {
  if (!prev) return null;
  const dtSec = (curr.tsMs - prev.tsMs) / 1000;
  if (dtSec <= 0) return null;
  const pages = curr.swapInPagesTotal - prev.swapInPagesTotal;
  if (pages < 0) return null; // counter reset (host restarted)
  return pages / dtSec;
}

const mib = (bytes: number): string => `${Math.round(bytes / MiB)} MiB`;

/**
 * Classify the host. A failed ping is critical whatever the metrics say (the DB is not
 * answering); missing metrics with a working ping is `unknown` (the endpoint, not the DB,
 * is the problem).
 */
export function evaluateDbHost(
  curr: DbHostSample | null,
  prev: DbHostSample | null,
  dbPingMs: number | null,
  t: DbHostThresholds = DEFAULT_DB_HOST_THRESHOLDS,
): DbHostVerdict {
  const critical: string[] = [];
  const warn: string[] = [];

  if (dbPingMs === null) critical.push('db ping failed or timed out');
  else if (dbPingMs >= t.pingWarnMs) warn.push(`db ping slow: ${Math.round(dbPingMs)} ms`);

  let rate: number | null = null;
  if (curr) {
    rate = swapInRate(curr, prev);
    const avail = curr.memAvailableBytes;
    if (avail < t.memAvailableCriticalBytes) critical.push(`memory available ${mib(avail)}`);
    else if (avail < t.memAvailableWarnBytes) warn.push(`memory available ${mib(avail)}`);

    if (rate !== null) {
      const r = `swap-in ${rate.toFixed(1)} pages/s`;
      if (rate >= t.swapInCriticalPagesPerSec) critical.push(r);
      else if (rate >= t.swapInWarnPagesPerSec) warn.push(r);
    }

    if (curr.commitLimitBytes > 0) {
      const ratio = curr.committedAsBytes / curr.commitLimitBytes;
      if (ratio >= t.commitRatioWarn) warn.push(`commit ratio ${(ratio * 100).toFixed(0)}%`);
    }
  }

  if (critical.length > 0) {
    return { level: 'critical', reasons: [...critical, ...warn], swapInPagesPerSec: rate };
  }
  if (warn.length > 0) return { level: 'warn', reasons: warn, swapInPagesPerSec: rate };
  if (!curr) {
    return { level: 'unknown', reasons: ['host metrics unavailable'], swapInPagesPerSec: null };
  }
  return { level: 'ok', reasons: [], swapInPagesPerSec: rate };
}

export interface DbHostNotifyState {
  /** Confirmed level — the last one notified (or `ok` before anything happened). */
  level: DbHostLevel;
  lastNotifiedMs: number;
  /** Consecutive samples on the other side of ok/alarm, waiting to be confirmed. */
  pendingCount?: number;
}

export interface DbHostNotifyOptions {
  /** Consecutive samples needed to enter or leave the alarm state (default 2 = 10 min). */
  confirmSamples?: number;
  /** Repeat a standing warn/critical this often (default 1 h). */
  repeatMs?: number;
}

const isAlarm = (l: DbHostLevel): boolean => l === 'warn' || l === 'critical';

/**
 * Hysteresis for notifications. Entering the alarm state (warn/critical) and leaving it
 * (back to ok) each need `confirmSamples` consecutive samples, so a host hovering on a
 * threshold does not send a "problem / recovered" email pair every few minutes, and one
 * slow ping is not an incident. Once in alarm: warn→critical notifies at once,
 * critical→warn updates silently, and a standing alarm repeats every `repeatMs`.
 * `unknown` (metrics unavailable) never notifies and leaves the state untouched.
 */
export function stepNotify(
  prev: DbHostNotifyState | null,
  observed: DbHostLevel,
  nowMs: number,
  opts: DbHostNotifyOptions = {},
): { notify: boolean; state: DbHostNotifyState } {
  const confirmSamples = opts.confirmSamples ?? 2;
  const repeatMs = opts.repeatMs ?? 3_600_000;
  const state: DbHostNotifyState = prev ?? { level: 'ok', lastNotifiedMs: 0 };
  if (observed === 'unknown') return { notify: false, state };

  const confirmed = state.level === 'unknown' ? 'ok' : state.level;
  if (isAlarm(observed) === isAlarm(confirmed)) {
    // Same side of the fence: any pending flip is cancelled.
    if (!isAlarm(observed))
      return { notify: false, state: { ...state, level: 'ok', pendingCount: 0 } };
    if (observed === 'critical' && confirmed === 'warn') {
      return { notify: true, state: { level: observed, lastNotifiedMs: nowMs, pendingCount: 0 } };
    }
    if (nowMs - state.lastNotifiedMs >= repeatMs) {
      return { notify: true, state: { level: observed, lastNotifiedMs: nowMs, pendingCount: 0 } };
    }
    return { notify: false, state: { ...state, level: observed, pendingCount: 0 } };
  }

  const pendingCount = (state.pendingCount ?? 0) + 1;
  if (pendingCount < confirmSamples) {
    return { notify: false, state: { ...state, pendingCount } };
  }
  return { notify: true, state: { level: observed, lastNotifiedMs: nowMs, pendingCount: 0 } };
}
