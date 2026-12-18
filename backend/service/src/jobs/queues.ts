export const QUEUE_ALERT_EVALUATION = 'alert-evaluation';
export const QUEUE_RECONCILIATION = 'reconciliation';
export const QUEUE_CMR_GENERATION = 'cmr-generation';
// Comandă (transport order) PDF — generated on transporter request submit.
export const QUEUE_COMANDA_GENERATION = 'comanda-generation';
export const QUEUE_SYNC_CLEANUP = 'sync-cleanup';
export const QUEUE_GEOFENCE_CHECK = 'geofence-check';
// Plan C — periodic scan for trucks idle past the threshold (default 30 min).
export const QUEUE_TRUCK_IDLE_CHECK = 'truck-idle-check';
// Fleet OTA — delayed job that activates a scheduled deployment.
export const QUEUE_OTA_DEPLOY = 'ota-deploy';
// Daily PIN regeneration for beneficiary records (02:00 Europe/Bucharest).
export const QUEUE_PIN_REGEN = 'pin-regen';
// Outbound message send (transport-confirmation email + driver SMS enqueue).
export const QUEUE_MESSAGE_SEND = 'message-send';
// Auxiliary trips — delayed job that auto-completes an aux trip a few minutes
// after it is loaded (planned → loaded → completed).
export const QUEUE_TRIP_AUTOCOMPLETE = 'trip-autocomplete';
// Presence dead-man — periodic scan that FCM-wakes device-owner phones whose
// last check-in has gone stale (external safety net for the always-on anchor).
export const QUEUE_PRESENCE_DEADMAN = 'presence-deadman';
// Daily retention/downsampling of machine_location_events (02:30).
export const QUEUE_GPS_RETENTION = 'gps-retention';
// Daily sweep — auto-cancel own-fleet planned trips whose planned day has
// passed and that were never started (00:15 Europe/Bucharest), so an abandoned
// plan stops re-appearing on the driver's/loader's phone.
export const QUEUE_STALE_PLAN_SWEEP = 'stale-plan-sweep';
/** Every 5 min: Supabase DB-host memory/swap/ping check (ops/db-host-watchdog.processor.ts). */
export const QUEUE_DB_HOST_WATCHDOG = 'db-host-watchdog';

// ─── Job options shared by every queue ─────────────────────────────────────────

const DAY_S = 24 * 3600;

/**
 * Retention applied to EVERY queue through the BullMQ shared config (F26). BullMQ keeps
 * finished jobs forever unless told otherwise, and the repeating jobs here finish
 * ~1,300 times a day: Redis held 146k completed `presence-deadman`, 118k `geofence-check`,
 * 47k `truck-idle-check` jobs (RDB 167 MB rewritten ~285x/day, ~45 GB/day of disk writes).
 * Count AND age are both enforced, whichever bites first. Failed jobs are kept longer
 * (and in larger numbers) because they are the evidence the failed-job monitor (F63) and
 * a human look at. A call site may still pass its own `removeOnComplete`/`removeOnFail`
 * to override this.
 */
export const DEFAULT_JOB_OPTIONS = {
  removeOnComplete: { count: 1000, age: 7 * DAY_S },
  removeOnFail: { count: 5000, age: 30 * DAY_S },
};

/**
 * Retry policy for jobs that fan out to external recipients or render documents
 * (`message-send`, `cmr-generation`, the OTA activation job) — F64. They used to run with
 * BullMQ's default `attempts: 1`, so one transient DB/Redis/Chromium error lost the job
 * for good. Exponential backoff: 30 s, 60 s. Safe to retry because the `message-send`
 * fan-out is idempotent per recipient (`dedupeSince`) and CMR generation overwrites the
 * same document.
 *
 * NOTE for producers: this only takes effect where the `queue.add(...)` call (or the
 * `BullModule.registerQueue({ defaultJobOptions })` that created THAT queue instance)
 * carries it — each module that registers a queue gets its own instance.
 */
export const RETRYING_JOB_OPTIONS = {
  attempts: 3,
  backoff: { type: 'exponential' as const, delay: 30_000 },
};
