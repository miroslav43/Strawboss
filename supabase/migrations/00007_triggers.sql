-- 00007_triggers.sql
-- Auto-update timestamps and audit logging triggers.

-- ============================================================
-- set_updated_at() — auto-update updated_at on every UPDATE
-- ============================================================
CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Apply to all mutable tables
CREATE TRIGGER trg_users_updated_at
  BEFORE UPDATE ON users
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TRIGGER trg_parcels_updated_at
  BEFORE UPDATE ON parcels
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TRIGGER trg_machines_updated_at
  BEFORE UPDATE ON machines
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TRIGGER trg_delivery_destinations_updated_at
  BEFORE UPDATE ON delivery_destinations
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TRIGGER trg_task_assignments_updated_at
  BEFORE UPDATE ON task_assignments
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TRIGGER trg_trips_updated_at
  BEFORE UPDATE ON trips
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TRIGGER trg_bale_loads_updated_at
  BEFORE UPDATE ON bale_loads
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TRIGGER trg_bale_productions_updated_at
  BEFORE UPDATE ON bale_productions
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TRIGGER trg_fuel_logs_updated_at
  BEFORE UPDATE ON fuel_logs
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TRIGGER trg_consumable_logs_updated_at
  BEFORE UPDATE ON consumable_logs
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TRIGGER trg_documents_updated_at
  BEFORE UPDATE ON documents
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TRIGGER trg_alerts_updated_at
  BEFORE UPDATE ON alerts
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ============================================================
-- audit_trigger_func() + trg_{trips,bale_loads,fuel_logs,task_assignments}_audit
-- were defined here originally. REMOVED at the source (Val 1 / D1, 2026-12-09):
--   * the function copied whole rows — users.pin / password_hash,
--     trips.public_sign_token — into audit_logs (F12). The only definition now
--     lives in 00023 and is the redacting one (identical to 00102 section 1);
--   * the four trg_*_audit triggers duplicated `audit_trigger` (00023), so
--     every write on those tables was audited twice. 00102 section 8b drops
--     them on existing databases.
-- Nothing between this file and 00023 references either object.
-- ============================================================
