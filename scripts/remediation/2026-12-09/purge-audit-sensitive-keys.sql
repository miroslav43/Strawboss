-- scripts/remediation/2026-12-09/purge-audit-sensitive-keys.sql
-- F12 — scoate VALORILE pin / password_hash / public_sign_token din istoricul
-- audit_logs (cheile din old_values / new_values). changed_fields NU se atinge:
-- numele coloanei („pin s-a schimbat") nu e secret și rămâne auditabil — la fel
-- ca în audit_trigger_func din 00102 (review D1-m3). Decizia utilizatorului:
-- DOAR purjare, fără rotirea PIN-urilor. Backup-urile / PITR anterioare rămân
-- material compromis (risc asumat).
--
-- Dimensiune (diag 2026-12-09): audit_logs 1.826 MB / 820.559 rânduri;
-- 711.102 rânduri users cu pin + password_hash, 17.524 rânduri trips cu
-- public_sign_token.
--
-- PRECONDIȚIE: 00102_security_lockdown.sql aplicată (altfel rândurile noi ar
-- continua să aducă PIN-uri). Scriptul verifică singur.
--
-- RULARE — într-o fereastră liniștită (noaptea), NICIODATĂ cu --single-transaction
-- (procedura face COMMIT pe fiecare lot, iar VACUUM nu poate rula în tranzacție):
--   1) dry-run (implicit, doar citire; un full scan de ~1-3 min):
--        psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -f scripts/remediation/2026-12-09/purge-audit-sensitive-keys.sql
--   2) aplicare:
--        psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -v apply=1 -f scripts/remediation/2026-12-09/purge-audit-sensitive-keys.sql
--   3) reluare după o întrerupere, din ultimul bloc raportat („resume with start_block=N"):
--        ... -v apply=1 -v start_block=N
--   Opționale: -v batch_blocks=2000 (blocuri de 8 kB pe lot, ~4,5 rânduri/bloc
--   => ~9k rânduri/lot), -v stop_block=N (procesează doar [start_block, N) —
--   pentru rulare pe bucăți cu VACUUM între ele, dacă discul e strâmt),
--   -v sleep_ms=500 (pauză între loturi).
--   RECOMANDAT pe prod: nu rula direct, ci prin purge-audit-run.sh (același
--   director) — bucăți de N blocuri, VACUUM între ele, oprire automată dacă
--   baza crește peste o limită, reluare din fișierul de stare. Runner-ul trece
--   -v runner=1: se sar numărătorile pe toată tabela (PASUL 1, PASUL 6) și
--   VACUUM-ul (PASUL 5), pe care le face el o singură dată / între bucăți.
--   NU rula în paralel cu 00102 / 00107 / delete-presence-noise-audit.sql.
--
-- DE CE NU SE POATE „UITA" RULE-UL audit_logs_no_update:
--   Fiecare lot e O SINGURĂ tranzacție: DROP RULE -> UPDATE -> CREATE RULE ->
--   COMMIT. DDL-ul e tranzacțional, deci nicio altă sesiune nu vede vreodată
--   tabela fără RULE, iar dacă lotul cade (eroare, Ctrl-C, conexiune pierdută)
--   tranzacția se anulează cu RULE-ul neatins. Pasul 4 recreează oricum RULE-ul
--   (idempotent) și se termină cu o verificare care aruncă eroare dacă lipsește.
--   Cost: în timpul unui lot audit_logs e blocată ACCESS EXCLUSIVE (câteva
--   secunde) => scrierile auditate din aplicație (curse, încărcări, task-uri …)
--   așteaptă lotul. După 00102 ping-urile de prezență nu mai scriu în audit_logs,
--   deci noaptea practic nimic nu așteaptă. Dacă un lot nu obține lock-ul în
--   lock_timeout (5 s), procedura se oprește curat și se reia cu start_block.
--
-- DISC ȘI WAL:
--   * UPDATE scrie versiuni noi ale rândurilor (jsonb TOAST inclus) => heap-ul
--     poate crește temporar cu până la ~1,4 GB până la VACUUM; spațiul vechi
--     devine refolosibil după VACUUM, dar fișierul NU se micșorează (doar
--     VACUUM FULL / pg_repack, care blochează tabela minute întregi — nu e
--     inclus). Verifică spațiul liber în dashboard-ul Supabase înainte; pe disc
--     strâmt rulează pe bucăți (stop_block) cu VACUUM între ele (scriptul face
--     VACUUM la final la fiecare rulare).
--   * WAL estimat 2-4 GB; sloturile Realtime sunt active (WAL reținut 58 kB),
--     deci se consumă. Decodarea logică va avea puțin de lucru în plus.
\set ON_ERROR_STOP 1
\pset pager off
\if :{?apply}
\else
  \set apply 0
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
\if :{?runner}
\else
  \set runner 0
\endif

SET application_name = 'strawboss-purge-audit-f12';
SET statement_timeout = 0;                     -- doar în această sesiune
SET idle_in_transaction_session_timeout = 0;
SET lock_timeout = '5s';

-- ============================================================
-- PASUL 0 — precondiții (00102 live, RULE-urile prezente la start).
-- ============================================================
DO $$
BEGIN
  IF position('password_hash' IN (SELECT prosrc FROM pg_proc
                                  WHERE oid = 'public.audit_trigger_func()'::regprocedure)) = 0 THEN
    RAISE EXCEPTION 'audit_trigger_func nu e versiunea care redactează — aplică întâi 00102_security_lockdown.sql';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_rules WHERE schemaname = 'public' AND tablename = 'audit_logs'
                 AND rulename = 'audit_logs_no_update') THEN
    RAISE WARNING 'audit_logs_no_update LIPSEȘTE deja la start — va fi recreat la PASUL 4';
  END IF;
END $$;

-- ============================================================
-- PASUL 1 — DRY-RUN: câte rânduri au chei sensibile (doar citire, full scan).
-- ============================================================
\if :runner
\echo '== PASUL 1: sărit (runner=1 — numărătoarea pe toată tabela o face runner-ul o singură dată)'
\else
\echo '== PASUL 1: rânduri cu chei sensibile (înainte)'
SELECT table_name,
       count(*) AS rows_with_keys,
       count(*) FILTER (WHERE old_values ? 'pin' OR new_values ? 'pin') AS with_pin,
       count(*) FILTER (WHERE old_values ? 'password_hash' OR new_values ? 'password_hash') AS with_password_hash,
       count(*) FILTER (WHERE old_values ? 'public_sign_token' OR new_values ? 'public_sign_token') AS with_sign_token
FROM public.audit_logs
WHERE old_values ?| ARRAY['pin', 'password_hash', 'public_sign_token']
   OR new_values ?| ARRAY['pin', 'password_hash', 'public_sign_token']
GROUP BY table_name
ORDER BY table_name;
\endif

SELECT pg_size_pretty(pg_relation_size('public.audit_logs'))       AS heap,
       pg_size_pretty(pg_total_relation_size('public.audit_logs')) AS total_with_toast_and_indexes,
       pg_relation_size('public.audit_logs') / current_setting('block_size')::bigint AS heap_blocks,
       pg_size_pretty(pg_database_size(current_database()))         AS database_size;

\if :runner
\else
\echo '== Planul unui lot (trebuie să conțină „Tid Range Scan", nu „Seq Scan"):'
EXPLAIN (COSTS OFF)
SELECT 1 FROM public.audit_logs
WHERE ctid >= '(0,0)'::tid AND ctid < '(2000,0)'::tid
  AND (old_values ?| ARRAY['pin'] OR new_values ?| ARRAY['pin']);
\endif

\if :apply
-- ============================================================
-- PASUL 2 — procedura (temporară, dispare la închiderea sesiunii).
--   Creată ÎNAINTE de orice modificare: o eroare de sintaxă aici nu poate lăsa
--   nimic pe jumătate. Fără clauză SET (incompatibilă cu COMMIT în procedură).
-- ============================================================
CREATE OR REPLACE PROCEDURE pg_temp.purge_audit_sensitive_keys(
  p_start_block  bigint,
  p_stop_block   bigint,   -- < 0 => până la sfârșitul tabelei (măsurat la start)
  p_batch_blocks integer,
  p_sleep_ms     integer
)
LANGUAGE plpgsql
AS $proc$
DECLARE
  c_keys  CONSTANT text[] := ARRAY['pin', 'password_hash', 'public_sign_token'];
  v_end   bigint;
  v_from  bigint := greatest(p_start_block, 0);
  v_to    bigint;
  v_rows  bigint;
  v_total bigint := 0;
  v_t0    timestamptz := clock_timestamp();
BEGIN
  IF p_batch_blocks IS NULL OR p_batch_blocks < 1 THEN
    RAISE EXCEPTION 'batch_blocks invalid: %', p_batch_blocks;
  END IF;

  -- Rândurile scrise după start sunt deja curate (00102): limita fixă e corectă.
  v_end := pg_relation_size('public.audit_logs') / current_setting('block_size')::bigint;
  IF p_stop_block >= 0 THEN
    v_end := least(v_end, p_stop_block);
  END IF;
  RAISE NOTICE 'purge: blocuri [% , %) în loturi de % blocuri', v_from, v_end, p_batch_blocks;

  WHILE v_from < v_end LOOP
    v_to := least(v_from + p_batch_blocks, v_end);

    -- Un lot = o tranzacție. RULE-ul lipsește doar în interiorul ei.
    EXECUTE 'DROP RULE IF EXISTS audit_logs_no_update ON public.audit_logs';

    EXECUTE $upd$
      UPDATE public.audit_logs
         SET old_values = old_values - $1,
             new_values = new_values - $1
       WHERE ctid >= $2 AND ctid < $3
         -- idempotent: a row already purged no longer qualifies
         AND (old_values ?| $1 OR new_values ?| $1)
    $upd$
    USING c_keys, format('(%s,0)', v_from)::tid, format('(%s,0)', v_to)::tid;
    GET DIAGNOSTICS v_rows = ROW_COUNT;

    -- Recreat exact ca în 00005_audit_and_sync.sql, ÎNAINTE de COMMIT.
    EXECUTE 'CREATE RULE audit_logs_no_update AS ON UPDATE TO public.audit_logs DO INSTEAD NOTHING';

    COMMIT;

    v_total := v_total + v_rows;
    RAISE NOTICE 'purge: blocuri [%, %) gata, % rânduri în lot, % total, % scurs — resume with start_block=%',
      v_from, v_to, v_rows, v_total, clock_timestamp() - v_t0, v_to;
    v_from := v_to;

    IF p_sleep_ms > 0 AND v_from < v_end THEN
      PERFORM pg_sleep(p_sleep_ms / 1000.0);
      COMMIT;  -- nu ține un snapshot deschis între loturi
    END IF;
  END LOOP;

  RAISE NOTICE 'purge: TERMINAT — % rânduri curățate în %', v_total, clock_timestamp() - v_t0;
END
$proc$;

-- ============================================================
-- PASUL 3 — purjarea în loturi. ON_ERROR_STOP oprit DOAR aici, ca PASUL 4
-- (recrearea + verificarea RULE-ului) să ruleze și dacă CALL-ul cade.
-- ============================================================
\echo '== PASUL 3: purjare în loturi (Ctrl-C oprește lotul curent fără efect; se reia cu start_block)'
\set ON_ERROR_STOP 0
CALL pg_temp.purge_audit_sensitive_keys(:start_block, :stop_block, :batch_blocks, :sleep_ms);
\set purge_failed :ERROR
\set ON_ERROR_STOP 1
\endif

-- ============================================================
-- PASUL 4 — FINAL, OBLIGATORIU. Cu apply=1 un RULE e recreat (exact ca în
-- 00005) DOAR dacă lipsește din pg_rules — fără CREATE OR REPLACE necondiționat,
-- care ar lua ACCESS EXCLUSIVE pe audit_logs degeaba (review D1-m6). La fiecare
-- execuție, inclusiv dry-run, verificarea de mai jos aruncă eroare dacă lipsește.
-- Dacă scriptul a fost omorât înainte de acest pas (RULE-ul ar trebui oricum să
-- fie prezent — vezi antetul), rulează manual:
--   CREATE OR REPLACE RULE audit_logs_no_update AS ON UPDATE TO public.audit_logs DO INSTEAD NOTHING;
-- ============================================================
\echo '== PASUL 4: RULE-urile audit_logs (re)asigurate dacă lipsesc + verificare'
\if :apply
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_rules WHERE schemaname = 'public' AND tablename = 'audit_logs'
                 AND rulename = 'audit_logs_no_update' AND definition ILIKE '%DO INSTEAD NOTHING%') THEN
    RAISE WARNING 'audit_logs_no_update lipsea — recreat';
    CREATE OR REPLACE RULE audit_logs_no_update AS ON UPDATE TO public.audit_logs DO INSTEAD NOTHING;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_rules WHERE schemaname = 'public' AND tablename = 'audit_logs'
                 AND rulename = 'audit_logs_no_delete' AND definition ILIKE '%DO INSTEAD NOTHING%') THEN
    RAISE WARNING 'audit_logs_no_delete lipsea — recreat';
    CREATE OR REPLACE RULE audit_logs_no_delete AS ON DELETE TO public.audit_logs DO INSTEAD NOTHING;
  END IF;
END $$;
\endif

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_rules
                 WHERE schemaname = 'public' AND tablename = 'audit_logs'
                   AND rulename = 'audit_logs_no_update'
                   AND definition ILIKE '%DO INSTEAD NOTHING%') THEN
    RAISE EXCEPTION 'audit_logs_no_update LIPSEȘTE — rulează: CREATE OR REPLACE RULE audit_logs_no_update AS ON UPDATE TO public.audit_logs DO INSTEAD NOTHING;';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_rules
                 WHERE schemaname = 'public' AND tablename = 'audit_logs'
                   AND rulename = 'audit_logs_no_delete'
                   AND definition ILIKE '%DO INSTEAD NOTHING%') THEN
    RAISE EXCEPTION 'audit_logs_no_delete LIPSEȘTE — rulează: CREATE OR REPLACE RULE audit_logs_no_delete AS ON DELETE TO public.audit_logs DO INSTEAD NOTHING;';
  END IF;
  RAISE NOTICE 'OK: audit_logs_no_update și audit_logs_no_delete prezente (audit_logs e din nou append-only)';
END $$;

SELECT rulename, definition FROM pg_rules
WHERE schemaname = 'public' AND tablename = 'audit_logs'
ORDER BY rulename;

\if :apply
\if :purge_failed
  \echo '!!! PASUL 3 s-a oprit înainte de final (vezi eroarea de mai sus). RULE-ul e la locul lui.'
  \echo '!!! Reia cu: -v apply=1 -v start_block=<ultimul „resume with start_block=" afișat>'
DO $$ BEGIN RAISE EXCEPTION 'purjare incompletă — reia cu start_block (RULE-ul este prezent)'; END $$;
\endif

\if :runner
\echo '== runner=1: bucata s-a terminat; VACUUM-ul și controlul final le face purge-audit-run.sh'
\else
-- ============================================================
-- PASUL 5 — VACUUM (ANALYZE): marchează versiunile vechi (cu PIN-uri) ca spațiu
-- refolosibil și actualizează statisticile. Nu micșorează fișierul.
-- ============================================================
\echo '== PASUL 5: VACUUM (ANALYZE) public.audit_logs (câteva minute)'
VACUUM (ANALYZE) public.audit_logs;

-- ============================================================
-- PASUL 6 — control final: trebuie să întoarcă 0 rânduri (full scan).
--   Cu -v stop_block=N au mai rămas, firesc, rânduri după blocul N.
-- ============================================================
\echo '== PASUL 6: rânduri rămase cu chei sensibile (așteptat: niciun rând)'
SELECT table_name, count(*) AS rows_still_with_keys
FROM public.audit_logs
WHERE old_values ?| ARRAY['pin', 'password_hash', 'public_sign_token']
   OR new_values ?| ARRAY['pin', 'password_hash', 'public_sign_token']
GROUP BY table_name
ORDER BY table_name;

SELECT pg_size_pretty(pg_total_relation_size('public.audit_logs')) AS total_after,
       n_live_tup, n_dead_tup, last_vacuum
FROM pg_stat_user_tables
WHERE relid = 'public.audit_logs'::regclass;
\endif
\else
\echo '== DRY-RUN terminat. Nimic nu a fost modificat. Pentru aplicare: -v apply=1'
\endif
