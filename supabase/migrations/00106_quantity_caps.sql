-- 00106_quantity_caps.sql
-- (1) Plausibility ceilings on fuel litres and bale counts (N04).
-- (2) `parcel_daily_status.deleted_at`, so removing a planning row is a soft
--     delete (F146).
--
-- ── 1. QUANTITY CAPS (N04) ──────────────────────────────────────────────────
-- Until now the only check on these columns was `> 0`: a single 132 313 L fuel
-- log was 93 % of every litre ever logged, and bale loads of 1 000 and 1 000 023
-- sit in production. packages/validation rejects them at the API
-- (helpers/quantity-caps.ts); this is the second, coarser line for writers that
-- skip the API schemas (the mobile sync path writes straight to these tables).
--
-- THE VALUES ARE PROVISIONAL and must be confirmed with the customer; they are
-- the SAME numbers as packages/validation/src/helpers/quantity-caps.ts — change
-- both together:
--     fuel_logs.quantity_liters   <= 3000   (per log)
--     bale_loads.bale_count       <= 2000   (per load)
--     bale_productions.bale_count <= 5000   (per entry)
--
-- NOT VALID: the ~6 existing outliers are NOT rejected by adding the constraint
-- and no table is scanned. It IS enforced for every INSERT and for every UPDATE
-- of a LIVE row — which is why the predicate is `deleted_at IS NOT NULL OR ...`:
-- a soft delete (the only way to retire an outlier without inventing a number)
-- sets `deleted_at` in the same statement and so passes. Any other UPDATE of a
-- live outlier row (e.g. a trip soft-delete cascading to its load) is refused
-- until the row is corrected, so correct or retire the outliers FIRST
-- (scripts/remediation/2026-12-09/list-quantity-outliers.sql lists them), then
-- apply this. Once they are gone, `ALTER TABLE ... VALIDATE CONSTRAINT <name>`
-- makes the constraint fully trusted.
--
-- ── 2. parcel_daily_status SOFT DELETE (F146) ───────────────────────────────
-- The "remove this parcel-day" action was a physical DELETE on a table with no
-- tombstone column. Nullable column, no default: metadata-only ADD COLUMN.
-- ParcelDailyStatusService now stamps it (and resets is_done) instead of
-- deleting, filters on it when reading, and clears it on a re-plan of the same
-- day (the (parcel_id, status_date) unique key still holds the tombstone).
-- Other readers of this table (TaskAssignmentsService's carry-forward lookup)
-- must add `deleted_at IS NULL`.
--
-- IDEMPOTENCY: scripts/05-db.sh re-runs every file each time, in its own
-- `psql --single-transaction` WITHOUT ON_ERROR_STOP (an error rolls the whole
-- file back yet prints "ok"), so every statement is re-runnable: constraints are
-- dropped IF EXISTS and re-added, the column is ADD COLUMN IF NOT EXISTS.
--
-- RLS: untouched (no new table, no policy change).
SET lock_timeout = '3s';

-- ============================================================
-- 1. Quantity caps
-- ============================================================
ALTER TABLE fuel_logs DROP CONSTRAINT IF EXISTS fuel_logs_quantity_liters_max_chk;
ALTER TABLE fuel_logs ADD CONSTRAINT fuel_logs_quantity_liters_max_chk
  CHECK (deleted_at IS NOT NULL OR quantity_liters <= 3000) NOT VALID;

ALTER TABLE bale_loads DROP CONSTRAINT IF EXISTS bale_loads_bale_count_max_chk;
ALTER TABLE bale_loads ADD CONSTRAINT bale_loads_bale_count_max_chk
  CHECK (deleted_at IS NOT NULL OR bale_count <= 2000) NOT VALID;

ALTER TABLE bale_productions DROP CONSTRAINT IF EXISTS bale_productions_bale_count_max_chk;
ALTER TABLE bale_productions ADD CONSTRAINT bale_productions_bale_count_max_chk
  CHECK (deleted_at IS NOT NULL OR bale_count <= 5000) NOT VALID;

-- ============================================================
-- 2. parcel_daily_status tombstone
-- ============================================================
ALTER TABLE parcel_daily_status ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
