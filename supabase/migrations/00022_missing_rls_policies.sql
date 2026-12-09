-- RE-RUN SAFETY (Val 1 / D1, 2026-12-09): scripts/05-db.sh re-runs every file
-- on each `db:migrate`. This file used to DROP + CREATE the policies below on
-- every run, i.e. it re-opened, until 00052 / 00102 ran again a few seconds
-- later:
--   * read_farms / read_all_pds  USING (true)            -> every org's rows;
--   * admin_all_farms / admin_all_pds / admin_all_ge / admin_tokens -> any admin,
--     any org (they check users.role directly, so they WORK even while
--     public.user_role() is broken).
-- They are now created ONLY on the very first run (fresh database). Afterwards
-- 00052 owns farms / parcel_daily_status (org-scoped, same policy names) and
-- 00102 owns geofence_events / device_push_tokens (admin_org_* replacements).
-- Policies 00102 does not tighten (read_own_ge, own_tokens, driver_update_trips)
-- keep their original DROP + CREATE.

-- farms
ALTER TABLE farms ENABLE ROW LEVEL SECURITY;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies
                 WHERE schemaname = 'public' AND tablename = 'farms' AND policyname = 'admin_all_farms') THEN
    CREATE POLICY admin_all_farms ON farms FOR ALL USING (
      EXISTS (SELECT 1 FROM users WHERE id = public.user_id() AND role = 'admin')
    ) WITH CHECK (
      EXISTS (SELECT 1 FROM users WHERE id = public.user_id() AND role = 'admin')
    );
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies
                 WHERE schemaname = 'public' AND tablename = 'farms' AND policyname = 'read_farms') THEN
    CREATE POLICY read_farms ON farms FOR SELECT USING (true);
  END IF;
END $$;

-- parcel_daily_status
ALTER TABLE parcel_daily_status ENABLE ROW LEVEL SECURITY;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies
                 WHERE schemaname = 'public' AND tablename = 'parcel_daily_status' AND policyname = 'admin_all_pds') THEN
    CREATE POLICY admin_all_pds ON parcel_daily_status FOR ALL USING (
      EXISTS (SELECT 1 FROM users WHERE id = public.user_id() AND role = 'admin')
    ) WITH CHECK (
      EXISTS (SELECT 1 FROM users WHERE id = public.user_id() AND role = 'admin')
    );
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies
                 WHERE schemaname = 'public' AND tablename = 'parcel_daily_status' AND policyname = 'read_all_pds') THEN
    CREATE POLICY read_all_pds ON parcel_daily_status FOR SELECT USING (true);
  END IF;
END $$;

-- geofence_events (admin policy replaced by admin_org_geofence_events in 00102)
ALTER TABLE geofence_events ENABLE ROW LEVEL SECURITY;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies
                 WHERE schemaname = 'public' AND tablename = 'geofence_events'
                   AND policyname IN ('admin_all_ge', 'admin_org_geofence_events')) THEN
    CREATE POLICY admin_all_ge ON geofence_events FOR ALL USING (
      EXISTS (SELECT 1 FROM users WHERE id = public.user_id() AND role = 'admin')
    ) WITH CHECK (
      EXISTS (SELECT 1 FROM users WHERE id = public.user_id() AND role = 'admin')
    );
  END IF;
END $$;
DROP POLICY IF EXISTS read_own_ge ON geofence_events;
CREATE POLICY read_own_ge ON geofence_events FOR SELECT USING (
  machine_id IN (SELECT assigned_machine_id FROM users WHERE id = public.user_id())
);

-- device_push_tokens (admin policy replaced by admin_org_device_push_tokens in 00102)
ALTER TABLE device_push_tokens ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS own_tokens ON device_push_tokens;
CREATE POLICY own_tokens ON device_push_tokens FOR ALL USING (user_id = public.user_id()) WITH CHECK (user_id = public.user_id());
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies
                 WHERE schemaname = 'public' AND tablename = 'device_push_tokens'
                   AND policyname IN ('admin_tokens', 'admin_org_device_push_tokens')) THEN
    CREATE POLICY admin_tokens ON device_push_tokens FOR ALL USING (
      EXISTS (SELECT 1 FROM users WHERE id = public.user_id() AND role = 'admin')
    ) WITH CHECK (
      EXISTS (SELECT 1 FROM users WHERE id = public.user_id() AND role = 'admin')
    );
  END IF;
END $$;

-- Fix driver RLS for 'loaded' status
DROP POLICY IF EXISTS driver_update_trips ON trips;
CREATE POLICY driver_update_trips ON trips FOR UPDATE
  USING (driver_id = public.user_id() AND status IN ('loaded', 'in_transit', 'arrived', 'delivering', 'delivered'))
  WITH CHECK (driver_id = public.user_id());
