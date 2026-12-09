-- 00107_index_hygiene.sql
-- F124 + F126 — drop the one dead index, add the FK indexes that matter.
--
-- !!! NON-TRANSACTIONAL — apply WITHOUT --single-transaction:
--       psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -f supabase/migrations/00107_index_hygiene.sql
--     CREATE/DROP INDEX CONCURRENTLY cannot run inside a transaction block.
--     Under the current scripts/05-db.sh runner (`psql --single-transaction`,
--     no ON_ERROR_STOP) every statement here fails with "cannot run inside a
--     transaction block" and the runner prints FAIL — harmless, nothing changes;
--     apply this file by hand as above.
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
-- IDEMPOTENCY: IF [NOT] EXISTS everywhere. CAVEAT: a CREATE INDEX CONCURRENTLY
-- that fails (lock timeout, cancel, deadlock) leaves an INVALID index behind,
-- and IF NOT EXISTS would then skip it forever. The last query lists invalid
-- indexes; for each one run `DROP INDEX CONCURRENTLY <name>;` and re-run this
-- file.
SET lock_timeout = '10s';
SET statement_timeout = 0;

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
-- concurrent build: DROP INDEX CONCURRENTLY it and re-run this file.
SELECT i.indexrelid::regclass AS invalid_index, i.indrelid::regclass AS on_table
FROM pg_index i
JOIN pg_class c ON c.oid = i.indexrelid
WHERE c.relnamespace = 'public'::regnamespace
  AND (NOT i.indisvalid OR NOT i.indisready);
