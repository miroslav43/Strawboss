-- CHECK constraints to prevent invalid generated column values
DO $$ BEGIN
  ALTER TABLE trips ADD CONSTRAINT chk_weights_positive
    CHECK (gross_weight_kg IS NULL OR gross_weight_kg > 0);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE trips ADD CONSTRAINT chk_tare_positive
    CHECK (tare_weight_kg IS NULL OR tare_weight_kg > 0);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE trips ADD CONSTRAINT chk_net_weight_sane
    CHECK (gross_weight_kg IS NULL OR tare_weight_kg IS NULL OR gross_weight_kg >= tare_weight_kg);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE trips ADD CONSTRAINT chk_odometer_order
    CHECK (arrival_odometer_km IS NULL OR departure_odometer_km IS NULL OR arrival_odometer_km >= departure_odometer_km);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- Extend audit trigger to cover DELETE operations.
-- Val 1 / D1 (2026-12-09): this body is the REDACTING version, byte-identical to
-- 00102 section 1 (keep them in sync). The previous body copied whole rows —
-- users.pin / password_hash, trips.public_sign_token — into audit_logs (F12),
-- and since this file is re-run by every `db:migrate` it re-armed the leak until
-- 00102 ran again. Now a re-run is a no-op for the function.
--   * pin / password_hash / public_sign_token are stripped from old_values,
--     new_values and changed_fields;
--   * an UPDATE touching only last_seen_at / updated_at / sync_version is not
--     logged (presence pings, F58);
--   * NULLIF on app.user_id so a reset custom GUC ('') cannot raise.
CREATE OR REPLACE FUNCTION public.audit_trigger_func()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  -- Credentials / secrets that must never reach the audit trail (F12).
  c_redact  CONSTANT text[] := ARRAY['pin', 'password_hash', 'public_sign_token'];
  -- Bookkeeping columns: an UPDATE touching only these is noise (F58).
  c_noise   CONSTANT text[] := ARRAY['last_seen_at', 'updated_at', 'sync_version'];
  v_old     jsonb;
  v_new     jsonb;
  v_changed text[];
  v_user    uuid := NULLIF(current_setting('app.user_id', true), '')::uuid;
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO public.audit_logs (table_name, record_id, operation, new_values, user_id, created_at)
    VALUES (TG_TABLE_NAME, NEW.id, 'insert', to_jsonb(NEW) - c_redact, v_user, NOW());
    RETURN NEW;
  ELSIF TG_OP = 'UPDATE' THEN
    v_old := to_jsonb(OLD);
    v_new := to_jsonb(NEW);
    v_changed := ARRAY(
      SELECT n.key
      FROM jsonb_each(v_new) AS n(key, value)
      WHERE n.value IS DISTINCT FROM v_old -> n.key
    );
    -- Empty set (true no-op) is contained in anything -> skipped as well.
    IF v_changed <@ c_noise THEN
      RETURN NEW;
    END IF;
    INSERT INTO public.audit_logs (table_name, record_id, operation, old_values, new_values,
                                   changed_fields, user_id, created_at)
    VALUES (TG_TABLE_NAME, NEW.id, 'update', v_old - c_redact, v_new - c_redact,
            ARRAY(SELECT u.f FROM unnest(v_changed) WITH ORDINALITY AS u(f, ord)
                  WHERE u.f <> ALL (c_redact) ORDER BY u.ord),
            v_user, NOW());
    RETURN NEW;
  ELSIF TG_OP = 'DELETE' THEN
    INSERT INTO public.audit_logs (table_name, record_id, operation, old_values, user_id, created_at)
    VALUES (TG_TABLE_NAME, OLD.id, 'delete', to_jsonb(OLD) - c_redact, v_user, NOW());
    RETURN OLD;
  END IF;
  RETURN NULL;
END;
$$;

-- Re-create triggers with DELETE support
DO $$
DECLARE
  t TEXT;
BEGIN
  FOR t IN SELECT unnest(ARRAY['trips', 'bale_loads', 'bale_productions', 'fuel_logs',
    'consumable_logs', 'machines', 'parcels', 'task_assignments', 'users',
    'delivery_destinations', 'documents'])
  LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS audit_trigger ON %I', t);
    EXECUTE format('CREATE TRIGGER audit_trigger AFTER INSERT OR UPDATE OR DELETE ON %I
      FOR EACH ROW EXECUTE FUNCTION audit_trigger_func()', t);
  END LOOP;
END $$;
