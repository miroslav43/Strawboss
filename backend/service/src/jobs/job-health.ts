/**
 * Redis keys written by {@link JobMonitorService} so an out-of-process monitor (and the
 * health endpoint) can answer "when did queue X last finish a job, and when did it last
 * fail one?" without scanning BullMQ's own sets (F63).
 *
 * Value = epoch milliseconds as a decimal string. Keys carry a TTL (see
 * {@link JOB_HEALTH_TTL_S}) so a queue that was removed from the code stops being
 * reported as stale forever.
 *
 * Cadence check: compare `now - last_ok` with the queue's repeat interval from
 * JobSchedulerService (e.g. alert-evaluation every 15 min => stale after ~2-3 intervals).
 */
export const JOB_LAST_OK_KEY_PREFIX = 'strawboss:jobs:last_ok:';
export const JOB_LAST_FAIL_KEY_PREFIX = 'strawboss:jobs:last_fail:';

/** 30 days — longer than the slowest cadence (daily) by a wide margin. */
export const JOB_HEALTH_TTL_S = 30 * 24 * 3600;

export const jobLastOkKey = (queue: string): string => `${JOB_LAST_OK_KEY_PREFIX}${queue}`;
export const jobLastFailKey = (queue: string): string => `${JOB_LAST_FAIL_KEY_PREFIX}${queue}`;
