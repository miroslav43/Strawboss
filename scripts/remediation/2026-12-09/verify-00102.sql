-- scripts/remediation/2026-12-09/verify-00102.sql
-- Verificare după 00102_security_lockdown.sql (și din nou după 00104).
--
-- RULARE (fără --single-transaction; scriptul își deschide singur tranzacția
-- și o închide cu ROLLBACK — nu rămâne nimic modificat):
--   psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -f scripts/remediation/2026-12-09/verify-00102.sql
--
-- CE FACE
--   A. Verificări de catalog (rulează ca postgres): fiecare rând trebuie să fie
--      OK. WARN = obiect care nu e al nostru (PostGIS), nu blochează.
--   B. Teste comportamentale ca `authenticated`, cu claims de admin (un admin
--      real ales din users; se folosesc doar id + organization_id, nimic nu se
--      afișează). Fiecare test scrie OK / FAIL / SKIP printr-un NOTICE.
--      B8 acordă TEMPORAR INSERT/UPDATE pe users lui authenticated (în aceeași
--      tranzacție, anulat de ROLLBACK) ca să verifice trigger-ul de gardă.
--   C. Rolul anon.
--   Totul se termină cu ROLLBACK.
--
-- Înainte de 00104, user_role() aruncă „return type mismatch" la orice apel:
-- testele care trec de verificarea de privilegii dar ajung la politici RLS apar
-- ca „OK*" (privilegiile sunt corecte, politica încă nu se poate evalua).
-- După 00104 rerulează scriptul: OK* trebuie să devină OK, iar B8b să fie OK.
\set ON_ERROR_STOP 1
\pset pager off
SET application_name = 'strawboss-verify-00102';

BEGIN;
SET LOCAL statement_timeout = '30s';
SET LOCAL lock_timeout = '2s';

\echo '== A. Privilegii și obiecte (catalog). Toate rândurile: OK (WARN = PostGIS, nu e al nostru)'
WITH
rt(oid) AS (
  SELECT unnest(ARRAY[
    'public.trips', 'public.trip_requests', 'public.task_assignments', 'public.alerts',
    'public.parcel_daily_status', 'public.delivery_destinations', 'public.geofence_events',
    'public.machines', 'public.fuel_logs']::regclass[])::oid
),
own_rel AS (
  SELECT c.oid, c.oid::regclass::text AS rel, c.relkind
  FROM pg_class c
  WHERE c.relnamespace = 'public'::regnamespace
    AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
    AND pg_has_role(current_user, c.relowner, 'USAGE')
    AND NOT EXISTS (SELECT 1 FROM pg_depend d
                    WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
),
foreign_rel AS (
  SELECT c.oid, c.oid::regclass::text AS rel
  FROM pg_class c
  WHERE c.relnamespace = 'public'::regnamespace
    AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
    AND c.oid NOT IN (SELECT oid FROM own_rel)
),
own_fn AS (
  SELECT p.oid, p.oid::regprocedure::text AS fn, p.proname
  FROM pg_proc p
  WHERE p.pronamespace = 'public'::regnamespace
    AND p.prokind IN ('f', 'p')
    AND pg_has_role(current_user, p.proowner, 'USAGE')
    AND NOT EXISTS (SELECT 1 FROM pg_depend d
                    WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
),
-- Același tipar ca în 00102 secțiunea 4 (coloane „secrete" nu se acordă niciodată).
rt_col AS (
  SELECT a.attrelid AS oid, a.attnum, c.relname || '.' || a.attname AS col,
         a.attname ~* '(^|_)(token|secret|pin|hash|key|password|passwd|salt|otp)(_|$)' AS secret
  FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
  WHERE a.attrelid IN (SELECT oid FROM rt) AND a.attnum > 0 AND NOT a.attisdropped
),
user_cols(col, expected) AS (
  VALUES ('pin', false), ('password_hash', false), ('email', false), ('phone', false),
         ('username', false), ('full_name', false),
         ('id', true), ('organization_id', true), ('role', true), ('deleted_at', true),
         ('assigned_machine_id', true), ('assigned_delivery_destination_id', true)
)
SELECT verificare, rezultat, detalii FROM (
  SELECT 1 AS ord, 'A1  anon: niciun privilegiu pe tabele/vederi' AS verificare,
         CASE WHEN count(*) = 0 THEN 'OK' ELSE 'FAIL' END AS rezultat, string_agg(rel, ', ') AS detalii
  FROM own_rel
  WHERE relkind <> 'S'
    AND has_table_privilege('anon', oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
  UNION ALL
  SELECT 2, 'A2  authenticated: nicio scriere/TRUNCATE/REFERENCES/TRIGGER',
         CASE WHEN count(*) = 0 THEN 'OK' ELSE 'FAIL' END, string_agg(rel, ', ')
  FROM own_rel
  WHERE relkind <> 'S'
    AND has_table_privilege('authenticated', oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
  UNION ALL
  SELECT 3, 'A3  authenticated: SELECT de tabel doar pe cele 9 tabele Realtime',
         CASE WHEN count(*) = 0 THEN 'OK' ELSE 'FAIL' END, string_agg(rel, ', ')
  FROM own_rel
  WHERE relkind <> 'S'
    AND has_table_privilege('authenticated', oid, 'SELECT')
    AND oid NOT IN (SELECT oid FROM rt)
  UNION ALL
  SELECT 3.5, 'A3b authenticated: grant-uri pe coloane doar în lista permisă',
         CASE WHEN count(*) = 0 THEN 'OK' ELSE 'FAIL' END,
         string_agg(format('%s.%s:%s:%s', c.oid::regclass, at.attname, a.grantee::regrole, a.privilege_type), ', ')
  FROM pg_attribute at
  JOIN pg_class c ON c.oid = at.attrelid
  CROSS JOIN LATERAL aclexplode(at.attacl) a
  WHERE c.relnamespace = 'public'::regnamespace
    AND at.attacl IS NOT NULL
    AND a.grantee IN ('anon'::regrole, 'authenticated'::regrole)
    AND NOT (a.grantee = 'authenticated'::regrole AND a.privilege_type = 'SELECT' AND (
               (c.oid = 'public.users'::regclass AND at.attname IN
                  ('id', 'organization_id', 'role', 'deleted_at', 'assigned_machine_id', 'assigned_delivery_destination_id'))
            OR (c.oid = 'public.parcels'::regclass AND at.attname IN ('id', 'organization_id'))
            OR (c.oid IN (SELECT oid FROM rt)
                AND at.attname !~* '(^|_)(token|secret|pin|hash|key|password|passwd|salt|otp)(_|$)')))
  UNION ALL
  SELECT 4, 'A4  authenticated: SELECT pe toate coloanele ne-secrete ale celor 9 tabele Realtime',
         CASE WHEN count(*) = 0 THEN 'OK' ELSE 'FAIL' END, string_agg(col, ', ')
  FROM rt_col
  WHERE NOT secret
    AND NOT has_column_privilege('authenticated', oid, attnum, 'SELECT')
  UNION ALL
  SELECT 4.1, 'A4b nicio coloană „secretă" (token/secret/pin/hash/key/…) citibilă pe tabelele Realtime',
         CASE WHEN count(*) = 0 THEN 'OK' ELSE 'FAIL' END, string_agg(col, ', ')
  FROM rt_col
  WHERE secret
    AND (has_column_privilege('authenticated', oid, attnum, 'SELECT')
      OR has_column_privilege('anon', oid, attnum, 'SELECT'))
  UNION ALL
  SELECT 4.2, 'A4c trips.public_sign_token NU e citibil de authenticated/anon (secretul de semnare CMR)',
         CASE WHEN count(*) = 0 THEN 'SKIP (coloana nu există)'
              WHEN bool_or(has_column_privilege('authenticated', oid, attnum, 'SELECT')
                        OR has_column_privilege('anon', oid, attnum, 'SELECT')) THEN 'FAIL'
              ELSE 'OK' END, NULL
  FROM rt_col
  WHERE col = 'trips.public_sign_token'
  UNION ALL
  SELECT 5, 'A5  secvențe: nimic pentru anon/authenticated',
         CASE WHEN count(*) = 0 THEN 'OK' ELSE 'FAIL' END, string_agg(rel, ', ')
  FROM own_rel
  WHERE relkind = 'S'
    AND (has_sequence_privilege('anon', oid, 'USAGE,SELECT,UPDATE')
      OR has_sequence_privilege('authenticated', oid, 'USAGE,SELECT,UPDATE'))
  UNION ALL
  SELECT 6, 'A6  users: authenticated citește DOAR coloanele cerute de politici (fără pin/password_hash)',
         CASE WHEN count(*) = 0 THEN 'OK' ELSE 'FAIL' END,
         string_agg(format('%s (așteptat %s)', col, expected), ', ')
  FROM user_cols
  WHERE has_column_privilege('authenticated', 'public.users', col, 'SELECT') IS DISTINCT FROM expected
  UNION ALL
  SELECT 7, 'A7  parcels: authenticated citește doar id, organization_id',
         CASE WHEN has_column_privilege('authenticated', 'public.parcels', 'id', 'SELECT')
               AND has_column_privilege('authenticated', 'public.parcels', 'organization_id', 'SELECT')
               AND NOT has_column_privilege('authenticated', 'public.parcels', 'boundary', 'SELECT')
               AND NOT has_column_privilege('authenticated', 'public.parcels', 'name', 'SELECT')
              THEN 'OK' ELSE 'FAIL' END, NULL
  UNION ALL
  SELECT 8, 'A8  tabele doar-backend: zero privilegii anon/authenticated',
         CASE WHEN count(*) = 0 THEN 'OK' ELSE 'FAIL' END, string_agg(t::text, ', ')
  FROM unnest(ARRAY['public.audit_logs', 'public.sync_idempotency', 'public.farmtrack_events',
                    'public.device_push_tokens', 'public.outbound_messages', 'public.app_settings']::regclass[]) AS t
  WHERE has_table_privilege('anon', t, 'SELECT,INSERT,UPDATE,DELETE')
     OR has_table_privilege('authenticated', t, 'SELECT,INSERT,UPDATE,DELETE')
  UNION ALL
  SELECT 9, 'A9  funcții proprii: nimic executabil de anon (nici prin PUBLIC)',
         CASE WHEN count(*) = 0 THEN 'OK' ELSE 'FAIL' END, string_agg(fn, ', ')
  FROM own_fn
  WHERE has_function_privilege('anon', oid, 'EXECUTE')
  UNION ALL
  SELECT 10, 'A10 funcții proprii: authenticated execută doar user_role/user_id/user_org_id',
         CASE WHEN count(*) = 0 THEN 'OK' ELSE 'FAIL' END, string_agg(fn, ', ')
  FROM own_fn
  WHERE has_function_privilege('authenticated', oid, 'EXECUTE')
    AND proname NOT IN ('user_role', 'user_id', 'user_org_id')
  UNION ALL
  SELECT 11, 'A11 helperii RLS executabili de authenticated (Realtime)',
         CASE WHEN has_function_privilege('authenticated', 'public.user_role()', 'EXECUTE')
               AND has_function_privilege('authenticated', 'public.user_id()', 'EXECUTE')
               AND has_function_privilege('authenticated', 'public.user_org_id()', 'EXECUTE')
              THEN 'OK' ELSE 'FAIL' END, NULL
  UNION ALL
  SELECT 12, 'A12 custom_access_token_hook: doar supabase_auth_admin',
         CASE WHEN has_function_privilege('supabase_auth_admin', 'public.custom_access_token_hook(jsonb)', 'EXECUTE')
               AND NOT has_function_privilege('anon', 'public.custom_access_token_hook(jsonb)', 'EXECUTE')
               AND NOT has_function_privilege('authenticated', 'public.custom_access_token_hook(jsonb)', 'EXECUTE')
              THEN 'OK' ELSE 'FAIL' END, NULL
  UNION ALL
  SELECT 13, 'A13 default privileges (postgres, public): fără anon/authenticated',
         CASE WHEN count(*) = 0 THEN 'OK' ELSE 'FAIL' END,
         string_agg(format('%s:%s', d.defaclobjtype, a.grantee::regrole), ', ')
  FROM pg_default_acl d
  CROSS JOIN LATERAL aclexplode(d.defaclacl) a
  WHERE d.defaclrole = 'postgres'::regrole
    AND d.defaclnamespace = 'public'::regnamespace
    AND a.grantee IN ('anon'::regrole, 'authenticated'::regrole)
  UNION ALL
  SELECT 13.5, 'A13b default global (postgres, funcții): rând prezent, fără PUBLIC',
         CASE WHEN EXISTS (SELECT 1 FROM pg_default_acl d
                           WHERE d.defaclrole = 'postgres'::regrole AND d.defaclnamespace = 0
                             AND d.defaclobjtype = 'f'
                             AND NOT EXISTS (SELECT 1 FROM aclexplode(d.defaclacl) a WHERE a.grantee = 0))
              THEN 'OK' ELSE 'FAIL' END, NULL
  UNION ALL
  SELECT 13.6, 'A13c PUBLIC: niciun grant pe tabelele/secvențele noastre',
         CASE WHEN count(*) = 0 THEN 'OK' ELSE 'FAIL' END, string_agg(DISTINCT rel, ', ')
  FROM own_rel
  CROSS JOIN LATERAL aclexplode((SELECT relacl FROM pg_class WHERE oid = own_rel.oid)) a
  WHERE a.grantee = 0
  UNION ALL
  SELECT 14, 'A14 trigger de gardă pe users: prezent, activ, SECURITY INVOKER',
         CASE WHEN count(*) = 1 THEN 'OK' ELSE 'FAIL' END, NULL
  FROM pg_trigger t JOIN pg_proc f ON f.oid = t.tgfoid
  WHERE t.tgrelid = 'public.users'::regclass AND t.tgname = 'trg_users_guard_privileged'
    AND t.tgenabled <> 'D' AND NOT f.prosecdef
  UNION ALL
  SELECT 15, 'A15 audit_logs / sync_idempotency / farmtrack_events: 0 politici, RLS on',
         CASE WHEN NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public'
                               AND tablename IN ('audit_logs', 'sync_idempotency', 'farmtrack_events'))
               AND NOT EXISTS (SELECT 1 FROM pg_class
                               WHERE oid IN ('public.audit_logs'::regclass, 'public.sync_idempotency'::regclass,
                                             'public.farmtrack_events'::regclass)
                                 AND NOT relrowsecurity)
              THEN 'OK' ELSE 'FAIL' END, NULL
  UNION ALL
  SELECT 16, 'A16 geofence_events / device_push_tokens: politici admin scopate pe org',
         CASE WHEN NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public'
                               AND policyname IN ('admin_all_ge', 'admin_tokens'))
               AND (SELECT count(*) FROM pg_policies WHERE schemaname = 'public'
                    AND policyname IN ('admin_org_geofence_events', 'admin_org_device_push_tokens')
                    AND qual LIKE '%user_org_id()%') = 2
              THEN 'OK' ELSE 'FAIL' END, NULL
  UNION ALL
  SELECT 17, 'A17 machines / delivery_destinations / parcels: politicile non-admin scopate pe org',
         CASE WHEN count(*) = 0 THEN 'OK' ELSE 'FAIL' END, string_agg(policyname, ', ')
  FROM pg_policies
  WHERE schemaname = 'public'
    AND policyname IN ('driver_read_machines', 'loader_op_read_machines', 'baler_op_read_machines',
                       'driver_read_delivery_dest',
                       'driver_read_parcels', 'loader_op_read_parcels', 'baler_op_read_parcels')
    AND qual NOT LIKE '%user_org_id()%'
  UNION ALL
  SELECT 18, 'A18 triggere de audit legacy (trg_*_audit) eliminate',
         CASE WHEN count(*) = 0 THEN 'OK' ELSE 'FAIL' END, string_agg(tgname, ', ')
  FROM pg_trigger
  WHERE tgname IN ('trg_trips_audit', 'trg_bale_loads_audit', 'trg_fuel_logs_audit', 'trg_task_assignments_audit')
    AND NOT tgisinternal
  UNION ALL
  SELECT 19, 'A19 audit_trigger_func redactează pin/password_hash/public_sign_token',
         CASE WHEN prosrc LIKE '%password_hash%' AND prosrc LIKE '%public_sign_token%' THEN 'OK' ELSE 'FAIL' END, NULL
  FROM pg_proc WHERE oid = 'public.audit_trigger_func()'::regprocedure
  UNION ALL
  SELECT 20, 'A20 trip_courses: security_invoker=true, fără anon/authenticated',
         CASE WHEN c.reloptions @> ARRAY['security_invoker=true']
               AND NOT has_table_privilege('anon', c.oid, 'SELECT')
               AND NOT has_table_privilege('authenticated', c.oid, 'SELECT')
              THEN 'OK' ELSE 'FAIL' END, NULL
  FROM pg_class c WHERE c.oid = to_regclass('public.trip_courses')
  UNION ALL
  SELECT 21, 'A21 RULE-urile audit_logs_no_update / no_delete există (append-only)',
         CASE WHEN count(*) = 2 THEN 'OK' ELSE 'FAIL — vezi purge-audit-sensitive-keys.sql, PASUL 4' END,
         string_agg(rulename, ', ')
  FROM pg_rules
  WHERE schemaname = 'public' AND tablename = 'audit_logs'
    AND rulename IN ('audit_logs_no_update', 'audit_logs_no_delete')
    AND definition ILIKE '%DO INSTEAD NOTHING%'
  UNION ALL
  SELECT 22, 'A22 (N05) obiecte PostGIS încă accesibile lui anon/authenticated',
         CASE WHEN count(*) = 0 THEN 'OK' ELSE 'WARN' END, string_agg(rel, ', ')
  FROM foreign_rel
  WHERE has_table_privilege('anon', oid, 'SELECT,INSERT,UPDATE,DELETE')
     OR has_table_privilege('authenticated', oid, 'SELECT,INSERT,UPDATE,DELETE')
) s
ORDER BY ord;

\echo '== A23. user_role() la runtime (ca postgres, claims de admin): înainte de 00104 = STRICAT (așteptat), după 00104 = admin'
DO $$
BEGIN
  PERFORM set_config('request.jwt.claims', '{"app_metadata":{"role":"admin"}}', true);
  BEGIN
    RAISE NOTICE 'A23 user_role() = %', public.user_role()::text;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'A23 user_role() STRICAT: % (normal înainte de 00104)', SQLERRM;
  END;
  PERFORM set_config('request.jwt.claims', '', true);
END $$;

\echo '== B. Teste ca authenticated, cu claims de admin'
-- Un admin real (doar id + org, nu se afișează nimic); dacă nu există, UUID-uri nule.
DO $$
DECLARE
  v_id  uuid;
  v_org uuid;
BEGIN
  IF NOT pg_has_role(current_user, 'authenticated', 'MEMBER') THEN
    RAISE EXCEPTION '% nu e membru al rolului authenticated — SET ROLE imposibil; verificările B/C nu pot rula', current_user;
  END IF;
  SELECT u.id, u.organization_id INTO v_id, v_org
  FROM public.users u
  WHERE u.role::text = 'admin' AND u.deleted_at IS NULL AND u.organization_id IS NOT NULL
  ORDER BY u.created_at
  LIMIT 1;
  PERFORM set_config('verify.admin_id',  coalesce(v_id::text,  '00000000-0000-0000-0000-000000000000'), true);
  PERFORM set_config('verify.admin_org', coalesce(v_org::text, '00000000-0000-0000-0000-000000000000'), true);
  PERFORM set_config('request.jwt.claims',
    json_build_object(
      'sub', current_setting('verify.admin_id'),
      'role', 'authenticated',
      'app_metadata', json_build_object('role', 'admin',
                                        'organization_id', current_setting('verify.admin_org'))
    )::text,
    true);
END $$;

SET LOCAL ROLE authenticated;

-- B1: escaladarea F11 pe calea directă (Data API) — trebuie refuzată de grant-uri.
DO $$
DECLARE
  n bigint;
BEGIN
  UPDATE public.users SET role = 'super_admin' WHERE id = current_setting('verify.admin_id')::uuid;
  GET DIAGNOSTICS n = ROW_COUNT;
  RAISE NOTICE 'FAIL B1 UPDATE users.role -> super_admin a TRECUT ca authenticated (% rânduri; anulat de ROLLBACK)', n;
EXCEPTION
  WHEN insufficient_privilege THEN RAISE NOTICE 'OK   B1 UPDATE users.role refuzat: %', SQLERRM;
  WHEN OTHERS THEN RAISE NOTICE 'FAIL B1 eroare neașteptată (%): %', SQLSTATE, SQLERRM;
END $$;

-- B2..B10: citiri interzise. B9/B10: secretul de semnare CMR (coloană exclusă
-- din grant-ul pe trips); `SELECT *` pe trips cade tot din cauza lui — normal,
-- niciun client nu citește trips direct (backend-ul e postgres).
DO $$
DECLARE
  v_q     text;
  v_label text;
BEGIN
  FOR v_label, v_q IN
    SELECT * FROM (VALUES
      ('B2 SELECT users.pin',                'SELECT pin FROM public.users LIMIT 1'),
      ('B3 SELECT users.password_hash',      'SELECT password_hash FROM public.users LIMIT 1'),
      ('B4 SELECT audit_logs',               'SELECT 1 FROM public.audit_logs LIMIT 1'),
      ('B5 SELECT sync_idempotency',         'SELECT 1 FROM public.sync_idempotency LIMIT 1'),
      ('B6 SELECT device_push_tokens',       'SELECT 1 FROM public.device_push_tokens LIMIT 1'),
      ('B7 EXECUTE custom_access_token_hook','SELECT public.custom_access_token_hook(''{}''::jsonb)'),
      ('B9 SELECT trips.public_sign_token',  'SELECT public_sign_token FROM public.trips LIMIT 1'),
      ('B10 SELECT * FROM trips',            'SELECT * FROM public.trips LIMIT 1')
    ) AS v(lbl, qry)
  LOOP
    BEGIN
      EXECUTE v_q;
      RAISE NOTICE 'FAIL % a reușit ca authenticated', v_label;
    EXCEPTION
      WHEN insufficient_privilege THEN RAISE NOTICE 'OK   % refuzat: %', v_label, SQLERRM;
      WHEN OTHERS THEN RAISE NOTICE 'FAIL % eroare neașteptată (%): %', v_label, SQLSTATE, SQLERRM;
    END;
  END LOOP;
END $$;

-- B8a: Realtime — cele 9 tabele + coloanele users permise trebuie să fie citibile.
-- `SELECT 1 FROM t` nu referă nicio coloană, deci trece și cu grant doar pe
-- coloane (trips) — exact ca verificarea RLS a Realtime (`select 1 … where id=`).
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'public.trips', 'public.trip_requests', 'public.task_assignments', 'public.alerts',
    'public.parcel_daily_status', 'public.delivery_destinations', 'public.geofence_events',
    'public.machines', 'public.fuel_logs']
  LOOP
    BEGIN
      EXECUTE format('SELECT count(*) FROM (SELECT 1 FROM %s LIMIT 5) s', t);
      RAISE NOTICE 'OK   B8a SELECT % (Realtime)', t;
    EXCEPTION
      WHEN insufficient_privilege THEN
        RAISE NOTICE 'FAIL B8a SELECT % refuzat — Realtime s-ar strica: %', t, SQLERRM;
      WHEN OTHERS THEN
        IF SQLERRM LIKE '%return type mismatch%' THEN
          RAISE NOTICE 'OK*  B8a SELECT % — privilegii OK; user_role() încă stricat (normal înainte de 00104)', t;
        ELSE
          RAISE NOTICE 'FAIL B8a SELECT % eroare neașteptată (%): %', t, SQLSTATE, SQLERRM;
        END IF;
    END;
  END LOOP;

  BEGIN
    PERFORM id, organization_id, role, deleted_at, assigned_machine_id, assigned_delivery_destination_id
    FROM public.users LIMIT 5;
    RAISE NOTICE 'OK   B8a SELECT coloanele permise din users';
  EXCEPTION
    WHEN insufficient_privilege THEN RAISE NOTICE 'FAIL B8a coloanele permise din users refuzate: %', SQLERRM;
    WHEN OTHERS THEN
      IF SQLERRM LIKE '%return type mismatch%' THEN
        RAISE NOTICE 'OK*  B8a coloanele permise din users — privilegii OK; user_role() încă stricat';
      ELSE
        RAISE NOTICE 'FAIL B8a users eroare neașteptată (%): %', SQLSTATE, SQLERRM;
      END IF;
  END;
END $$;

-- B8b/B8c: trigger-ul de gardă, cu grant-uri TEMPORARE (anulate de ROLLBACK).
RESET ROLE;
GRANT INSERT, UPDATE ON public.users TO authenticated;
SET LOCAL ROLE authenticated;

DO $$
BEGIN
  -- BEFORE INSERT rulează înaintea WITH CHECK-ului RLS, deci testul nu depinde de user_role().
  INSERT INTO public.users (email, full_name, role, organization_id)
  VALUES ('verify-00102@example.invalid', 'verify-00102', 'super_admin', current_setting('verify.admin_org')::uuid);
  RAISE NOTICE 'FAIL B8b INSERT cu role=super_admin a TRECUT ca authenticated (anulat de ROLLBACK)';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLERRM LIKE 'users_guard:%' THEN
      RAISE NOTICE 'OK   B8b INSERT super_admin oprit de trigger: %', SQLERRM;
    ELSE
      RAISE NOTICE 'FAIL B8b INSERT oprit de altceva decât trigger-ul (%): %', SQLSTATE, SQLERRM;
    END IF;
END $$;

DO $$
DECLARE
  n bigint;
BEGIN
  -- UPDATE trece întâi prin USING-ul RLS (user_role()), apoi prin trigger.
  UPDATE public.users SET role = 'super_admin' WHERE id = current_setting('verify.admin_id')::uuid;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n = 0 THEN
    RAISE NOTICE 'SKIP B8c UPDATE role: 0 rânduri vizibile (niciun admin găsit sau RLS a filtrat)';
  ELSE
    RAISE NOTICE 'FAIL B8c UPDATE role -> super_admin a TRECUT cu grant UPDATE (% rânduri; anulat de ROLLBACK)', n;
  END IF;
EXCEPTION
  WHEN OTHERS THEN
    IF SQLERRM LIKE 'users_guard:%' THEN
      RAISE NOTICE 'OK   B8c UPDATE role oprit de trigger: %', SQLERRM;
    ELSIF SQLERRM LIKE '%return type mismatch%' THEN
      RAISE NOTICE 'SKIP B8c UPDATE role: RLS cade înaintea trigger-ului (user_role() stricat) — rerulează după 00104';
    ELSE
      RAISE NOTICE 'FAIL B8c eroare neașteptată (%): %', SQLSTATE, SQLERRM;
    END IF;
END $$;

\echo '== C. Teste ca anon'
RESET ROLE;
SET LOCAL ROLE anon;
DO $$
DECLARE
  v_q     text;
  v_label text;
BEGIN
  FOR v_label, v_q IN
    SELECT * FROM (VALUES
      ('C1 anon SELECT trips',         'SELECT 1 FROM public.trips LIMIT 1'),
      ('C2 anon SELECT users',         'SELECT id FROM public.users LIMIT 1'),
      ('C3 anon SELECT audit_logs',    'SELECT 1 FROM public.audit_logs LIMIT 1'),
      ('C4 anon SELECT trip_courses',  'SELECT 1 FROM public.trip_courses LIMIT 1'),
      ('C5 anon EXECUTE user_role()',  'SELECT public.user_role()')
    ) AS v(lbl, qry)
  LOOP
    BEGIN
      EXECUTE v_q;
      RAISE NOTICE 'FAIL % a reușit ca anon', v_label;
    EXCEPTION
      WHEN insufficient_privilege THEN RAISE NOTICE 'OK   % refuzat: %', v_label, SQLERRM;
      WHEN OTHERS THEN RAISE NOTICE 'FAIL % eroare neașteptată (%): %', v_label, SQLSTATE, SQLERRM;
    END;
  END LOOP;
END $$;

RESET ROLE;
ROLLBACK;
\echo '== Gata (ROLLBACK). Așteptat: A* = OK (A22 poate fi WARN), B*/C* = OK; înainte de 00104 B8a poate fi OK* și B8c SKIP.'
\echo '== Realtime end-to-end: deschide admin-web, modifică o cursă; după 00104 + 00108 update-ul trebuie să apară live.'
