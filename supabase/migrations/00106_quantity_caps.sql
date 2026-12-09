-- 00106_quantity_caps.sql
-- Plausibility ceilings on fuel litres and bale counts (N04).
--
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
-- sets `deleted_at` in the same statement and so passes. ANY OTHER UPDATE of a
-- live outlier row (a sync_version bump, a sweep job, a trip cascade that does
-- not soft-delete) is refused until the row is corrected.
--
-- ORDER OF OPERATIONS — outliers FIRST, then this migration:
--   1. scripts/remediation/2026-12-09/list-quantity-outliers.sql lists them;
--   2. a human corrects or retires each one (or raises the ceiling if the
--      figure is real);
--   3. only then run db:migrate.
-- Once no live row is over a ceiling, `ALTER TABLE ... VALIDATE CONSTRAINT <name>`
-- makes the constraint fully trusted. That VALIDATE sticks: this file never
-- drops a constraint that already exists (see IDEMPOTENCY).
--
-- This migration changes no column and no table definition the backend reads —
-- the application code does not depend on it, so it can be applied before or
-- after the backend deploy (it is only a safety net under the API schemas).
--
-- IDEMPOTENCY: scripts/05-db.sh re-runs every file each time, in its own
-- `psql --single-transaction` WITHOUT ON_ERROR_STOP (an error rolls the whole
-- file back yet prints "ok"). Each constraint is added only when it is not there
-- yet (a DO block guarded by pg_constraint), so a re-run is a catalog lookup: no
-- ACCESS EXCLUSIVE lock on the hot tables, and a constraint already VALIDATEd by
-- hand stays validated. The flip side: a constraint that exists is left alone
-- even if its ceiling here changed — to change a ceiling, DROP the old constraint
-- by hand (or give the new one a new name) and re-run.
--
-- RLS: untouched (no new table, no policy change).
SET lock_timeout = '3s';

-- ============================================================
-- Quantity caps
-- ============================================================
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'fuel_logs_quantity_liters_max_chk'
       AND conrelid = 'public.fuel_logs'::regclass
  ) THEN
    ALTER TABLE public.fuel_logs ADD CONSTRAINT fuel_logs_quantity_liters_max_chk
      CHECK (deleted_at IS NOT NULL OR quantity_liters <= 3000) NOT VALID;
  END IF;
END
$$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'bale_loads_bale_count_max_chk'
       AND conrelid = 'public.bale_loads'::regclass
  ) THEN
    ALTER TABLE public.bale_loads ADD CONSTRAINT bale_loads_bale_count_max_chk
      CHECK (deleted_at IS NOT NULL OR bale_count <= 2000) NOT VALID;
  END IF;
END
$$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'bale_productions_bale_count_max_chk'
       AND conrelid = 'public.bale_productions'::regclass
  ) THEN
    ALTER TABLE public.bale_productions ADD CONSTRAINT bale_productions_bale_count_max_chk
      CHECK (deleted_at IS NOT NULL OR bale_count <= 5000) NOT VALID;
  END IF;
END
$$;
