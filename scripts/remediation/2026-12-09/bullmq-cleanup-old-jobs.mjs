#!/usr/bin/env node
// bullmq-cleanup-old-jobs.mjs  (F26 -- DATA OPERATION, dry-run by default)
//
// WHAT: removes OLD finished jobs from every BullMQ queue's `completed` and `failed` sets.
// The backend never trimmed them (no removeOnComplete / removeOnFail anywhere), so Redis
// accumulated ~146k completed `presence-deadman`, ~118k `geofence-check`, ~47k
// `truck-idle-check` jobs ... (RDB 167 MB rewritten ~285x/day). The B3 backend now applies
// retention to NEW jobs ({1000, 7 d} completed / {5000, 30 d} failed); this script drains the
// existing backlog in one controlled pass instead of waiting for it to age out job by job.
//
// WHAT IT NEVER TOUCHES: waiting / active / delayed / paused / prioritized jobs and the job
// SCHEDULERS (the repeating-job definitions). Only `completed` and `failed`, and only jobs
// whose finish time is older than the cut-off.
//
// USAGE -- run from backend/service so pnpm resolves `bullmq` and `ioredis`:
//   cd backend/service
//   REDIS_URL=redis://... node ../../scripts/remediation/2026-12-09/bullmq-cleanup-old-jobs.mjs
//        -> DRY RUN: per queue, how many completed/failed jobs are older than the cut-off.
//   REDIS_URL=redis://... node ../../scripts/remediation/2026-12-09/bullmq-cleanup-old-jobs.mjs --apply
//        -> actually removes them.
//   options: --completed-days N (default 7)  --failed-days N (default 30)
//            --batch N (default 2000, jobs removed per call)  --only <queue-name>
//
// REDIS_URL is REQUIRED (no default on purpose: this must never hit a Redis by accident).
// Nothing is printed that identifies a user; job payloads are never read.
//
// NOTE: Redis does not hand freed memory back to the OS immediately. Expect `used_memory` to
// drop right away, RSS / the RDB file only after the next BGSAVE / restart.

import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(path.join(process.cwd(), 'package.json'));
const IORedis = require('ioredis');
const { Queue } = require('bullmq');

function argValue(flag, fallback) {
  const i = process.argv.indexOf(flag);
  if (i === -1) return fallback;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? fallback : v;
}
function posInt(name, raw, fallback) {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    console.error(`${name} must be a positive integer (got "${raw}")`);
    process.exit(2);
  }
  return n;
}

const APPLY = process.argv.includes('--apply');
const COMPLETED_DAYS = posInt('--completed-days', argValue('--completed-days'), 7);
const FAILED_DAYS = posInt('--failed-days', argValue('--failed-days'), 30);
const BATCH = posInt('--batch', argValue('--batch'), 2000);
const ONLY = argValue('--only');
const DAY_MS = 24 * 3600 * 1000;

const redisUrl = process.env.REDIS_URL;
if (!redisUrl) {
  console.error('REDIS_URL is required (e.g. REDIS_URL=redis://host:6379).');
  process.exit(2);
}

const redis = new IORedis(redisUrl, { maxRetriesPerRequest: null });

/** Queue names, discovered from the `bull:<name>:meta` hash every queue owns. */
async function discoverQueues() {
  const names = new Set();
  let cursor = '0';
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', 'bull:*:meta', 'COUNT', 1000);
    cursor = next;
    for (const k of keys) names.add(k.slice('bull:'.length, -':meta'.length));
  } while (cursor !== '0');
  return [...names].sort();
}

async function countOlder(name, set, cutoffMs) {
  const key = `bull:${name}:${set}`;
  const [total, old] = await Promise.all([redis.zcard(key), redis.zcount(key, '-inf', cutoffMs)]);
  return { total, old };
}

async function drain(queue, graceMs, type) {
  let removed = 0;
  for (;;) {
    const ids = await queue.clean(graceMs, BATCH, type);
    removed += ids.length;
    if (ids.length < BATCH) break;
  }
  return removed;
}

async function main() {
  const now = Date.now();
  const completedCutoff = now - COMPLETED_DAYS * DAY_MS;
  const failedCutoff = now - FAILED_DAYS * DAY_MS;

  let names = await discoverQueues();
  if (ONLY) names = names.filter((n) => n === ONLY);
  if (names.length === 0) {
    console.log('No BullMQ queues found (nothing to do).');
    return;
  }

  console.log(
    `${APPLY ? 'APPLY' : 'DRY RUN'} -- completed older than ${COMPLETED_DAYS} d, failed older than ${FAILED_DAYS} d`,
  );
  console.log('queue'.padEnd(26), 'completed(total/old)'.padEnd(24), 'failed(total/old)');

  let totalOldCompleted = 0;
  let totalOldFailed = 0;
  let totalRemoved = 0;

  for (const name of names) {
    const c = await countOlder(name, 'completed', completedCutoff);
    const f = await countOlder(name, 'failed', failedCutoff);
    totalOldCompleted += c.old;
    totalOldFailed += f.old;
    console.log(
      name.padEnd(26),
      `${c.total}/${c.old}`.padEnd(24),
      `${f.total}/${f.old}`,
    );

    if (!APPLY || (c.old === 0 && f.old === 0)) continue;

    const queue = new Queue(name, { connection: redis });
    try {
      const rc = c.old > 0 ? await drain(queue, COMPLETED_DAYS * DAY_MS, 'completed') : 0;
      const rf = f.old > 0 ? await drain(queue, FAILED_DAYS * DAY_MS, 'failed') : 0;
      totalRemoved += rc + rf;
      console.log(`  -> removed ${rc} completed, ${rf} failed`);
    } finally {
      await queue.close();
    }
  }

  console.log('');
  if (APPLY) {
    console.log(`Removed ${totalRemoved} job(s) in total.`);
  } else {
    console.log(
      `Would remove ${totalOldCompleted} completed + ${totalOldFailed} failed job(s). Re-run with --apply.`,
    );
  }
}

main()
  .catch((err) => {
    console.error('cleanup failed:', err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => redis.quit().catch(() => redis.disconnect()));
