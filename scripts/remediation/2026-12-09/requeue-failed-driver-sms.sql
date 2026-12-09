-- requeue-failed-driver-sms.sql  (N01, step 4 -- DATA OPERATION, dry-run by default)
--
-- WHAT: puts the driver SMS that FAILED during the gateway incident (every
-- driver_assigned / driver_arrival_cmr_link text since 2026-09-11) back in the outbox as
-- `pending`, so the repaired gateway sends the ones that still matter.
--
-- RUN IT ONLY AFTER:
--   1. the backend with B3 is deployed (number normalization at claim time, claim lease);
--   2. SmsGateway v1.4 is installed on the gateway phone and READ_PHONE_STATE was granted
--      (super-admin -> device -> Remote: "Send test SMS" must reach `delivered`).
--   Requeueing earlier just burns the rows' attempts on the same failure.
--
-- WHICH ROWS (all must hold):
--   * channel = sms, status = failed, kind in (driver_assigned, driver_arrival_cmr_link),
--     created within the last :max_age_days days (default 14 -- an "assigned" text weeks late
--     is noise, not help);
--   * the SMS still has a purpose, judged on the live AUXILIARY trip of the same org whose
--     external driver phone matches (last 9 digits -- the rows carry no trip_request_id,
--     the two call sites only pass tripId/orgId in metadata):
--       - driver_assigned          -> trip status planned | loading | loaded
--       - driver_arrival_cmr_link  -> trip status loaded | in_transit | arrived AND the
--                                     one-time CMR link was not used yet
--   * no newer pending/sent/delivered SMS of the same kind went to that driver already;
--   * at most ONE row per (org, driver phone, kind): the newest failed one.
-- The row is reset exactly like the admin "Retry" button does (attempts 0, claim cleared).
-- to_address is left as stored: the backend normalizes it again when the gateway claims it.
--
-- USAGE (psql 13+; the connection string is the operator's own, never stored here):
--   psql "$DATABASE_URL" -f scripts/remediation/2026-12-09/requeue-failed-driver-sms.sql
--       -> DRY RUN: prints the candidates and the would-be count, then ROLLBACK.
--   psql "$DATABASE_URL" -v apply=1 -f scripts/remediation/2026-12-09/requeue-failed-driver-sms.sql
--       -> same, then COMMIT.
--   optional: -v max_age_days=7
--
-- Phone numbers are printed masked (last 3 digits only).

\set ON_ERROR_STOP on

\if :{?apply}
\else
  \set apply 0
\endif
\if :{?max_age_days}
\else
  \set max_age_days 14
\endif

\echo
\echo '== requeue-failed-driver-sms: apply =' :apply ', max_age_days =' :max_age_days

BEGIN;

CREATE TEMP TABLE _requeue_candidates ON COMMIT DROP AS
WITH matched AS (
  SELECT
    om.id                                                        AS message_id,
    om.organization_id,
    om.kind,
    om.created_at,
    om.error,
    t.id                                                         AS trip_id,
    t.status::text                                               AS trip_status,
    right(regexp_replace(om.to_address, '\D', '', 'g'), 9)       AS phone9
  FROM outbound_messages om
  JOIN trips t
    ON t.is_auxiliary = true
   AND t.deleted_at IS NULL
   AND t.organization_id = om.organization_id
   AND t.external_driver_phone IS NOT NULL
   AND length(regexp_replace(t.external_driver_phone, '\D', '', 'g')) >= 9
   AND right(regexp_replace(t.external_driver_phone, '\D', '', 'g'), 9)
     = right(regexp_replace(om.to_address, '\D', '', 'g'), 9)
   -- the SMS belongs to THIS trip's lifetime, not to an older trip of the same driver
   AND om.created_at >= t.created_at - interval '1 day'
  WHERE om.channel = 'sms'
    AND om.status = 'failed'
    AND om.kind IN ('driver_assigned', 'driver_arrival_cmr_link')
    AND length(regexp_replace(om.to_address, '\D', '', 'g')) >= 9
    AND om.created_at >= now() - make_interval(days => :max_age_days)
    AND (
      (om.kind = 'driver_assigned'
         AND t.status::text IN ('planned', 'loading', 'loaded'))
      OR
      (om.kind = 'driver_arrival_cmr_link'
         AND t.status::text IN ('loaded', 'in_transit', 'arrived')
         AND t.public_sign_token_used_at IS NULL)
    )
    -- nothing newer already went out / is on its way to the same driver
    AND NOT EXISTS (
      SELECT 1 FROM outbound_messages ok
      WHERE ok.channel = 'sms'
        AND ok.kind = om.kind
        AND ok.organization_id IS NOT DISTINCT FROM om.organization_id
        AND ok.status IN ('pending', 'sent', 'delivered')
        AND ok.created_at >= om.created_at
        AND right(regexp_replace(ok.to_address, '\D', '', 'g'), 9)
          = right(regexp_replace(om.to_address, '\D', '', 'g'), 9)
    )
),
ranked AS (
  SELECT m.*,
         row_number() OVER (
           PARTITION BY m.organization_id, m.phone9, m.kind
           ORDER BY m.created_at DESC, m.message_id
         ) AS rn
  FROM matched m
)
SELECT DISTINCT ON (message_id)
       message_id, organization_id, kind, created_at, error, trip_id, trip_status, phone9
FROM ranked
WHERE rn = 1
ORDER BY message_id, trip_id;

\echo
\echo '-- candidates (phone masked)'
SELECT c.message_id,
       c.kind,
       c.trip_status,
       to_char(c.created_at AT TIME ZONE 'Europe/Bucharest', 'YYYY-MM-DD HH24:MI') AS failed_at,
       '***' || right(c.phone9, 3)                                                  AS phone,
       left(coalesce(c.error, ''), 60)                                              AS last_error
FROM _requeue_candidates c
ORDER BY c.created_at
LIMIT 200;

\echo
\echo '-- by kind'
SELECT kind, count(*) AS rows_to_requeue
FROM _requeue_candidates
GROUP BY kind
ORDER BY kind;

\echo
\echo '-- requeue (reset like the admin Retry button)'
UPDATE outbound_messages om
SET status            = 'pending',
    claimed_by_device = NULL,
    error             = NULL,
    attempts          = 0,
    sent_at           = NULL,
    delivered_at      = NULL,
    updated_at        = now()
FROM _requeue_candidates c
WHERE om.id = c.message_id
  AND om.status = 'failed';

\if :apply
  \echo '== COMMIT: the rows above are pending again'
  COMMIT;
\else
  \echo '== DRY RUN: ROLLBACK -- nothing was changed. Re-run with -v apply=1 to apply.'
  ROLLBACK;
\endif
