-- 00103_accuracy_m_precision.sql
-- F16 — finish what 00095 started: widen machine_last_positions.accuracy_m to
-- NUMERIC(9,2), the type of its source column.
--
-- 00095 widened machine_location_events.accuracy_m from NUMERIC(6,2) to
-- NUMERIC(9,2) but missed the mirror table created in 00081: the AFTER INSERT
-- trigger trg_mle_last_position (upsert_machine_last_position) copies
-- NEW.accuracy_m verbatim into machine_last_positions.accuracy_m, still
-- NUMERIC(6,2). The backend clamps accuracy to 9 999 999.99 (clampAccuracyM,
-- gps-noise.ts), so any fix >= 10 000 m passes the clamp and the source column,
-- then overflows in the trigger — failing the whole 30-report batch INSERT
-- (26 x "numeric field overflow" on 2026-12-07, one phone, ~30 min of GPS lost).
--
-- heading_deg NUMERIC(5,2) and speed_ms NUMERIC(6,2) are identical in both
-- tables, so they cannot overflow in the mirror; accuracy_m is the only
-- mismatch. The loop below nevertheless widens EVERY `accuracy_m` column in
-- public that is still narrower than NUMERIC(9,2), so a future mirror cannot
-- repeat the mistake silently.
--
-- Widening NUMERIC precision with an unchanged scale is metadata-only (no table
-- rewrite); the ALTER still needs a brief ACCESS EXCLUSIVE lock on a table the
-- GPS ingest writes constantly, hence lock_timeout — if it times out, re-run.
--
-- IDEMPOTENCY: the ALTER only runs while a column is narrower than 9 digits;
-- re-running is a no-op. APPLY: psql -X -v ON_ERROR_STOP=1 --single-transaction -f
SET lock_timeout = '3s';

DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT c.table_name, c.numeric_precision, c.numeric_scale
    FROM information_schema.columns c
    WHERE c.table_schema = 'public'
      AND c.column_name = 'accuracy_m'
      AND c.data_type = 'numeric'
      AND c.numeric_precision IS NOT NULL
      AND c.numeric_precision < 9
      AND c.numeric_scale = 2
  LOOP
    RAISE NOTICE '00103: widening public.%.accuracy_m NUMERIC(%,%) -> NUMERIC(9,2)',
      r.table_name, r.numeric_precision, r.numeric_scale;
    EXECUTE format('ALTER TABLE public.%I ALTER COLUMN accuracy_m TYPE NUMERIC(9, 2)', r.table_name);
  END LOOP;
END $$;

-- Self-check: the mirror must now accept everything the source accepts.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'machine_last_positions'
      AND column_name = 'accuracy_m'
      AND (numeric_precision < 9 OR numeric_scale <> 2)
  ) THEN
    RAISE EXCEPTION '00103: machine_last_positions.accuracy_m is still narrower than NUMERIC(9,2)';
  END IF;
END $$;

COMMENT ON COLUMN machine_last_positions.accuracy_m IS
  'Mirror of machine_location_events.accuracy_m (metres). Must keep the SAME type '
  'as the source: trg_mle_last_position copies it verbatim, so a narrower mirror '
  'turns an accepted fix into a numeric overflow that fails the whole GPS batch '
  '(00103, F16).';
