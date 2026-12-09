-- scripts/remediation/2026-12-09/rollback-00102.sql
-- Rollback de URGENȚĂ pentru 00102_security_lockdown.sql — reface grant-urile
-- de dinainte (snapshot-acl.out, 2026-12-09) și scoate trigger-ul de gardă.
--
-- !!! Re-deschide F11/F12 prin Data API (anon/authenticated primesc din nou ALL
-- pe users, inclusiv pin, și pe audit_logs). Folosește-l doar dacă ceva s-a
-- stricat și nu se poate repara țintit. De obicei e suficient un GRANT țintit,
-- de exemplu pentru Realtime:
--     GRANT SELECT (<coloana>) ON public.users TO authenticated;
-- (mesajul „permission denied for table X" din logul Realtime spune ce lipsește).
--
-- RULARE:
--   psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 --single-transaction \
--        -f scripts/remediation/2026-12-09/rollback-00102.sql
-- Opțiuni (variabile psql):
--   -v keep_guard=1        păstrează trigger-ul de gardă pe users (recomandat:
--                          nu poate strica Realtime, doar blochează escaladarea)
--   -v restore_policies=1  reface ȘI politicile vechi, NESCOPATE pe organizație
--                          (admin_all_ge, admin_tokens, admin_read_audit_logs,
--                          admin_all_sync_idempotency, admin_all_farmtrack_events
--                          și cele 4 politici driver/loader/baler pe machines /
--                          delivery_destinations) — practic niciodată necesar
--   -v force=1             rulează chiar dacă 00104 e deja aplicată (user_role()
--                          funcțional => politicile sunt armate => rollback-ul
--                          ar face F11 exploatabil imediat)
--
-- CE NU SE REFACE, intenționat:
--   * audit_trigger_func veche (copia PIN-urile în audit_logs);
--   * triggerele legacy trg_*_audit (dublau auditul);
--   * trip_courses security_invoker (inofensiv, vederea nu e folosită);
--   * grant-urile EXECUTE pentru service_role adăugate de 00102 (service_role
--     le avea oricum prin PUBLIC / default ACL);
--   * grant-urile SELECT pe coloane date de 00102 lui authenticated (users,
--     parcels și — fără coloanele „secrete" — trips/alte tabele Realtime):
--     snapshot-ul avea ALL la nivel de tabel, pe care §1 îl reface; un grant de
--     tabel acoperă toate coloanele, deci cele pe coloane rămân doar redundante
--     (inclusiv trips.public_sign_token redevine citibil — parte din rollback).
-- Secvențele nu apar în snapshot: grant-urile lor sunt refăcute după default ACL
-- live al lui postgres (rwU = USAGE, SELECT, UPDATE).
-- ATENȚIE: migrațiile vechi au fost și ele corectate la sursă (00007, 00008,
-- 00013, 00022, 00023, 00038, 00043, 00052) — un `db:migrate` complet după
-- acest rollback NU reface starea veche, ci re-aplică 00102 (și o închide la loc).
\set ON_ERROR_STOP 1
\if :{?keep_guard}
\else
  \set keep_guard 0
\endif
\if :{?restore_policies}
\else
  \set restore_policies 0
\endif

SET lock_timeout = '3s';

-- ============================================================
-- 0. Gardă: nu face rollback peste 00104 fără -v force=1.
-- ============================================================
\if :{?force}
  \echo '!!! force=1: se sare verificarea stării 00104'
\else
DO $$
DECLARE
  v_works boolean;
BEGIN
  PERFORM set_config('request.jwt.claims', '{"app_metadata":{"role":"admin"}}', true);
  BEGIN
    PERFORM public.user_role();
    v_works := true;
  EXCEPTION WHEN OTHERS THEN
    v_works := false;
  END;
  PERFORM set_config('request.jwt.claims', '', true);
  IF v_works THEN
    RAISE EXCEPTION 'rollback-00102 refuzat: user_role() funcționează (00104 e aplicată), deci politicile RLS sunt armate — refacerea grant-urilor ar face escaladarea F11 imediat exploatabilă. Repară țintit sau rulează cu -v force=1.';
  END IF;
END $$;
\endif

-- ============================================================
-- 1. Tabele/vederi: ALL pentru anon + authenticated, exact lista din snapshot
--    (59 de relații, ambele roluri DELETE,INSERT,REFERENCES,SELECT,TRIGGER,
--    TRUNCATE,UPDATE; default ACL live = arwdDxtm, deci și MAINTAIN).
-- ============================================================
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'alerts', 'app_releases', 'app_settings', 'audit_logs', 'bale_loads',
    'bale_productions', 'beneficiaries', 'beneficiary_contacts', 'beneficiary_drivers',
    'beneficiary_order_settings', 'beneficiary_trucks', 'consumable_logs',
    'delivery_destinations', 'device_ota_status', 'device_push_tokens',
    'device_remote_commands', 'devices', 'documents', 'farms', 'farmtrack_events',
    'fuel_logs', 'geocode_cache', 'geofence_events', 'geography_columns',
    'geometry_columns', 'machine_last_positions', 'machine_location_events',
    'machines', 'meteo_alert_notifications', 'meteo_alerts', 'meteo_bale_fingerprints',
    'meteo_cell_history', 'meteo_climate_daily', 'meteo_climate_normals',
    'meteo_forecast_latest', 'meteo_harvest_events', 'meteo_moisture_readings',
    'meteo_org_settings', 'meteo_straw_latest', 'meteo_straw_snapshots',
    'organization_feature_changes', 'organization_seasons', 'organizations',
    'ota_deployments', 'outbound_messages', 'parcel_bale_adjustments',
    'parcel_daily_status', 'parcel_season_snapshots', 'parcels',
    'season_opening_balances', 'spatial_ref_sys', 'sync_idempotency',
    'task_assignments', 'transporter_beneficiaries', 'trip_courses', 'trip_requests',
    'trips', 'user_sessions', 'users']
  LOOP
    IF to_regclass(format('public.%I', t)) IS NULL THEN
      RAISE NOTICE 'rollback: public.% nu există — sărit', t;
      CONTINUE;
    END IF;
    BEGIN
      EXECUTE format('GRANT ALL ON TABLE public.%I TO anon, authenticated', t);
    EXCEPTION WHEN insufficient_privilege THEN
      -- PostGIS (supabase_admin): 00102 nu le-a putut modifica oricum.
      RAISE NOTICE 'rollback: GRANT pe public.% refuzat (nu e al nostru): %', t, SQLERRM;
    END;
  END LOOP;
END $$;

-- ============================================================
-- 2. Secvențe (din default ACL: rwU).
-- ============================================================
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT c.oid::regclass AS rel
    FROM pg_class c
    WHERE c.relnamespace = 'public'::regnamespace
      AND c.relkind = 'S'
      AND pg_has_role(current_user, c.relowner, 'USAGE')
  LOOP
    EXECUTE format('GRANT USAGE, SELECT, UPDATE ON SEQUENCE %s TO anon, authenticated', r.rel);
  END LOOP;
END $$;

-- ============================================================
-- 3. Funcții: EXECUTE pentru PUBLIC, anon, authenticated — exact cele 16 din
--    snapshot. custom_access_token_hook NU e în listă (avea doar
--    supabase_auth_admin) și rămâne așa.
-- ============================================================
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT p.oid::regprocedure AS fn
    FROM pg_proc p
    WHERE p.pronamespace = 'public'::regnamespace
      AND p.proname = ANY (ARRAY[
        'audit_trigger_func', 'delivery_destinations_propagate_to_trips',
        'farms_detach_parcels_on_delete', 'farms_propagate_name_to_parcels',
        'harvest_status_rank', 'is_admin', 'meteo_bale_fingerprints_immutable',
        'parcels_set_farm_name', 'prevent_harvest_status_downgrade', 'rls_auto_enable',
        'set_sync_version', 'set_updated_at', 'upsert_machine_last_position',
        'user_id', 'user_org_id', 'user_role'])
      AND pg_has_role(current_user, p.proowner, 'USAGE')
  LOOP
    EXECUTE format('GRANT EXECUTE ON ROUTINE %s TO PUBLIC, anon, authenticated', r.fn);
  END LOOP;
END $$;

-- ============================================================
-- 4. Default privileges (snapshot: postgres în public =
--    anon/authenticated arwdDxtm pe tabele, rwU pe secvențe, X pe funcții).
-- ============================================================
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON TABLES    TO anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated;
-- Default-ul GLOBAL (fără IN SCHEMA) revocat de 00102 §3d: înapoi la cel
-- implicit (EXECUTE pentru PUBLIC) — Postgres șterge rândul din pg_default_acl
-- când ACL-ul redevine cel implicit. REVOKE ... FROM PUBLIC din 00102 §3a/3b pe
-- tabele/secvențe nu se reface: default ACL-ul din snapshot (r/S pentru
-- postgres în public) nu numește PUBLIC și nicio migrație nu face GRANT ... TO
-- PUBLIC, deci acele REVOKE n-au avut ce scoate. Snapshot-ul nu avea nici rând
-- global (namespace 0) pentru postgres — exact starea refăcută de linia de jos.
ALTER DEFAULT PRIVILEGES FOR ROLE postgres GRANT EXECUTE ON FUNCTIONS TO PUBLIC;

DO $$
BEGIN
  ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public GRANT ALL ON TABLES    TO anon, authenticated;
  ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated;
  ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated;
EXCEPTION WHEN insufficient_privilege OR undefined_object THEN
  RAISE NOTICE 'rollback: default privileges ale supabase_admin neatinse (00102 nu le-a putut schimba nici el)';
END $$;

-- ============================================================
-- 5. Trigger-ul de gardă pe users (sărit cu -v keep_guard=1).
-- ============================================================
\if :keep_guard
  \echo 'keep_guard=1: trg_users_guard_privileged rămâne activ'
\else
DROP TRIGGER IF EXISTS trg_users_guard_privileged ON public.users;
DROP FUNCTION IF EXISTS public.users_guard_privileged_columns();
\endif

-- ============================================================
-- 6. Politici vechi (doar cu -v restore_policies=1) — textul exact din
--    snapshot-acl.out.
-- ============================================================
\if :restore_policies
DROP POLICY IF EXISTS admin_org_geofence_events ON public.geofence_events;
DROP POLICY IF EXISTS admin_all_ge ON public.geofence_events;
CREATE POLICY admin_all_ge ON public.geofence_events FOR ALL
  USING (EXISTS (SELECT 1 FROM public.users WHERE users.id = public.user_id() AND users.role = 'admin'::public.user_role))
  WITH CHECK (EXISTS (SELECT 1 FROM public.users WHERE users.id = public.user_id() AND users.role = 'admin'::public.user_role));

DROP POLICY IF EXISTS admin_org_device_push_tokens ON public.device_push_tokens;
DROP POLICY IF EXISTS admin_tokens ON public.device_push_tokens;
CREATE POLICY admin_tokens ON public.device_push_tokens FOR ALL
  USING (EXISTS (SELECT 1 FROM public.users WHERE users.id = public.user_id() AND users.role = 'admin'::public.user_role))
  WITH CHECK (EXISTS (SELECT 1 FROM public.users WHERE users.id = public.user_id() AND users.role = 'admin'::public.user_role));

DROP POLICY IF EXISTS admin_read_audit_logs ON public.audit_logs;
CREATE POLICY admin_read_audit_logs ON public.audit_logs FOR SELECT
  USING (public.user_role() = 'admin'::public.user_role_old);

DROP POLICY IF EXISTS admin_all_sync_idempotency ON public.sync_idempotency;
CREATE POLICY admin_all_sync_idempotency ON public.sync_idempotency FOR ALL
  USING (public.user_role() = 'admin'::public.user_role_old)
  WITH CHECK (public.user_role() = 'admin'::public.user_role_old);

DROP POLICY IF EXISTS admin_all_farmtrack_events ON public.farmtrack_events;
CREATE POLICY admin_all_farmtrack_events ON public.farmtrack_events FOR ALL
  USING (public.user_role() = 'admin'::public.user_role_old)
  WITH CHECK (public.user_role() = 'admin'::public.user_role_old);

DROP POLICY IF EXISTS driver_read_machines ON public.machines;
CREATE POLICY driver_read_machines ON public.machines FOR SELECT
  USING (public.user_role() = 'driver'::public.user_role_old);

DROP POLICY IF EXISTS loader_op_read_machines ON public.machines;
CREATE POLICY loader_op_read_machines ON public.machines FOR SELECT
  USING (public.user_role() = 'loader_operator'::public.user_role_old);

DROP POLICY IF EXISTS baler_op_read_machines ON public.machines;
CREATE POLICY baler_op_read_machines ON public.machines FOR SELECT
  USING (public.user_role() = 'baler_operator'::public.user_role_old);

DROP POLICY IF EXISTS driver_read_delivery_dest ON public.delivery_destinations;
CREATE POLICY driver_read_delivery_dest ON public.delivery_destinations FOR SELECT
  USING (public.user_role() = 'driver'::public.user_role_old);
\else
  \echo 'restore_policies=0: politicile scopate din 00102 rămân (recomandat)'
\endif

-- ============================================================
-- 7. Control: anon/authenticated au din nou acces (așteptat după rollback).
-- ============================================================
SELECT 'users: authenticated SELECT/UPDATE' AS control,
       has_table_privilege('authenticated', 'public.users', 'SELECT')
       AND has_table_privilege('authenticated', 'public.users', 'UPDATE') AS restaurat
UNION ALL
SELECT 'trips: anon SELECT', has_table_privilege('anon', 'public.trips', 'SELECT')
UNION ALL
SELECT 'user_role(): EXECUTE PUBLIC', has_function_privilege('anon', 'public.user_role()', 'EXECUTE')
UNION ALL
SELECT 'trg_users_guard_privileged absent',
       NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.users'::regclass
                   AND tgname = 'trg_users_guard_privileged');
