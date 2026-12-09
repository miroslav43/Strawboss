-- list-quantity-outliers.sql  (N04)  — READ-ONLY.
--
-- Lists the rows that exceed the plausibility ceilings introduced by
-- packages/validation/src/helpers/quantity-caps.ts and
-- supabase/migrations/00106_quantity_caps.sql, so a human can decide, row by row,
-- whether each is a typo to correct / retire or an intended figure (e.g. an
-- opening stock keyed in as production) that should RAISE the ceiling instead.
--
-- RUN THIS BEFORE `db:migrate` applies 00106, and clear what it lists first.
-- The migration's CHECK is NOT VALID, so it does not reject the existing rows,
-- but it does refuse ANY UPDATE of a live row over a ceiling (a sync_version
-- bump, a sweep job...) except the one that soft-deletes it. Order: list here ->
-- correct / retire each row (or raise the ceiling) -> migrate -> optionally
-- `ALTER TABLE ... VALIDATE CONSTRAINT <name>` once this list is empty.
--
-- It changes nothing and selects no personal data: ids, counts, dates and the
-- machine/parcel ids only (no names, phones, e-mails, PINs).
--
-- Run against production (by the operator, not by an agent):
--     psql "$DATABASE_URL" -X -f scripts/remediation/2026-12-09/list-quantity-outliers.sql
--
-- The ceilings below MUST match the validation package and the migration.

\set max_fuel_liters      3000
\set max_bales_per_load   2000
\set max_bales_per_prod   5000

\echo '== fuel_logs above :max_fuel_liters L (live rows) =='
SELECT id, machine_id, logged_at, quantity_liters
  FROM fuel_logs
 WHERE deleted_at IS NULL
   AND quantity_liters > :max_fuel_liters
 ORDER BY quantity_liters DESC
 LIMIT 200;

\echo '== bale_loads above :max_bales_per_load bales (live rows) =='
SELECT id, trip_id, parcel_id, loaded_at, bale_count
  FROM bale_loads
 WHERE deleted_at IS NULL
   AND bale_count > :max_bales_per_load
 ORDER BY bale_count DESC
 LIMIT 200;

\echo '== bale_productions above :max_bales_per_prod bales (live rows) =='
SELECT id, parcel_id, baler_id, production_date, bale_count
  FROM bale_productions
 WHERE deleted_at IS NULL
   AND bale_count > :max_bales_per_prod
 ORDER BY bale_count DESC
 LIMIT 200;

\echo '== summary: how many live rows each ceiling would flag =='
SELECT 'fuel_logs'        AS tbl, COUNT(*) AS rows_over_cap, COALESCE(SUM(quantity_liters), 0) AS total_over_cap
  FROM fuel_logs WHERE deleted_at IS NULL AND quantity_liters > :max_fuel_liters
UNION ALL
SELECT 'bale_loads',        COUNT(*), COALESCE(SUM(bale_count), 0)
  FROM bale_loads WHERE deleted_at IS NULL AND bale_count > :max_bales_per_load
UNION ALL
SELECT 'bale_productions',  COUNT(*), COALESCE(SUM(bale_count), 0)
  FROM bale_productions WHERE deleted_at IS NULL AND bale_count > :max_bales_per_prod;

\echo '== context: the largest legitimate-looking values just UNDER each ceiling =='
\echo '   (if these are close to the cap, the cap is too tight)'
SELECT 'fuel_logs' AS tbl, MAX(quantity_liters) AS max_under_cap
  FROM fuel_logs WHERE deleted_at IS NULL AND quantity_liters <= :max_fuel_liters
UNION ALL
SELECT 'bale_loads', MAX(bale_count)
  FROM bale_loads WHERE deleted_at IS NULL AND bale_count <= :max_bales_per_load
UNION ALL
SELECT 'bale_productions', MAX(bale_count)
  FROM bale_productions WHERE deleted_at IS NULL AND bale_count <= :max_bales_per_prod;
