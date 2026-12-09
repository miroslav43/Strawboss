-- 00102_security_lockdown.sql
-- Val 1 / D1 — closes F11 (tenant admin -> platform super_admin via the Data
-- API), F12 (plaintext PINs / CMR sign tokens readable in audit_logs), N05
-- (spatial_ref_sys + trip_courses exposed) and part of F58 (audit_logs growth).
--
-- WHY: the Supabase defaults gave `anon` and `authenticated` ALL privileges on
-- every table/sequence/function in `public` (default ACL of `postgres`), so the
-- only barrier between the public anon key and the data was RLS. Nothing in this
-- product uses PostgREST (the backend talks to Postgres as `postgres`, BYPASSRLS,
-- and admin-web only uses supabase-js for Auth + Realtime), so the grants are
-- pure attack surface:
--   * F11: `admin_all_users` (FOR ALL, org-scoped) + UPDATE grant on users.role
--     let a tenant admin set his own role to 'super_admin'; the token hook then
--     copies it into the JWT and the backend trusts it.
--   * F12: audit_trigger_func copies whole rows (pin, password_hash,
--     public_sign_token) into audit_logs, which `authenticated` could SELECT.
-- A runtime accident currently masks both (public.user_role() throws "return
-- type mismatch" on every call, see 00104) — this file removes the exposure
-- for real, BEFORE 00104 repairs user_role() and re-arms every policy.
--
-- WHAT (all of it re-asserted on every run):
--   1. audit_trigger_func: redacts the VALUES of pin / password_hash /
--      public_sign_token (names stay in changed_fields) and skips UPDATEs that
--      only touch bookkeeping columns (presence pings).
--   2. users guard trigger: role / organization_id / pin / password_hash (and
--      any 'super_admin' row) can only be written by postgres / supabase_admin /
--      service_role / supabase_auth_admin — closes F11 even if a grant reappears.
--   3. REVOKE ALL on every table/view/sequence/function we own in public from
--      PUBLIC + anon + authenticated; default privileges of `postgres` in
--      public no longer hand them out to new objects, and (globally) new
--      functions of `postgres` no longer get EXECUTE for PUBLIC.
--   4. Minimal re-GRANT for Realtime (apps/admin-web/src/lib/realtime.tsx):
--      SELECT on the 9 subscribed tables — column-level, without the
--      secret-like columns, on any of them that has one (trips:
--      public_sign_token) — column-level SELECT on exactly the users/parcels
--      columns their policies sub-query (never pin/password_hash), EXECUTE on
--      the policy helpers.
--   5. custom_access_token_hook: EXECUTE only for supabase_auth_admin.
--   6. Policies: backend-only tables (audit_logs, sync_idempotency,
--      farmtrack_events) lose every policy (RLS stays ON = deny all);
--      geofence_events / device_push_tokens admin policies become org-scoped;
--      the cross-org non-admin read policies on machines / delivery_destinations
--      / parcels become org-scoped too. When any of this is still pending, the
--      13 touched tables are locked up front in one NOWAIT statement (7.0).
--   7. N05: trip_courses -> security_invoker + REVOKE; spatial_ref_sys best-effort.
--   8. Self-check: the transaction aborts if any grant outside the allow-list
--      survives, or if `authenticated` lost a privilege Realtime needs.
--
-- APPLY (Val 1), with retries on lock conflicts (55P03 / 40P01) — section 7.0
-- uses NOWAIT, so a busy moment fails fast and is simply retried:
--   scripts/remediation/2026-12-09/apply-migration-retry.sh supabase/migrations/00102_security_lockdown.sql
-- (= psql -X -v ON_ERROR_STOP=1 --single-transaction -f <this file>, in a loop).
-- Best at night: an autovacuum on audit_logs / users also blocks NOWAIT —
-- raise --tries if needed. Never during the audit purge.
-- Then run scripts/remediation/2026-12-09/verify-00102.sql.
-- Rollback (grants + guard trigger): scripts/remediation/2026-12-09/rollback-00102.sql.
--
-- IDEMPOTENCY: the old scripts/05-db.sh re-ran every file on each `db:migrate`
-- (`psql --single-transaction` WITHOUT ON_ERROR_STOP: an error rolled the whole
-- file back yet printed "ok"); the ledger runner that replaces it applies each
-- file once. Either way every statement here is re-runnable, and the DDL on hot
-- tables (users, trips, audit_logs, machines …) is conditional so a re-run takes
-- no AccessExclusive lock when the state is already right.
-- OLDER FILES PATCHED AT THE SOURCE (same commit series) so that a full
-- db:migrate re-run never re-opens anything, not even for the seconds between
-- the old file and this one:
--   00007  no longer defines audit_trigger_func / the legacy trg_*_audit;
--   00008  no longer creates the audit_logs / sync_idempotency /
--          farmtrack_events policies (the file also aborts on re-run anyway);
--   00013, 00038  hook REVOKE also FROM anon, authenticated;
--   00022  cross-org policies created only on the first run (never re-created
--          once 00052 / this file replaced them);
--   00023  audit_trigger_func = the redacting body of section 1 (identical);
--   00043  trip_courses: CREATE OR REPLACE ... WITH (security_invoker = true)
--          + REVOKE (no drop, no default-grant window);
--   00052  user_org_id() = the 00104 definition (search_path pinned).
-- Keep section 1 and 00023 byte-identical when editing either.
--
-- RLS: no new tables. One new SECURITY INVOKER trigger function on users.
SET lock_timeout = '3s';

-- ============================================================
-- 0. Preconditions — this is a Supabase database with the API roles.
-- ============================================================
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon')
     OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    RAISE EXCEPTION '00102: roles anon/authenticated not found — not a Supabase database, refusing to run';
  END IF;
END $$;

-- ============================================================
-- 1. audit_trigger_func — redacted + presence-noise free (F12, F58).
--    Same columns and semantics as the last definition (00023:27-51); changes:
--      * the VALUES of pin / password_hash / public_sign_token are stripped
--        from old_values and new_values (they are credentials). Their NAMES
--        stay in changed_fields: "pin changed at T by U" is legitimate audit
--        information and not a secret (review D1-m3);
--      * an UPDATE whose changed columns are all bookkeeping (last_seen_at,
--        updated_at, sync_version) is not logged: that is the ~700k presence
--        pings on users.last_seen_at plus genuine no-op UPDATEs (set_updated_at
--        / set_sync_version always bump those two). A PIN-only change therefore
--        still leaves a row with 'pin' in changed_fields and no value;
--      * NULLIF on app.user_id so a reset custom GUC ('') cannot raise.
--    meteo.service.ts reads parcels rows (harvest_status) — unaffected.
--    SECURITY INVOKER (as live today); search_path pinned.
-- ============================================================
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
    -- Values redacted, field names kept (changed_fields is not secret).
    VALUES (TG_TABLE_NAME, NEW.id, 'update', v_old - c_redact, v_new - c_redact,
            v_changed, v_user, NOW());
    RETURN NEW;
  ELSIF TG_OP = 'DELETE' THEN
    INSERT INTO public.audit_logs (table_name, record_id, operation, old_values, user_id, created_at)
    VALUES (TG_TABLE_NAME, OLD.id, 'delete', to_jsonb(OLD) - c_redact, v_user, NOW());
    RETURN OLD;
  END IF;
  RETURN NULL;
END;
$$;

-- ============================================================
-- 2. users guard (F11, defense in depth — holds even if a grant reappears).
--    MUST stay SECURITY INVOKER: `current_user` has to be the role that runs the
--    DML. As SECURITY DEFINER it would always read 'postgres' and guard nothing.
--    The backend connects as postgres -> never affected. Supabase internals
--    (supabase_admin, supabase_auth_admin) and the service role are allowed.
--    password_hash is guarded with pin: both are credential material.
-- ============================================================
CREATE OR REPLACE FUNCTION public.users_guard_privileged_columns()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF current_user IN ('postgres', 'supabase_admin', 'service_role', 'supabase_auth_admin') THEN
    RETURN NEW;
  END IF;

  IF NEW.role::text = 'super_admin' THEN
    RAISE EXCEPTION 'users_guard: role super_admin can only be granted by the backend (current_user=%)', current_user
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF NEW.role::text      IS DISTINCT FROM OLD.role::text
    OR NEW.organization_id IS DISTINCT FROM OLD.organization_id
    OR NEW.pin             IS DISTINCT FROM OLD.pin
    OR NEW.password_hash   IS DISTINCT FROM OLD.password_hash THEN
      RAISE EXCEPTION 'users_guard: role/organization_id/pin/password_hash can only be changed by the backend (current_user=%)', current_user
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

-- ============================================================
-- 3. REVOKE everything we own in public from PUBLIC + anon + authenticated
--    (F11/F12/N05). PUBLIC holds nothing on our tables today (the default ACL
--    names the roles explicitly); revoking it closes the indirect path for good.
--    Objects owned by us: REVOKE is NOT guarded — a failure aborts the file.
--    Objects we do not own (PostGIS: spatial_ref_sys, geometry_columns,
--    geography_columns — owned by supabase_admin): best effort, WARNING if the
--    grant survives (postgres holds no grant option on them).
--    Functions: also FROM PUBLIC. PostGIS (extension members) is left untouched
--    on purpose — generated columns (coords) and every spatial query need it.
--    service_role gets an explicit EXECUTE back on our functions (it previously
--    had it via PUBLIC; parity), except the token hook.
--    Revoking EXECUTE is safe for trigger / event-trigger functions: Postgres
--    checks EXECUTE when the trigger is created, never when it fires.
-- ============================================================
DO $$
DECLARE
  r record;
  v_has_service_role boolean := EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role');
BEGIN
  -- 3a. tables, partitioned tables, views, materialized views, foreign tables
  FOR r IN
    SELECT c.oid,
           c.oid::regclass AS rel,
           pg_get_userbyid(c.relowner) AS owner,
           pg_has_role(current_user, c.relowner, 'USAGE') AS owned,
           EXISTS (SELECT 1 FROM pg_depend d
                   WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e') AS ext_member
    FROM pg_class c
    WHERE c.relnamespace = 'public'::regnamespace
      AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
    ORDER BY c.relname
  LOOP
    IF r.owned AND NOT r.ext_member THEN
      EXECUTE format('REVOKE ALL ON TABLE %s FROM PUBLIC, anon, authenticated', r.rel);
    ELSE
      BEGIN
        EXECUTE format('REVOKE ALL ON TABLE %s FROM PUBLIC, anon, authenticated', r.rel);
      EXCEPTION WHEN insufficient_privilege THEN
        RAISE WARNING '00102: REVOKE on % refused (owner %): %', r.rel, r.owner, SQLERRM;
      END;
      IF has_table_privilege('anon', r.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
         OR has_table_privilege('authenticated', r.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE') THEN
        RAISE WARNING '00102 (N05): % is owned by % and is STILL readable/writable by anon/authenticated — postgres cannot revoke grants it did not make. Mitigation: remove "public" from Data API -> Exposed schemas in the Supabase dashboard, or ask Supabase support to run the REVOKE as supabase_admin.',
          r.rel, r.owner;
      END IF;
    END IF;
  END LOOP;

  -- 3b. sequences (parcels_code_seq, sync_version_seq): only triggers running
  --     as the table writer (postgres) call nextval().
  FOR r IN
    SELECT c.oid::regclass AS rel,
           pg_get_userbyid(c.relowner) AS owner,
           pg_has_role(current_user, c.relowner, 'USAGE') AS owned,
           EXISTS (SELECT 1 FROM pg_depend d
                   WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e') AS ext_member
    FROM pg_class c
    WHERE c.relnamespace = 'public'::regnamespace
      AND c.relkind = 'S'
    ORDER BY c.relname
  LOOP
    IF r.owned AND NOT r.ext_member THEN
      EXECUTE format('REVOKE ALL ON SEQUENCE %s FROM PUBLIC, anon, authenticated', r.rel);
    ELSE
      BEGIN
        EXECUTE format('REVOKE ALL ON SEQUENCE %s FROM PUBLIC, anon, authenticated', r.rel);
      EXCEPTION WHEN insufficient_privilege THEN
        RAISE WARNING '00102: REVOKE on sequence % refused (owner %): %', r.rel, r.owner, SQLERRM;
      END;
    END IF;
  END LOOP;

  -- 3c. functions / procedures
  FOR r IN
    SELECT p.oid::regprocedure AS fn,
           p.proname,
           pg_get_userbyid(p.proowner) AS owner,
           pg_has_role(current_user, p.proowner, 'USAGE') AS owned,
           EXISTS (SELECT 1 FROM pg_depend d
                   WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e') AS ext_member
    FROM pg_proc p
    WHERE p.pronamespace = 'public'::regnamespace
      AND p.prokind IN ('f', 'p')
    ORDER BY p.proname
  LOOP
    CONTINUE WHEN r.ext_member;            -- PostGIS & co.: untouched
    IF NOT r.owned THEN
      RAISE WARNING '00102: function % is owned by % (not us) — left as is', r.fn, r.owner;
      CONTINUE;
    END IF;
    EXECUTE format('REVOKE ALL ON ROUTINE %s FROM PUBLIC, anon, authenticated', r.fn);
    IF v_has_service_role AND r.proname <> 'custom_access_token_hook' THEN
      EXECUTE format('GRANT EXECUTE ON ROUTINE %s TO service_role', r.fn);
    END IF;
  END LOOP;
END $$;

-- 3d. Default privileges: new objects created by postgres in public must not
--     hand anon/authenticated anything again (the live default ACL grants
--     arwdDxtm / rwU / X to both). Core — not guarded.
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON TABLES    FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM anon, authenticated;
-- Global (no IN SCHEMA, review D1-m1): the built-in default gives EXECUTE on
-- every new function to PUBLIC, and a per-schema entry can only ADD to the
-- global one — so without this every future (SECURITY DEFINER!) function of
-- postgres would again be callable by anon. Leaves a pg_default_acl row
-- (postgres, namespace 0, 'f') granting EXECUTE to the owner only; new
-- functions in public still get service_role from the per-schema entry. A
-- future RLS helper must be GRANTed to authenticated explicitly (fail-closed).
ALTER DEFAULT PRIVILEGES FOR ROLE postgres REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- supabase_admin has the same default ACL in public (affects objects created by
-- extension installs/upgrades). postgres is normally not allowed to change it.
DO $$
BEGIN
  ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public REVOKE ALL ON TABLES    FROM anon, authenticated;
  ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon, authenticated;
  ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM anon, authenticated;
EXCEPTION
  WHEN insufficient_privilege THEN
    RAISE NOTICE '00102: cannot change default privileges of supabase_admin (expected on Supabase) — objects it creates in public will still be granted to anon/authenticated.';
  WHEN undefined_object THEN
    RAISE NOTICE '00102: role supabase_admin does not exist — skipping its default privileges.';
END $$;

-- ============================================================
-- 4. Minimal re-GRANT for Realtime (postgres_changes in admin-web).
--    Realtime needs SELECT on the table (table-level, or per column — see
--    below) and the RLS policies are evaluated as `authenticated`. Any sub-query inside a
--    policy is permission-checked as the querying role, so the columns those
--    sub-queries touch need SELECT too (derived from pg_policies, snapshot
--    2026-12-09 + the policies created below):
--      users:   id, organization_id, role          trip_requests_transporter_read,
--                                                  admin_org_device_push_tokens
--               assigned_delivery_destination_id,  trips.depot_manager_read_trips,
--               deleted_at                         delivery_destinations.depot_manager_read_own_dest
--               assigned_machine_id                geofence_events.read_own_ge
--      parcels: id, organization_id                parcel_daily_status admin_all_pds / read_all_pds
--      machines (whole table, already a Realtime table): admin_org_geofence_events
--    NEVER users.pin / users.password_hash / email / phone. Rows stay filtered by
--    the users/parcels RLS policies (admin: own org only).
--
--    Secret-like columns on the 9 Realtime tables (a name token equal to
--    token / secret / pin / hash / key / password / passwd / salt / otp, e.g.
--    trips.public_sign_token = the CMR sign secret) are NEVER granted: such a
--    table gets column-level SELECT on all its OTHER columns instead of
--    table-level SELECT (table-level would cover every column). Realtime keeps
--    working: walrus (realtime.apply_rls) computes has_column_privilege() per
--    column and only emits the selectable ones, and its RLS probe
--    `select exists(select 1 from <table> where id = ...)` needs only `id`.
--    admin-web reads nothing but payload.new.id / payload.old.id.
--    The column list is rebuilt from pg_attribute on every run (section 3 has
--    just revoked table AND column privileges), so a column added later is
--    picked up by the next db:migrate — and a secret-like one stays out.
-- ============================================================
DO $$
DECLARE
  c_secret CONSTANT text := '(^|_)(token|secret|pin|hash|key|password|passwd|salt|otp)(_|$)';
  t        regclass;
  v_cols   text;
  v_hidden text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'public.trips', 'public.trip_requests', 'public.task_assignments', 'public.alerts',
    'public.parcel_daily_status', 'public.delivery_destinations', 'public.geofence_events',
    'public.machines', 'public.fuel_logs']::regclass[]
  LOOP
    SELECT string_agg(quote_ident(a.attname), ', ' ORDER BY a.attnum) FILTER (WHERE a.attname !~* c_secret),
           string_agg(a.attname::text, ', ' ORDER BY a.attnum)       FILTER (WHERE a.attname ~* c_secret)
      INTO v_cols, v_hidden
    FROM pg_attribute a
    WHERE a.attrelid = t AND a.attnum > 0 AND NOT a.attisdropped;

    IF v_hidden IS NULL THEN
      EXECUTE format('GRANT SELECT ON TABLE %s TO authenticated', t);
    ELSE
      EXECUTE format('GRANT SELECT (%s) ON TABLE %s TO authenticated', v_cols, t);
      RAISE NOTICE '00102: % -> column-level SELECT, withheld: %', t, v_hidden;
    END IF;
  END LOOP;
END $$;

GRANT SELECT (id, organization_id, role, deleted_at, assigned_machine_id, assigned_delivery_destination_id)
  ON public.users TO authenticated;

GRANT SELECT (id, organization_id) ON public.parcels TO authenticated;

GRANT EXECUTE ON FUNCTION public.user_role(), public.user_id(), public.user_org_id() TO authenticated;

-- ============================================================
-- 5. Token hook: only GoTrue may call it (00013/00038 grants to
--    supabase_auth_admin — EXECUTE + SELECT on users/organizations — are kept).
-- ============================================================
REVOKE EXECUTE ON FUNCTION public.custom_access_token_hook(jsonb) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.custom_access_token_hook(jsonb) TO supabase_auth_admin;

-- ============================================================
-- 6. N05 — trip_courses: unused by the code (grep), owned by a BYPASSRLS role,
--    so without security_invoker it showed every org's trips. Conditional ALTER
--    (AccessExclusive on the view only when the option is missing).
-- ============================================================
DO $$
BEGIN
  IF to_regclass('public.trip_courses') IS NULL THEN
    RAISE NOTICE '00102: view trip_courses not found — skipping';
    RETURN;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_class
    WHERE oid = 'public.trip_courses'::regclass
      AND reloptions @> ARRAY['security_invoker=true']
  ) THEN
    ALTER VIEW public.trip_courses SET (security_invoker = true);
  END IF;
  REVOKE ALL ON public.trip_courses FROM anon, authenticated;
END $$;

-- ============================================================
-- 7.0 Up-front locks (review D1-M1). Sections 7a-8c take ACCESS EXCLUSIVE on
--     up to 13 tables, most of them hot and audited. Taken one by one, in
--     statement order, they can deadlock with ordinary traffic: every audited
--     write locks its own table and THEN audit_logs, while this file would hold
--     e.g. trips and then ask for audit_logs. So, ONLY when some section still
--     has work to do (first apply, or drift), every table those sections touch
--     is locked in ONE statement, in a fixed order (audit_logs first, then
--     alphabetical), with NOWAIT: a busy table fails the file at once
--     (SQLSTATE 55P03, whole transaction rolled back, nothing applied) instead
--     of queueing behind writers and blocking them in turn. Retry with
--     scripts/remediation/2026-12-09/apply-migration-retry.sh. A re-run with
--     nothing pending takes no lock at all.
--     The pending checks below MIRROR the conditions of 7a, 7b, 7c, 8a, 8b, 8c
--     (keep them in sync; a missed case only means that section locks its own
--     table later, without this protection).
-- ============================================================
DO $$
DECLARE
  v_pending text[] := '{}';
BEGIN
  -- 7a
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public'
             AND tablename = 'geofence_events' AND policyname = 'admin_all_ge')
     OR NOT EXISTS (
       SELECT 1 FROM pg_policies
       WHERE schemaname = 'public' AND tablename = 'geofence_events'
         AND policyname = 'admin_org_geofence_events'
         AND permissive = 'PERMISSIVE' AND cmd = 'ALL' AND roles = '{public}'::name[]
         AND qual       LIKE '%user_org_id()%' AND qual       LIKE '%machines%'
         AND with_check LIKE '%user_org_id()%' AND with_check LIKE '%machines%') THEN
    v_pending := v_pending || '7a'::text;
  END IF;

  -- 7b
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public'
             AND tablename = 'device_push_tokens' AND policyname = 'admin_tokens')
     OR NOT EXISTS (
       SELECT 1 FROM pg_policies
       WHERE schemaname = 'public' AND tablename = 'device_push_tokens'
         AND policyname = 'admin_org_device_push_tokens'
         AND permissive = 'PERMISSIVE' AND cmd = 'ALL' AND roles = '{public}'::name[]
         AND qual       LIKE '%user_org_id()%' AND qual       LIKE '%users%'
         AND with_check LIKE '%user_org_id()%' AND with_check LIKE '%users%') THEN
    v_pending := v_pending || '7b'::text;
  END IF;

  -- 7c
  IF EXISTS (
    SELECT 1
    FROM (VALUES ('machines', 'driver_read_machines'), ('machines', 'loader_op_read_machines'),
                 ('machines', 'baler_op_read_machines'), ('delivery_destinations', 'driver_read_delivery_dest'),
                 ('parcels', 'driver_read_parcels'), ('parcels', 'loader_op_read_parcels'),
                 ('parcels', 'baler_op_read_parcels')) AS v(tbl, pol)
    WHERE NOT EXISTS (SELECT 1 FROM pg_policies
                      WHERE schemaname = 'public' AND tablename = v.tbl AND policyname = v.pol
                        AND qual LIKE '%user_org_id()%')) THEN
    v_pending := v_pending || '7c'::text;
  END IF;

  -- 8a
  IF NOT EXISTS (SELECT 1 FROM pg_trigger
                 WHERE tgrelid = 'public.users'::regclass AND tgname = 'trg_users_guard_privileged'
                   AND NOT tgisinternal AND tgenabled <> 'D') THEN
    v_pending := v_pending || '8a'::text;
  END IF;

  -- 8b
  IF EXISTS (
    SELECT 1 FROM unnest(ARRAY['trips', 'bale_loads', 'fuel_logs', 'task_assignments']) AS t(name)
    WHERE EXISTS (SELECT 1 FROM pg_trigger
                  WHERE tgrelid = format('public.%I', t.name)::regclass
                    AND tgname = format('trg_%s_audit', t.name) AND NOT tgisinternal)
      AND EXISTS (SELECT 1 FROM pg_trigger
                  WHERE tgrelid = format('public.%I', t.name)::regclass
                    AND tgname = 'audit_trigger' AND NOT tgisinternal)) THEN
    v_pending := v_pending || '8b'::text;
  END IF;

  -- 8c
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public'
             AND tablename IN ('audit_logs', 'sync_idempotency', 'farmtrack_events'))
     OR EXISTS (SELECT 1 FROM pg_class
                WHERE oid IN ('public.audit_logs'::regclass, 'public.sync_idempotency'::regclass,
                              'public.farmtrack_events'::regclass)
                  AND NOT relrowsecurity) THEN
    v_pending := v_pending || '8c'::text;
  END IF;

  IF cardinality(v_pending) = 0 THEN
    RAISE NOTICE '00102: sections 7-8 already in place — no table lock taken';
    RETURN;
  END IF;

  RAISE NOTICE '00102: pending work in % — locking the 13 touched tables (ACCESS EXCLUSIVE, NOWAIT)',
    array_to_string(v_pending, ', ');
  LOCK TABLE
    public.audit_logs,
    public.bale_loads,
    public.delivery_destinations,
    public.device_push_tokens,
    public.farmtrack_events,
    public.fuel_logs,
    public.geofence_events,
    public.machines,
    public.parcels,
    public.sync_idempotency,
    public.task_assignments,
    public.trips,
    public.users
  IN ACCESS EXCLUSIVE MODE NOWAIT;
END $$;

-- ============================================================
-- 7. Policies on low-traffic tables.
-- 7a. geofence_events (no organization_id column): admin scoped through the
--     machine's org. `machines` is SELECT-able by authenticated (section 4) and
--     its own RLS (admin_all_machines) is org-scoped as well. Stays readable by
--     same-org admins for Realtime. read_own_ge (own machine) is kept.
-- ============================================================
-- Conditional (review D1-A2): DROP/CREATE only when the state differs, so a
-- re-run takes no AccessExclusive lock on the table.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public'
             AND tablename = 'geofence_events' AND policyname = 'admin_all_ge') THEN
    DROP POLICY admin_all_ge ON public.geofence_events;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'geofence_events'
      AND policyname = 'admin_org_geofence_events'
      AND permissive = 'PERMISSIVE' AND cmd = 'ALL' AND roles = '{public}'::name[]
      AND qual       LIKE '%user_org_id()%' AND qual       LIKE '%machines%'
      AND with_check LIKE '%user_org_id()%' AND with_check LIKE '%machines%'
  ) THEN
    DROP POLICY IF EXISTS admin_org_geofence_events ON public.geofence_events;
    CREATE POLICY admin_org_geofence_events ON public.geofence_events FOR ALL
      USING (
        public.user_role()::text = 'admin'
        AND EXISTS (SELECT 1 FROM public.machines m
                    WHERE m.id = geofence_events.machine_id
                      AND m.organization_id = public.user_org_id())
      )
      WITH CHECK (
        public.user_role()::text = 'admin'
        AND EXISTS (SELECT 1 FROM public.machines m
                    WHERE m.id = geofence_events.machine_id
                      AND m.organization_id = public.user_org_id())
      );
  END IF;
END $$;

-- 7b. device_push_tokens (no organization_id column): admin scoped through the
--     token owner's org. Not a Realtime table — no grant, pure defense in depth.
--     own_tokens (user's own tokens) is kept. Conditional like 7a.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public'
             AND tablename = 'device_push_tokens' AND policyname = 'admin_tokens') THEN
    DROP POLICY admin_tokens ON public.device_push_tokens;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'device_push_tokens'
      AND policyname = 'admin_org_device_push_tokens'
      AND permissive = 'PERMISSIVE' AND cmd = 'ALL' AND roles = '{public}'::name[]
      AND qual       LIKE '%user_org_id()%' AND qual       LIKE '%users%'
      AND with_check LIKE '%user_org_id()%' AND with_check LIKE '%users%'
  ) THEN
    DROP POLICY IF EXISTS admin_org_device_push_tokens ON public.device_push_tokens;
    CREATE POLICY admin_org_device_push_tokens ON public.device_push_tokens FOR ALL
      USING (
        public.user_role()::text = 'admin'
        AND EXISTS (SELECT 1 FROM public.users u
                    WHERE u.id = device_push_tokens.user_id
                      AND u.organization_id = public.user_org_id())
      )
      WITH CHECK (
        public.user_role()::text = 'admin'
        AND EXISTS (SELECT 1 FROM public.users u
                    WHERE u.id = device_push_tokens.user_id
                      AND u.organization_id = public.user_org_id())
      );
  END IF;
END $$;

-- 7c. machines / delivery_destinations are now SELECT-able by authenticated
--     (Realtime). Their driver / loader / baler read policies from 00008/00009
--     check only the role -> once 00104 repairs user_role() any driver of org A
--     could read org B's fleet (plates, owner CUI) and depots through the Data
--     API. No client reads them directly (mobile goes through the backend), so
--     scoping them to the caller's org changes nothing functionally.
--     parcels (review D1-m2): same role-only read policies from 00008/00009;
--     authenticated reads only parcels(id, organization_id) after section 4,
--     but the rows would still be cross-org — scoped the same way.
--     Conditional: only rewritten while still unscoped (machines is hot).
--     KEEP IN SYNC with the pending-work check in section 7.0.
DO $$
DECLARE
  p record;
BEGIN
  FOR p IN
    SELECT * FROM (VALUES
      ('machines',              'driver_read_machines',      'driver'),
      ('machines',              'loader_op_read_machines',   'loader_operator'),
      ('machines',              'baler_op_read_machines',    'baler_operator'),
      ('delivery_destinations', 'driver_read_delivery_dest', 'driver'),
      ('parcels',               'driver_read_parcels',       'driver'),
      ('parcels',               'loader_op_read_parcels',    'loader_operator'),
      ('parcels',               'baler_op_read_parcels',     'baler_operator')
    ) AS v(tbl, pol, role_name)
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_policies
      WHERE schemaname = 'public' AND tablename = p.tbl AND policyname = p.pol
        AND qual LIKE '%user_org_id()%'
    ) THEN
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', p.pol, p.tbl);
      EXECUTE format(
        'CREATE POLICY %I ON public.%I FOR SELECT USING (public.user_role()::text = %L AND organization_id = public.user_org_id())',
        p.pol, p.tbl, p.role_name);
    END IF;
  END LOOP;
END $$;

-- ============================================================
-- 8. Hot tables — every statement conditional so a re-run takes no lock.
-- 8a. users guard trigger.
-- ============================================================
DO $$
DECLARE
  v_enabled "char";
BEGIN
  SELECT t.tgenabled INTO v_enabled
  FROM pg_trigger t
  WHERE t.tgrelid = 'public.users'::regclass
    AND t.tgname = 'trg_users_guard_privileged'
    AND NOT t.tgisinternal;

  IF NOT FOUND THEN
    CREATE TRIGGER trg_users_guard_privileged
      BEFORE INSERT OR UPDATE ON public.users
      FOR EACH ROW EXECUTE FUNCTION public.users_guard_privileged_columns();
  ELSIF v_enabled = 'D' THEN
    RAISE WARNING '00102: trg_users_guard_privileged was DISABLED — re-enabling';
    ALTER TABLE public.users ENABLE TRIGGER trg_users_guard_privileged;
  END IF;
END $$;

-- 8b. Legacy duplicate audit triggers (00007:136-150): each of these tables also
--     carries `audit_trigger` (00023), so every write was audited twice. Dropped
--     only where `audit_trigger` exists, so no table can lose auditing.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['trips', 'bale_loads', 'fuel_logs', 'task_assignments'] LOOP
    IF EXISTS (SELECT 1 FROM pg_trigger
               WHERE tgrelid = format('public.%I', t)::regclass
                 AND tgname = format('trg_%s_audit', t) AND NOT tgisinternal) THEN
      IF EXISTS (SELECT 1 FROM pg_trigger
                 WHERE tgrelid = format('public.%I', t)::regclass
                   AND tgname = 'audit_trigger' AND NOT tgisinternal) THEN
        EXECUTE format('DROP TRIGGER trg_%s_audit ON public.%I', t, t);
      ELSE
        RAISE WARNING '00102: % has trg_%_audit but no audit_trigger — legacy trigger kept', t, t;
      END IF;
    END IF;
  END LOOP;
END $$;

-- 8c. Backend-only tables (F12): every policy goes, RLS stays ON (= deny all
--     non-bypass roles). The backend runs as postgres (BYPASSRLS, table owner).
DO $$
DECLARE
  p record;
  t text;
BEGIN
  FOR p IN
    SELECT tablename, policyname FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename IN ('audit_logs', 'sync_idempotency', 'farmtrack_events')
  LOOP
    EXECUTE format('DROP POLICY %I ON public.%I', p.policyname, p.tablename);
  END LOOP;

  FOREACH t IN ARRAY ARRAY['audit_logs', 'sync_idempotency', 'farmtrack_events'] LOOP
    IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = format('public.%I', t)::regclass) THEN
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    END IF;
  END LOOP;
END $$;

-- ============================================================
-- 9. Self-check — any violation aborts the whole file (nothing is applied).
-- ============================================================
DO $$
DECLARE
  v_realtime regclass[] := ARRAY[
    'public.trips', 'public.trip_requests', 'public.task_assignments', 'public.alerts',
    'public.parcel_daily_status', 'public.delivery_destinations', 'public.geofence_events',
    'public.machines', 'public.fuel_logs']::regclass[];
  v_helpers regprocedure[] := ARRAY[
    'public.user_role()', 'public.user_id()', 'public.user_org_id()']::regprocedure[];
  -- Same pattern as section 4 (keep in sync).
  c_secret CONSTANT text := '(^|_)(token|secret|pin|hash|key|password|passwd|salt|otp)(_|$)';
  v_bad text;
BEGIN
  -- 9a. relation-level ACL entries for anon/authenticated on objects we own
  --     (table-level SELECT for authenticated is tolerated on the Realtime
  --     tables; 9a' below makes sure none of them exposes a secret column)
  SELECT string_agg(DISTINCT format('%s:%s:%s', c.oid::regclass, a.grantee::regrole, a.privilege_type), ', ')
    INTO v_bad
  FROM pg_class c
  CROSS JOIN LATERAL aclexplode(c.relacl) a
  WHERE c.relnamespace = 'public'::regnamespace
    AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
    AND pg_has_role(current_user, c.relowner, 'USAGE')
    AND NOT EXISTS (SELECT 1 FROM pg_depend d
                    WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
    AND a.grantee = ANY (ARRAY['anon'::regrole::oid, 'authenticated'::regrole::oid, 0::oid])  -- 0 = PUBLIC
    AND NOT (a.grantee = 'authenticated'::regrole
             AND a.privilege_type = 'SELECT'
             AND c.oid = ANY (v_realtime::oid[]));
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION '00102 self-check: unexpected table grants survive (0 = PUBLIC): %', v_bad;
  END IF;

  -- 9b. column-level ACL entries: only the allow-list
  SELECT string_agg(format('%s.%s:%s:%s', c.oid::regclass, at.attname, a.grantee::regrole, a.privilege_type), ', ')
    INTO v_bad
  FROM pg_attribute at
  JOIN pg_class c ON c.oid = at.attrelid
  CROSS JOIN LATERAL aclexplode(at.attacl) a
  WHERE c.relnamespace = 'public'::regnamespace
    AND at.attacl IS NOT NULL
    AND a.grantee = ANY (ARRAY['anon'::regrole::oid, 'authenticated'::regrole::oid, 0::oid])
    AND NOT (a.grantee = 'authenticated'::regrole AND a.privilege_type = 'SELECT' AND (
               (c.oid = 'public.users'::regclass AND at.attname IN
                  ('id', 'organization_id', 'role', 'deleted_at', 'assigned_machine_id', 'assigned_delivery_destination_id'))
            OR (c.oid = 'public.parcels'::regclass AND at.attname IN ('id', 'organization_id'))
            OR (c.oid = ANY (v_realtime::oid[]) AND at.attname !~* c_secret)));
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION '00102 self-check: unexpected column grants survive: %', v_bad;
  END IF;

  -- 9a'. Realtime tables: no secret-like column readable by authenticated/anon
  --      (covers table-level AND column-level grants) ...
  SELECT string_agg(format('%s.%s', c.oid::regclass, at.attname), ', ')
    INTO v_bad
  FROM pg_class c
  JOIN pg_attribute at ON at.attrelid = c.oid AND at.attnum > 0 AND NOT at.attisdropped
  WHERE c.oid = ANY (v_realtime::oid[])
    AND at.attname ~* c_secret
    AND (has_column_privilege('authenticated', c.oid, at.attnum, 'SELECT')
      OR has_column_privilege('anon', c.oid, at.attnum, 'SELECT'));
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION '00102 self-check: secret-like columns readable through the API roles: %', v_bad;
  END IF;

  --      ... and the named one from the review, explicitly (CMR sign secret).
  IF EXISTS (SELECT 1 FROM pg_attribute
             WHERE attrelid = 'public.trips'::regclass AND attname = 'public_sign_token' AND NOT attisdropped) THEN
    IF has_column_privilege('authenticated', 'public.trips', 'public_sign_token', 'SELECT')
       OR has_column_privilege('anon', 'public.trips', 'public_sign_token', 'SELECT') THEN
      RAISE EXCEPTION '00102 self-check: trips.public_sign_token is readable by authenticated/anon';
    END IF;
  END IF;

  -- 9a''. ... while every other column of the Realtime tables IS readable
  --       (complete Realtime payloads; catches a column the grant list missed).
  SELECT string_agg(format('%s.%s', c.oid::regclass, at.attname), ', ')
    INTO v_bad
  FROM pg_class c
  JOIN pg_attribute at ON at.attrelid = c.oid AND at.attnum > 0 AND NOT at.attisdropped
  WHERE c.oid = ANY (v_realtime::oid[])
    AND at.attname !~* c_secret
    AND NOT has_column_privilege('authenticated', c.oid, at.attnum, 'SELECT');
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION '00102 self-check: authenticated is missing SELECT on Realtime columns: %', v_bad;
  END IF;

  IF has_column_privilege('authenticated', 'public.users', 'pin', 'SELECT')
     OR has_column_privilege('authenticated', 'public.users', 'password_hash', 'SELECT')
     OR has_column_privilege('anon', 'public.users', 'pin', 'SELECT')
     OR has_table_privilege('authenticated', 'public.users', 'INSERT,UPDATE,DELETE,TRUNCATE')
     OR has_table_privilege('authenticated', 'public.audit_logs', 'SELECT') THEN
    RAISE EXCEPTION '00102 self-check: users.pin / users writes / audit_logs still reachable by authenticated or anon';
  END IF;

  -- 9c. functions we own: nothing for anon (incl. via PUBLIC); authenticated
  --     only the three policy helpers; no PUBLIC entry left anywhere.
  SELECT string_agg(format('%s', p.oid::regprocedure), ', ')
    INTO v_bad
  FROM pg_proc p
  WHERE p.pronamespace = 'public'::regnamespace
    AND p.prokind IN ('f', 'p')
    AND pg_has_role(current_user, p.proowner, 'USAGE')
    AND NOT EXISTS (SELECT 1 FROM pg_depend d
                    WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
    AND (
         has_function_privilege('anon', p.oid, 'EXECUTE')
      OR (has_function_privilege('authenticated', p.oid, 'EXECUTE') AND p.oid <> ALL (v_helpers::oid[]))
      OR p.proacl IS NULL
      OR EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0)
    );
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION '00102 self-check: functions still executable by anon/authenticated/PUBLIC: %', v_bad;
  END IF;

  IF NOT has_function_privilege('authenticated', 'public.user_role()', 'EXECUTE')
     OR NOT has_function_privilege('authenticated', 'public.user_id()', 'EXECUTE')
     OR NOT has_function_privilege('authenticated', 'public.user_org_id()', 'EXECUTE') THEN
    RAISE EXCEPTION '00102 self-check: authenticated lost EXECUTE on the RLS helpers (Realtime would break)';
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_auth_admin')
     AND NOT has_function_privilege('supabase_auth_admin', 'public.custom_access_token_hook(jsonb)', 'EXECUTE') THEN
    RAISE EXCEPTION '00102 self-check: supabase_auth_admin cannot execute custom_access_token_hook (logins would break)';
  END IF;

  -- 9d. default privileges of postgres in public
  IF EXISTS (
    SELECT 1 FROM pg_default_acl d
    CROSS JOIN LATERAL aclexplode(d.defaclacl) a
    WHERE d.defaclrole = 'postgres'::regrole
      AND d.defaclnamespace = 'public'::regnamespace
      AND a.grantee IN ('anon'::regrole, 'authenticated'::regrole)
  ) THEN
    RAISE EXCEPTION '00102 self-check: default privileges of postgres in public still grant anon/authenticated';
  END IF;

  -- 9d'. global default for postgres functions: the row must exist (without it
  --      the built-in default = EXECUTE to PUBLIC applies) and must not name PUBLIC.
  IF NOT EXISTS (
    SELECT 1 FROM pg_default_acl d
    WHERE d.defaclrole = 'postgres'::regrole
      AND d.defaclnamespace = 0
      AND d.defaclobjtype = 'f'
      AND NOT EXISTS (SELECT 1 FROM aclexplode(d.defaclacl) a WHERE a.grantee = 0)
  ) THEN
    RAISE EXCEPTION '00102 self-check: global default privileges of postgres still give EXECUTE on new functions to PUBLIC';
  END IF;

  -- 9e. guard trigger present, enabled, and on an INVOKER function
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger t
    JOIN pg_proc f ON f.oid = t.tgfoid
    WHERE t.tgrelid = 'public.users'::regclass
      AND t.tgname = 'trg_users_guard_privileged'
      AND t.tgenabled <> 'D'
      AND NOT f.prosecdef
  ) THEN
    RAISE EXCEPTION '00102 self-check: trg_users_guard_privileged missing, disabled, or SECURITY DEFINER';
  END IF;

  -- 9f. backend-only tables: no policies, RLS on
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public'
             AND tablename IN ('audit_logs', 'sync_idempotency', 'farmtrack_events'))
     OR EXISTS (SELECT 1 FROM pg_class WHERE oid IN ('public.audit_logs'::regclass,
                'public.sync_idempotency'::regclass, 'public.farmtrack_events'::regclass)
                AND NOT relrowsecurity) THEN
    RAISE EXCEPTION '00102 self-check: audit_logs/sync_idempotency/farmtrack_events still have policies or RLS off';
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public'
             AND ((tablename = 'geofence_events' AND policyname = 'admin_all_ge')
               OR (tablename = 'device_push_tokens' AND policyname = 'admin_tokens'))) THEN
    RAISE EXCEPTION '00102 self-check: unscoped admin_all_ge / admin_tokens still present';
  END IF;

  -- 9g. audit function is the redacting one
  IF position('password_hash' IN (SELECT prosrc FROM pg_proc WHERE oid = 'public.audit_trigger_func()'::regprocedure)) = 0 THEN
    RAISE EXCEPTION '00102 self-check: audit_trigger_func is not the redacting version';
  END IF;
END $$;

-- 9h. Behavioural probe: as `authenticated`, every Realtime table must pass the
--     executor's permission check — that includes the users/parcels/machines
--     columns sub-queried by their policies. LIMIT 0 => no row is read and the
--     (currently broken, see 00104) user_role() is normally never evaluated.
--     Each probe runs in a sub-transaction that is always rolled back, which
--     also restores the role and the claims. 42501 => abort; any other error
--     => inconclusive NOTICE (re-check with verify-00102.sql).
--     Plus one NEGATIVE probe: `SELECT public_sign_token FROM trips` must be
--     refused with 42501 (column-level grant from section 4); success aborts.
DO $$
DECLARE
  t text;
  v_bad text := '';
  v_inconclusive text := '';
BEGIN
  -- Can we switch to authenticated at all? (Needs membership with SET option.)
  -- Checked separately so that a refused SET ROLE (also SQLSTATE 42501) is never
  -- mistaken for a missing table privilege below.
  BEGIN
    PERFORM set_config('role', 'authenticated', true);
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = '__00102_role_ok__';
  EXCEPTION
    WHEN raise_exception THEN
      NULL;  -- role switch works; the sub-transaction rollback already restored the role
    WHEN OTHERS THEN
      RAISE NOTICE '00102 probe skipped: cannot SET ROLE authenticated (%) — run verify-00102.sql', SQLERRM;
      RETURN;
  END;

  FOREACH t IN ARRAY ARRAY[
    'public.trips', 'public.trip_requests', 'public.task_assignments', 'public.alerts',
    'public.parcel_daily_status', 'public.delivery_destinations', 'public.geofence_events',
    'public.machines', 'public.fuel_logs']
  LOOP
    BEGIN
      PERFORM set_config('request.jwt.claims',
        '{"sub":"00000000-0000-0000-0000-000000000000","role":"authenticated",'
        '"app_metadata":{"role":"admin","organization_id":"00000000-0000-0000-0000-000000000000"}}',
        true);
      PERFORM set_config('role', 'authenticated', true);
      EXECUTE format('SELECT 1 FROM %s LIMIT 0', t);
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = '__00102_probe_ok__';
    EXCEPTION
      WHEN insufficient_privilege THEN
        v_bad := v_bad || format(' [%s: %s]', t, SQLERRM);
      WHEN raise_exception THEN
        IF SQLERRM <> '__00102_probe_ok__' THEN
          v_inconclusive := v_inconclusive || format(' [%s: %s]', t, SQLERRM);
        END IF;
      WHEN OTHERS THEN
        v_inconclusive := v_inconclusive || format(' [%s: %s %s]', t, SQLSTATE, SQLERRM);
    END;
  END LOOP;

  -- Negative probe: the CMR sign secret must be refused by the executor.
  IF EXISTS (SELECT 1 FROM pg_attribute
             WHERE attrelid = 'public.trips'::regclass AND attname = 'public_sign_token' AND NOT attisdropped) THEN
    BEGIN
      PERFORM set_config('request.jwt.claims',
        '{"sub":"00000000-0000-0000-0000-000000000000","role":"authenticated",'
        '"app_metadata":{"role":"admin","organization_id":"00000000-0000-0000-0000-000000000000"}}',
        true);
      PERFORM set_config('role', 'authenticated', true);
      EXECUTE 'SELECT public_sign_token FROM public.trips LIMIT 0';
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = '__00102_secret_readable__';
    EXCEPTION
      WHEN insufficient_privilege THEN
        NULL;  -- expected
      WHEN raise_exception THEN
        IF SQLERRM = '__00102_secret_readable__' THEN
          -- raised from the handler: the sub-transaction (role, claims) is
          -- already rolled back; this aborts the whole file.
          RAISE EXCEPTION '00102 probe: authenticated can SELECT trips.public_sign_token';
        END IF;
        v_inconclusive := v_inconclusive || format(' [trips.public_sign_token: %s]', SQLERRM);
      WHEN OTHERS THEN
        v_inconclusive := v_inconclusive || format(' [trips.public_sign_token: %s %s]', SQLSTATE, SQLERRM);
    END;
  END IF;

  IF v_bad <> '' THEN
    RAISE EXCEPTION '00102 probe: authenticated would lose Realtime access:%', v_bad;
  END IF;
  IF v_inconclusive <> '' THEN
    RAISE NOTICE '00102 probe inconclusive (not a privilege error):%', v_inconclusive;
  ELSE
    RAISE NOTICE '00102 probe: authenticated passes the permission check on all 9 Realtime tables';
  END IF;
END $$;
