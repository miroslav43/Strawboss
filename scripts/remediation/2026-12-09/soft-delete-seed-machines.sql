-- soft-delete-seed-machines.sql  (F147)  — DRY-RUN BY DEFAULT.
--
-- The demo machines from supabase/seed.sql (c0000000-0000-0000-0000-00000000000N:
-- 2 trucks, 1 loader, 1 baler) exist in the production organization. The hourly
-- reconciliation used to log a fuel "anomaly" for the seed truck 149 times a week
-- (it is now excluded in code: reconciliation.service.ts notSeedMachine), but the
-- machines still show up in lists, reports and counts. This retires them.
--
-- It is a SOFT delete (deleted_at), never a DELETE, and it only touches rows
-- whose id is exactly one of the four seed ids. It does NOT touch the trips /
-- fuel logs that reference them by default — see the optional section below.
--
-- DRY-RUN: with no flag it runs inside a transaction that ends in ROLLBACK and
-- prints what WOULD change. To apply:
--
--     psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -v apply=1 \
--          -f scripts/remediation/2026-12-09/soft-delete-seed-machines.sql
--
-- Dry run (default):
--
--     psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 \
--          -f scripts/remediation/2026-12-09/soft-delete-seed-machines.sql
--
-- Idempotent: a second apply finds nothing left to retire. NOT EXECUTED by the
-- remediation agent — needs the owner's go-ahead.

\if :{?apply}
\else
  \set apply 0
\endif

BEGIN;

\echo '== seed machines currently live =='
SELECT id, machine_type, internal_code, organization_id, is_active, deleted_at
  FROM machines
 WHERE id IN (
   'c0000000-0000-0000-0000-000000000001',
   'c0000000-0000-0000-0000-000000000002',
   'c0000000-0000-0000-0000-000000000003',
   'c0000000-0000-0000-0000-000000000004'
 )
 ORDER BY id;

\echo '== what references them (live rows) =='
SELECT 'trips (truck)'      AS ref, COUNT(*) AS rows FROM trips
 WHERE deleted_at IS NULL AND truck_id::text LIKE 'c0000000-0000-0000-0000-0000000000%'
UNION ALL
SELECT 'fuel_logs',          COUNT(*) FROM fuel_logs
 WHERE deleted_at IS NULL AND machine_id::text LIKE 'c0000000-0000-0000-0000-0000000000%'
UNION ALL
SELECT 'bale_productions',   COUNT(*) FROM bale_productions
 WHERE deleted_at IS NULL AND baler_id::text LIKE 'c0000000-0000-0000-0000-0000000000%'
UNION ALL
SELECT 'users bound to a seed machine', COUNT(*) FROM users
 WHERE deleted_at IS NULL AND assigned_machine_id::text LIKE 'c0000000-0000-0000-0000-0000000000%';

-- 1. Retire the machines themselves. `is_active = false` too, so nothing that
--    filters on is_active alone (the reconciliation job) still sees them.
UPDATE machines
   SET deleted_at = NOW(), is_active = false, updated_at = NOW()
 WHERE deleted_at IS NULL
   AND id IN (
     'c0000000-0000-0000-0000-000000000001',
     'c0000000-0000-0000-0000-000000000002',
     'c0000000-0000-0000-0000-000000000003',
     'c0000000-0000-0000-0000-000000000004'
   );

-- 2. OPTIONAL — also retire the demo trips and fuel logs that hang off them.
--    Left commented out on purpose: these 3 delivered trips count in reports and
--    the owner decides whether demo history should disappear. Uncomment to apply.
--
-- UPDATE trips
--    SET deleted_at = NOW(), updated_at = NOW()
--  WHERE deleted_at IS NULL
--    AND truck_id::text LIKE 'c0000000-0000-0000-0000-0000000000%';
-- UPDATE fuel_logs
--    SET deleted_at = NOW(), updated_at = NOW()
--  WHERE deleted_at IS NULL
--    AND machine_id::text LIKE 'c0000000-0000-0000-0000-0000000000%';

\echo '== after =='
SELECT id, machine_type, internal_code, is_active, deleted_at
  FROM machines
 WHERE id::text LIKE 'c0000000-0000-0000-0000-0000000000%'
 ORDER BY id;

\if :apply
  \echo '>> APPLY=1: committing'
  COMMIT;
\else
  \echo '>> DRY-RUN: rolling back (pass -v apply=1 to commit)'
  ROLLBACK;
\endif
