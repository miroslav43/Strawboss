-- 00105_devices_uuid_partial_unique.sql
-- F29: let a soft-deleted device re-register.
--
-- PROBLEM: 00055 declared `device_uuid TEXT NOT NULL UNIQUE` -- a FULL unique
-- constraint. A super-admin "deletes" a device by soft-delete (deleted_at set), which is
-- the documented way to make a phone start over. But the phone keeps its SecureStore
-- device_uuid, so its next check-in looks the uuid up (the lookup filters
-- `deleted_at IS NULL`), finds nothing, and INSERTs a registration row -- which collides
-- with the soft-deleted row on the full UNIQUE: a 500 on every check-in, forever.
--
-- FIX: uniqueness only has to hold among LIVE rows. The backend (FleetService, F29) now
-- also revives the soft-deleted row at registration instead of leaving two rows behind,
-- but the index is what makes "at most one live row per device_uuid" a database fact.
--
-- ORDER MATTERS: the partial index is created FIRST, so the table is never without a
-- uniqueness guarantee between the two statements. Only then is the old full constraint
-- dropped.
--
-- IDEMPOTENCY: scripts/db-migrate re-runs every file each time, in its own
-- `psql --single-transaction` WITHOUT ON_ERROR_STOP (an error rolls the whole file back
-- yet prints "ok"), so every statement below is re-runnable. Confirm by hand after a
-- deploy:   \d devices   -- expect uq_devices_device_uuid_active, no devices_device_uuid_key
--
-- DATA RISK: none for the CREATE -- the old full constraint already guaranteed that no
-- two rows (live or not) share a device_uuid, so the partial index cannot fail on
-- existing data.
SET lock_timeout = '3s';

CREATE UNIQUE INDEX IF NOT EXISTS uq_devices_device_uuid_active
  ON devices (device_uuid)
  WHERE deleted_at IS NULL;

-- Drop the old FULL unique constraint on exactly (device_uuid). Looked up in pg_constraint
-- rather than by name: the inline UNIQUE of 00055 got the default name
-- `devices_device_uuid_key`, but a restored/renamed database might not have it.
DO $$
DECLARE
  con RECORD;
BEGIN
  FOR con IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = current_schema()
      AND t.relname = 'devices'
      AND c.contype = 'u'
      AND array_length(c.conkey, 1) = 1
      AND (
        SELECT a.attname
        FROM pg_attribute a
        WHERE a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
      ) = 'device_uuid'
  LOOP
    EXECUTE format('ALTER TABLE devices DROP CONSTRAINT %I', con.conname);
  END LOOP;
EXCEPTION
  WHEN insufficient_privilege OR undefined_object THEN
    -- Not the table owner / constraint already gone: leave the full constraint in place.
    -- The partial index above still exists; the backend revive path (F29) covers the
    -- soft-deleted case either way.
    RAISE NOTICE '00105: could not drop the full devices(device_uuid) constraint, skipped';
END
$$;
