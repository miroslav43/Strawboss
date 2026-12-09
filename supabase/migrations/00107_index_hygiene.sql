-- 00107_index_hygiene.sql
-- strawboss:no-transaction
-- F124 + F126 — drop the one dead index, add the FK indexes that matter.
--
-- !!! NON-TRANSACTIONAL — CREATE/DROP INDEX CONCURRENTLY cannot run inside a
--     transaction block. The `strawboss:no-transaction` marker above tells the
--     ledger runner (scripts/05-db.sh, F59) to run this file WITHOUT a wrapping
--     transaction, so a fresh database gets these indexes from `db:migrate`.
--     By hand / on prod:
--       scripts/remediation/2026-12-09/apply-migration-retry.sh --no-single-transaction supabase/migrations/00107_index_hygiene.sql
--     (= psql -X -v ON_ERROR_STOP=1 -f <this file>, retried on lock conflicts).
--     Under the OLD runner (`psql --single-transaction`, no ON_ERROR_STOP)
--     every CONCURRENTLY statement errors, nothing changes, and the runner
--     still prints "ok".
--
-- !!! NEVER run it while the audit purge (purge-audit-run.sh /
--     purge-audit-sensitive-keys.sql) or delete-presence-noise-audit.sql is
--     running: lock_timeout is 0 below, so a concurrent build waits for every
--     transaction on its table; audited writes on trips / task_assignments queue
--     behind the purge's per-batch ACCESS EXCLUSIVE on audit_logs, and the two
--     waits chain up (plus both are heavy on WAL / IO).
--
-- WHAT
--   * DROP idx_mle_coords (F124): GIST on machine_location_events.coords,
--     20 MB, idx_scan = 0 since stats reset (2026-03-25). Every spatial query on
--     GPS points goes through machine_last_positions or by (machine_id,
--     recorded_at). idx_mle_machine_id / idx_mle_operator_id ARE used (9.7k /
--     4.5k scans) and stay.
--   * FK indexes (F126, health-live.md §3-4): only those with a real access
--     path in the backend or a full-scan count in pg_stat:
--       documents(trip_id)           cmr.service.ts stage-2 lookup; documents
--                                    full-scanned ~37k times
--       trip_requests(trip_id)       un-plan/soft-delete clears it by trip_id;
--                                    trip_requests full-scanned ~206k times
--       trips(loader_id, status)     loader board, location.service.ts:708
--                                    (own-fleet trips, status IN planned/loading/
--                                    loaded); the existing idx_trips_aux_loader
--                                    is partial on is_auxiliary = true and only
--                                    serves the aux path (trips.service.ts:1702)
--       task_assignments(parcel_id)  geofence.service.ts:620/867
--     Plain (non-partial) on purpose: a partial index cannot serve the FK's own
--     RI check (which has no deleted_at predicate), and the planner still uses a
--     plain index for the soft-delete-filtered queries. Tables are small, so the
--     write cost is negligible. Other unindexed FKs (alerts.trip_id/machine_id,
--     trips.loader_operator_id, …) have no hot access path yet — revisit with
--     pg_stat_user_tables after the season.
--
-- IDEMPOTENCY: IF [NOT] EXISTS everywhere. A CREATE INDEX CONCURRENTLY that
-- fails (cancel, deadlock, connection loss) leaves an INVALID index behind, and
-- IF NOT EXISTS would then skip it forever — so the first step drops INVALID
-- leftovers of exactly the four index names created here (\gexec runs each
-- generated DROP ... CONCURRENTLY as its own top-level statement). The last
-- query must return 0 rows.
-- lock_timeout = 0 (review D1-m8): with a timeout, a wait inside the build
-- (after the catalog entry exists) would abort it and leave such an INVALID
-- index; these builds may wait, they never hold a lock that blocks writes.
SET lock_timeout = 0;
SET statement_timeout = 0;

-- Leftovers of an earlier failed run (normally none -> no statement generated).
SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
FROM pg_index i
WHERE i.indexrelid IN (
        SELECT to_regclass(n)::oid
        FROM unnest(ARRAY['public.idx_documents_trip_id', 'public.idx_trip_requests_trip_id',
                          'public.idx_trips_loader_status', 'public.idx_task_assignments_parcel_id']) AS n
        WHERE to_regclass(n) IS NOT NULL)
  AND (NOT i.indisvalid OR NOT i.indisready)
\gexec

-- F124
DROP INDEX CONCURRENTLY IF EXISTS public.idx_mle_coords;

-- F126
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_documents_trip_id
  ON public.documents (trip_id);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_trip_requests_trip_id
  ON public.trip_requests (trip_id);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_trips_loader_status
  ON public.trips (loader_id, status);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_task_assignments_parcel_id
  ON public.task_assignments (parcel_id);

-- Must return 0 rows. Anything listed is an INVALID leftover of a failed
-- concurrent build: re-run this file (the first step drops the four names
-- above); any other name: DROP INDEX CONCURRENTLY it by hand.
SELECT i.indexrelid::regclass AS invalid_index, i.indrelid::regclass AS on_table
FROM pg_index i
JOIN pg_class c ON c.oid = i.indexrelid
WHERE c.relnamespace = 'public'::regnamespace
  AND (NOT i.indisvalid OR NOT i.indisready);
