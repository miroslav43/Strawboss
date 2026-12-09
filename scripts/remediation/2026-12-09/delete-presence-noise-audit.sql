-- scripts/remediation/2026-12-09/delete-presence-noise-audit.sql
-- F58 — șterge din audit_logs rândurile-zgomot generate de ping-urile de
-- prezență pe users (UPDATE-uri care au schimbat doar last_seen_at /
-- updated_at / sync_version). Diag 2026-12-09: ~700k din cele ~820k rânduri.
--
-- !!! ÎN AȘTEPTAREA APROBĂRII EXPLICITE A UTILIZATORULUI !!!
-- Scris la cererea review-ului D1, NELEGAT de nimic: nu e apelat de vreun
-- runner, migrație sau job. Ștergerea e IREVERSIBILĂ (în afara backup-urilor /
-- PITR). Aplicarea cere AMBELE variabile: -v apply=1 -v approved=1; fără
-- approved=1 scriptul refuză chiar și cu apply=1.
--
-- CRITERIUL:
--     table_name = 'users' AND operation = 'update'
--     AND changed_fields @> {last_seen_at}
--     AND changed_fields <@ {last_seen_at, updated_at, sync_version}
--   Un rând care consemnează o schimbare de PIN / parolă NU se califică
--   niciodată: numele coloanei rămâne în changed_fields (00102 §1 și purjarea
--   redactează doar VALORILE — review D1-m3), deci {pin, …} / {password_hash, …}
--   nu e submulțime a zgomotului, nici împreună cu last_seen_at în același
--   UPDATE. Condiția „conține last_seen_at" e plasă în plus: un ping de prezență
--   schimbă mereu last_seen_at, deci se șterge doar ce e sigur prezență; rămân
--   no-op-urile pure ({updated_at, sync_version} sau {}), puține. Rândurile cu
--   changed_fields NULL nu se califică.
--   PRECONDIȚIE: 00102 aplicată (audit_trigger_func nu mai scrie zgomotul),
--   altfel rândurile s-ar umple la loc. Scriptul verifică singur.
--
-- RULARE — fereastră liniștită, NICIODATĂ cu --single-transaction:
--   1) dry-run (implicit, doar citire, un full scan):
--        psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -f scripts/remediation/2026-12-09/delete-presence-noise-audit.sql
--   2) aplicare (DOAR după aprobare):
--        ... -v apply=1 -v approved=1
--   3) reluare: ... -v apply=1 -v approved=1 -v start_block=N  (din ultimul
--      „resume with start_block=" afișat)
--   Opționale: -v batch_blocks=2000, -v stop_block=N, -v sleep_ms=500.
--
-- RULE-UL audit_logs_no_delete — exact ca la purjare: fiecare lot e O SINGURĂ
-- tranzacție DROP RULE -> DELETE -> CREATE RULE -> COMMIT (DDL tranzacțional:
-- nimeni nu vede tabela fără RULE; un lot căzut se anulează cu RULE-ul neatins).
-- PASUL 4 îl recreează doar dacă lipsește și verifică ambele RULE-uri.
-- NU rula în paralel cu purjarea sau cu 00107 (aceleași lock-uri pe audit_logs). Pe durata unui lot
-- audit_logs e ACCESS EXCLUSIVE câteva secunde (scrierile auditate așteaptă).
--
-- DISC: DELETE nu crește heap-ul (doar marchează rânduri moarte); WAL moderat.
-- Spațiul devine refolosibil după VACUUM (PASUL 5); fișierul nu se micșorează
-- (doar VACUUM FULL / pg_repack — neincluse).
\set ON_ERROR_STOP 1
\pset pager off
\if :{?apply}
\else
  \set apply 0
\endif
\if :{?approved}
\else
  \set approved 0
\endif
\if :{?start_block}
\else
  \set start_block 0
\endif
\if :{?stop_block}
\else
  \set stop_block -1
\endif
\if :{?batch_blocks}
\else
  \set batch_blocks 2000
\endif
\if :{?sleep_ms}
\else
  \set sleep_ms 500
\endif

SET application_name = 'strawboss-delete-presence-noise-f58';
SET statement_timeout = 0;                     -- doar în această sesiune
SET idle_in_transaction_session_timeout = 0;
SET lock_timeout = '5s';

-- ============================================================
-- PASUL 0 — precondiții.
-- ============================================================
DO $$
DECLARE
  v_src text := (SELECT prosrc FROM pg_proc WHERE oid = 'public.audit_trigger_func()'::regprocedure);
BEGIN
  IF position('last_seen_at' IN v_src) = 0 OR position('password_hash' IN v_src) = 0 THEN
    RAISE EXCEPTION 'audit_trigger_func nu e versiunea din 00102 (fără zgomot de prezență) — aplică întâi 00102_security_lockdown.sql';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_rules WHERE schemaname = 'public' AND tablename = 'audit_logs'
                 AND rulename = 'audit_logs_no_delete') THEN
    RAISE WARNING 'audit_logs_no_delete LIPSEȘTE deja la start — va fi recreat la PASUL 4 (doar cu apply=1)';
  END IF;
END $$;

-- ============================================================
-- PASUL 1 — DRY-RUN: ce s-ar șterge (doar citire, full scan).
-- ============================================================
\echo '== PASUL 1: rânduri-zgomot de prezență pe users (criteriul strict din antet)'
SELECT count(*)                                         AS rows_to_delete,
       min(created_at)                                  AS oldest,
       max(created_at)                                  AS newest,
       count(*) FILTER (WHERE created_at >= now() - interval '1 day') AS last_24h
FROM public.audit_logs
WHERE table_name = 'users'
  AND operation = 'update'
  AND changed_fields @> ARRAY['last_seen_at']::text[]
  AND changed_fields <@ ARRAY['last_seen_at', 'updated_at', 'sync_version']::text[];

\echo '== rânduri users/update păstrate (orice altă schimbare, inclusiv cele fără last_seen_at):'
SELECT count(*) AS users_update_rows_kept
FROM public.audit_logs
WHERE table_name = 'users'
  AND operation = 'update'
  AND NOT (changed_fields IS NOT NULL
           AND changed_fields @> ARRAY['last_seen_at']::text[]
           AND changed_fields <@ ARRAY['last_seen_at', 'updated_at', 'sync_version']::text[]);

SELECT pg_size_pretty(pg_relation_size('public.audit_logs'))       AS heap,
       pg_size_pretty(pg_total_relation_size('public.audit_logs')) AS total_with_toast_and_indexes,
       pg_relation_size('public.audit_logs') / current_setting('block_size')::bigint AS heap_blocks,
       pg_size_pretty(pg_database_size(current_database()))         AS database_size;

\echo '== Planul unui lot (trebuie să conțină „Tid Range Scan", nu „Seq Scan"):'
EXPLAIN (COSTS OFF)
SELECT 1 FROM public.audit_logs
WHERE ctid >= '(0,0)'::tid AND ctid < '(2000,0)'::tid
  AND table_name = 'users' AND operation = 'update'
  AND changed_fields @> ARRAY['last_seen_at']::text[]
  AND changed_fields <@ ARRAY['last_seen_at', 'updated_at', 'sync_version']::text[];

\if :apply
\if :approved
\else
\echo '!!! apply=1 fără approved=1: ștergerea e în așteptarea aprobării explicite a utilizatorului. Nimic nu a fost modificat.'
DO $$ BEGIN RAISE EXCEPTION 'refuzat: lipsește -v approved=1 (aprobare explicită a utilizatorului)'; END $$;
\endif

-- ============================================================
-- PASUL 2 — procedura (temporară, dispare la închiderea sesiunii).
-- ============================================================
CREATE OR REPLACE PROCEDURE pg_temp.delete_presence_noise_audit(
  p_start_block  bigint,
  p_stop_block   bigint,   -- < 0 => până la sfârșitul tabelei (măsurat la start)
  p_batch_blocks integer,
  p_sleep_ms     integer
)
LANGUAGE plpgsql
AS $proc$
DECLARE
  c_noise  CONSTANT text[] := ARRAY['last_seen_at', 'updated_at', 'sync_version'];
  c_must   CONSTANT text[] := ARRAY['last_seen_at'];
  v_end    bigint;
  v_from   bigint := greatest(p_start_block, 0);
  v_to     bigint;
  v_rows   bigint;
  v_total  bigint := 0;
  v_t0     timestamptz := clock_timestamp();
BEGIN
  IF p_batch_blocks IS NULL OR p_batch_blocks < 1 THEN
    RAISE EXCEPTION 'batch_blocks invalid: %', p_batch_blocks;
  END IF;

  -- După 00102 nu mai apar rânduri-zgomot noi: limita fixă e corectă.
  v_end := pg_relation_size('public.audit_logs') / current_setting('block_size')::bigint;
  IF p_stop_block >= 0 THEN
    v_end := least(v_end, p_stop_block);
  END IF;
  RAISE NOTICE 'delete: blocuri [% , %) în loturi de % blocuri', v_from, v_end, p_batch_blocks;

  WHILE v_from < v_end LOOP
    v_to := least(v_from + p_batch_blocks, v_end);

    -- Un lot = o tranzacție. RULE-ul lipsește doar în interiorul ei.
    EXECUTE 'DROP RULE IF EXISTS audit_logs_no_delete ON public.audit_logs';

    EXECUTE $del$
      DELETE FROM public.audit_logs
       WHERE ctid >= $1 AND ctid < $2
         AND table_name = 'users'
         AND operation = 'update'
         AND changed_fields @> $3
         AND changed_fields <@ $4
    $del$
    USING format('(%s,0)', v_from)::tid, format('(%s,0)', v_to)::tid, c_must, c_noise;
    GET DIAGNOSTICS v_rows = ROW_COUNT;

    -- Recreat exact ca în 00005_audit_and_sync.sql, ÎNAINTE de COMMIT.
    EXECUTE 'CREATE RULE audit_logs_no_delete AS ON DELETE TO public.audit_logs DO INSTEAD NOTHING';

    COMMIT;

    v_total := v_total + v_rows;
    RAISE NOTICE 'delete: blocuri [%, %) gata, % rânduri în lot, % total, % scurs — resume with start_block=%',
      v_from, v_to, v_rows, v_total, clock_timestamp() - v_t0, v_to;
    v_from := v_to;

    IF p_sleep_ms > 0 AND v_from < v_end THEN
      PERFORM pg_sleep(p_sleep_ms / 1000.0);
      COMMIT;  -- nu ține un snapshot deschis între loturi
    END IF;
  END LOOP;

  RAISE NOTICE 'delete: TERMINAT — % rânduri șterse în %', v_total, clock_timestamp() - v_t0;
END
$proc$;

-- ============================================================
-- PASUL 3 — ștergerea în loturi. ON_ERROR_STOP oprit DOAR aici, ca PASUL 4
-- să ruleze și dacă CALL-ul cade.
-- ============================================================
\echo '== PASUL 3: ștergere în loturi (Ctrl-C oprește lotul curent fără efect; se reia cu start_block)'
\set ON_ERROR_STOP 0
CALL pg_temp.delete_presence_noise_audit(:start_block, :stop_block, :batch_blocks, :sleep_ms);
\set delete_failed :ERROR
\set ON_ERROR_STOP 1
\endif

-- ============================================================
-- PASUL 4 — FINAL, OBLIGATORIU: RULE-ul (re)asigurat (doar cu apply=1) și
-- verificarea ambelor RULE-uri la fiecare execuție, inclusiv dry-run.
-- ============================================================
\echo '== PASUL 4: RULE-urile audit_logs (re)asigurate dacă lipsesc + verificare'
-- Recreat DOAR dacă lipsește din pg_rules — fără CREATE OR REPLACE necondiționat
-- (ar lua ACCESS EXCLUSIVE pe audit_logs degeaba; review D1-m6).
\if :apply
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_rules WHERE schemaname = 'public' AND tablename = 'audit_logs'
                 AND rulename = 'audit_logs_no_delete' AND definition ILIKE '%DO INSTEAD NOTHING%') THEN
    RAISE WARNING 'audit_logs_no_delete lipsea — recreat';
    CREATE OR REPLACE RULE audit_logs_no_delete AS ON DELETE TO public.audit_logs DO INSTEAD NOTHING;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_rules WHERE schemaname = 'public' AND tablename = 'audit_logs'
                 AND rulename = 'audit_logs_no_update' AND definition ILIKE '%DO INSTEAD NOTHING%') THEN
    RAISE WARNING 'audit_logs_no_update lipsea — recreat';
    CREATE OR REPLACE RULE audit_logs_no_update AS ON UPDATE TO public.audit_logs DO INSTEAD NOTHING;
  END IF;
END $$;
\endif

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_rules
                 WHERE schemaname = 'public' AND tablename = 'audit_logs'
                   AND rulename = 'audit_logs_no_delete'
                   AND definition ILIKE '%DO INSTEAD NOTHING%') THEN
    RAISE EXCEPTION 'audit_logs_no_delete LIPSEȘTE — rulează: CREATE OR REPLACE RULE audit_logs_no_delete AS ON DELETE TO public.audit_logs DO INSTEAD NOTHING;';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_rules
                 WHERE schemaname = 'public' AND tablename = 'audit_logs'
                   AND rulename = 'audit_logs_no_update'
                   AND definition ILIKE '%DO INSTEAD NOTHING%') THEN
    RAISE EXCEPTION 'audit_logs_no_update LIPSEȘTE — rulează: CREATE OR REPLACE RULE audit_logs_no_update AS ON UPDATE TO public.audit_logs DO INSTEAD NOTHING;';
  END IF;
  RAISE NOTICE 'OK: audit_logs_no_update și audit_logs_no_delete prezente (audit_logs e din nou append-only)';
END $$;

\if :apply
\if :delete_failed
  \echo '!!! PASUL 3 s-a oprit înainte de final (vezi eroarea de mai sus). RULE-ul e la locul lui.'
  \echo '!!! Reia cu: -v apply=1 -v approved=1 -v start_block=<ultimul „resume with start_block=" afișat>'
DO $$ BEGIN RAISE EXCEPTION 'ștergere incompletă — reia cu start_block (RULE-ul este prezent)'; END $$;
\endif

-- ============================================================
-- PASUL 5 — VACUUM (ANALYZE): spațiul rândurilor șterse devine refolosibil.
-- ============================================================
\echo '== PASUL 5: VACUUM (ANALYZE) public.audit_logs (câteva minute)'
VACUUM (ANALYZE) public.audit_logs;

-- ============================================================
-- PASUL 6 — control: 0 rânduri rămase (cu stop_block=N, firesc, mai rămân).
-- ============================================================
\echo '== PASUL 6: rânduri-zgomot rămase (așteptat: 0)'
SELECT count(*) AS rows_still_matching
FROM public.audit_logs
WHERE table_name = 'users'
  AND operation = 'update'
  AND changed_fields @> ARRAY['last_seen_at']::text[]
  AND changed_fields <@ ARRAY['last_seen_at', 'updated_at', 'sync_version']::text[];

SELECT pg_size_pretty(pg_total_relation_size('public.audit_logs')) AS total_after,
       n_live_tup, n_dead_tup, last_vacuum
FROM pg_stat_user_tables
WHERE relid = 'public.audit_logs'::regclass;
\else
\echo '== DRY-RUN terminat. Nimic nu a fost modificat. Aplicarea cere aprobarea utilizatorului: -v apply=1 -v approved=1'
\endif
