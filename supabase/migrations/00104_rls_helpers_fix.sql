-- 00104_rls_helpers_fix.sql
-- F125 + F123 — repair public.user_role(), pin search_path on the SECURITY
-- DEFINER helpers, and give users.role the 'dispatcher' label.
--
-- !!! ORDER: apply ONLY after 00102_security_lockdown.sql is live (and verified
-- with scripts/remediation/2026-12-09/verify-00102.sql). The gate in section 0
-- refuses to run otherwise.
--
-- WHY THE ORDER MATTERS: today public.user_role() throws on EVERY call —
--   "return type mismatch in function declared to return user_role_old;
--    actual return type is user_role"
-- (diag 2026-12-09 §G). Its body was written in 00008 as `...::user_role`;
-- 00009 renamed that type to user_role_old and created a NEW user_role, so the
-- body now produces the new type while the function is declared to return the
-- old one. Every RLS policy that calls it therefore errors instead of
-- returning rows. That accident is what currently blocks the F11 escalation
-- (admin_all_users) and the F12 audit_logs read through the Data API — and it
-- also makes Realtime inert. Repairing the function RE-ARMS every policy at
-- once; it is safe only when the grants are already gone (00102), the users
-- guard trigger is in place, and the cross-org policies are scoped.
--
-- WHAT:
--   0. Gate: abort unless 00102's lockdown is in effect.
--   1. ALTER TYPE user_role ADD VALUE 'dispatcher' (F123: the label was dropped
--      by 00009 and never re-added to the type users.role uses, so creating a
--      dispatcher fails with an enum error). user_role_old already has it
--      (00079); re-asserted for fresh databases.
--   2. CREATE OR REPLACE user_role() with the SAME return type (user_role_old,
--      which carries all 9 labels live) and a body whose result type matches,
--      so no dependent policy has to be dropped. Fail-closed: a claim that is
--      not a label of user_role_old yields NULL (policy = false) instead of an
--      error. user_id()/user_org_id(): same semantics, qualified bodies.
--      All three: SET search_path = '' (bodies fully qualified).
--   3. Any other SECURITY DEFINER function we own in public without a pinned
--      search_path (live: is_admin(), unused, body not in the repo) gets
--      search_path = public, pg_temp — keeps unqualified references resolving
--      while closing the pg_temp/caller-path hijack.
--   4. Grants re-asserted (CREATE OR REPLACE keeps ACLs; this is belt+braces).
--   5. Self-test inside the transaction: user_role() must return 'admin' for an
--      admin claim and NULL for garbage — the file aborts otherwise.
--
-- `ALTER TYPE ... ADD VALUE` inside a transaction is fine (PG >= 12) as long as
-- the new label is not used in the same transaction; nothing below uses
-- 'dispatcher' (the self-test only touches committed labels).
--
-- IDEMPOTENCY: ADD VALUE IF NOT EXISTS, CREATE OR REPLACE, conditional ALTERs.
-- NOTE: 00052 re-runs CREATE OR REPLACE user_org_id() on every db:migrate; its
-- body is now byte-identical to section 2 below (patched at the source), so the
-- re-run no longer strips the pinned search_path. Keep the two in sync.
-- APPLY: psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 --single-transaction -f <this file>
SET lock_timeout = '3s';

-- ============================================================
-- 0. Gate — 00102 must be live.
-- ============================================================
DO $$
DECLARE
  v_missing text := '';
BEGIN
  IF has_table_privilege('anon', 'public.users', 'SELECT,INSERT,UPDATE,DELETE') THEN
    v_missing := v_missing || ' anon still has privileges on users;';
  END IF;
  IF has_table_privilege('authenticated', 'public.users', 'INSERT,UPDATE,DELETE,TRUNCATE') THEN
    v_missing := v_missing || ' authenticated can still write users;';
  END IF;
  IF has_column_privilege('authenticated', 'public.users', 'pin', 'SELECT') THEN
    v_missing := v_missing || ' authenticated can still read users.pin;';
  END IF;
  IF has_table_privilege('authenticated', 'public.audit_logs', 'SELECT') THEN
    v_missing := v_missing || ' authenticated can still read audit_logs;';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'audit_logs') THEN
    v_missing := v_missing || ' audit_logs still has policies;';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger t JOIN pg_proc f ON f.oid = t.tgfoid
    WHERE t.tgrelid = 'public.users'::regclass
      AND t.tgname = 'trg_users_guard_privileged'
      AND t.tgenabled <> 'D'
      AND NOT f.prosecdef
  ) THEN
    v_missing := v_missing || ' users guard trigger missing/disabled;';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public'
             AND ((tablename = 'geofence_events' AND policyname = 'admin_all_ge')
               OR (tablename = 'device_push_tokens' AND policyname = 'admin_tokens'))) THEN
    v_missing := v_missing || ' unscoped admin_all_ge/admin_tokens still present;';
  END IF;
  -- Review D1-B: once user_role() works, same-org admins could read the CMR
  -- sign secret through a table-level SELECT on trips. 00102 grants trips
  -- column-by-column without it.
  IF EXISTS (SELECT 1 FROM pg_attribute
             WHERE attrelid = 'public.trips'::regclass AND attname = 'public_sign_token' AND NOT attisdropped) THEN
    IF has_column_privilege('authenticated', 'public.trips', 'public_sign_token', 'SELECT')
       OR has_column_privilege('anon', 'public.trips', 'public_sign_token', 'SELECT') THEN
      v_missing := v_missing || ' trips.public_sign_token readable by authenticated/anon;';
    END IF;
  END IF;

  IF v_missing <> '' THEN
    RAISE EXCEPTION '00104 refuses to run — 00102_security_lockdown is not in effect:%', v_missing
      USING HINT = 'Apply/verify supabase/migrations/00102_security_lockdown.sql first. Repairing user_role() now would re-arm every RLS policy over the old open grants.';
  END IF;
END $$;

-- ============================================================
-- 1. F123 — 'dispatcher' on the enum users.role actually uses.
-- ============================================================
ALTER TYPE public.user_role     ADD VALUE IF NOT EXISTS 'dispatcher';
ALTER TYPE public.user_role_old ADD VALUE IF NOT EXISTS 'dispatcher';

-- ============================================================
-- 2. F125 — helpers. Same signatures and return types as live (no policy is
--    dropped or recreated). STABLE SECURITY DEFINER as before.
-- ============================================================
CREATE OR REPLACE FUNCTION public.user_role()
RETURNS public.user_role_old
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  -- Role injected into app_metadata by custom_access_token_hook. Only a label
  -- that exists in user_role_old is cast; anything else -> NULL (fail-closed).
  SELECT CASE
           WHEN EXISTS (
             SELECT 1 FROM pg_catalog.pg_enum e
             WHERE e.enumtypid = 'public.user_role_old'::pg_catalog.regtype
               AND e.enumlabel = c.role
           )
           THEN c.role::public.user_role_old
         END
  FROM (
    SELECT NULLIF(pg_catalog.current_setting('request.jwt.claims', true), '')::json
             -> 'app_metadata' ->> 'role' AS role
  ) AS c;
$$;

CREATE OR REPLACE FUNCTION public.user_id()
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT (NULLIF(pg_catalog.current_setting('request.jwt.claims', true), '')::json ->> 'sub')::uuid;
$$;

CREATE OR REPLACE FUNCTION public.user_org_id()
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT NULLIF(
    NULLIF(pg_catalog.current_setting('request.jwt.claims', true), '')::json
      -> 'app_metadata' ->> 'organization_id',
    ''
  )::uuid;
$$;

-- ============================================================
-- 3. Other SECURITY DEFINER functions we own in public without search_path.
-- ============================================================
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT p.oid::regprocedure AS fn
    FROM pg_proc p
    WHERE p.pronamespace = 'public'::regnamespace
      AND p.prosecdef
      AND p.prokind IN ('f', 'p')
      AND pg_has_role(current_user, p.proowner, 'USAGE')
      AND NOT EXISTS (SELECT 1 FROM pg_depend d
                      WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
      AND NOT EXISTS (SELECT 1 FROM unnest(coalesce(p.proconfig, '{}'::text[])) AS cfg
                      WHERE cfg LIKE 'search_path=%')
  LOOP
    RAISE NOTICE '00104: pinning search_path on SECURITY DEFINER %', r.fn;
    EXECUTE format('ALTER FUNCTION %s SET search_path = public, pg_temp', r.fn);
  END LOOP;
END $$;

-- ============================================================
-- 4. Grants (re-asserted; 00102 removed PUBLIC/anon).
-- ============================================================
REVOKE ALL ON FUNCTION public.user_role(), public.user_id(), public.user_org_id() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.user_role(), public.user_id(), public.user_org_id() TO authenticated;
DO $$
BEGIN
  GRANT EXECUTE ON FUNCTION public.user_role(), public.user_id(), public.user_org_id() TO service_role;
EXCEPTION WHEN undefined_object THEN
  RAISE NOTICE '00104: role service_role does not exist — skipping';
END $$;

-- ============================================================
-- 5. Self-test (runs as the migration role; claims are transaction-local and
--    reset afterwards).
-- ============================================================
DO $$
DECLARE
  v_role text;
BEGIN
  PERFORM set_config('request.jwt.claims',
    '{"sub":"00000000-0000-0000-0000-000000000000","app_metadata":{"role":"admin","organization_id":"00000000-0000-0000-0000-000000000001"}}',
    true);
  v_role := public.user_role()::text;
  IF v_role IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION '00104 self-test: user_role() returned % for an admin claim', coalesce(v_role, 'NULL');
  END IF;
  IF public.user_org_id() IS DISTINCT FROM '00000000-0000-0000-0000-000000000001'::uuid
     OR public.user_id() IS DISTINCT FROM '00000000-0000-0000-0000-000000000000'::uuid THEN
    RAISE EXCEPTION '00104 self-test: user_id()/user_org_id() do not read the claims';
  END IF;

  PERFORM set_config('request.jwt.claims', '{"app_metadata":{"role":"not_a_role"}}', true);
  IF public.user_role() IS NOT NULL THEN
    RAISE EXCEPTION '00104 self-test: user_role() must be NULL for an unknown role claim';
  END IF;

  PERFORM set_config('request.jwt.claims', '', true);
  IF public.user_role() IS NOT NULL OR public.user_id() IS NOT NULL OR public.user_org_id() IS NOT NULL THEN
    RAISE EXCEPTION '00104 self-test: helpers must be NULL without claims';
  END IF;

  RAISE NOTICE '00104: user_role()/user_id()/user_org_id() evaluate without error';
END $$;
