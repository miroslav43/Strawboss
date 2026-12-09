-- scripts/remediation/2026-12-09/b4-orphan-bale-loads-on-deleted-trips.sql
-- F45 (+ F44) — încărcări (`bale_loads`) VII care atârnă de curse șterse (soft-delete).
--
-- DE CE EXISTĂ: înainte de B4, `TripsService.softDelete` ștergea cursa dar lăsa
-- încărcările ei vii. Poarta de stoc (`parcelBaleTally`) le numără (SUM(bale_loads)
-- fără JOIN pe trips), iar rapoartele nu (JOIN trips ... t.deleted_at IS NULL) =>
-- parcela arată mai goală decât e și un încărcător poate fi refuzat. Din ziua
-- deployului B4 backend-ul șterge încărcările împreună cu cursa, deci problema nu
-- mai crește; acest script curăță ISTORICUL (diag 2026-12-09: ~17 încărcări în
-- 8 grupuri, apr-aug 2026, 0 pe curse anulate; un rând cu 1.000.023 baloți, mai,
-- `planned`, pare test).
--
-- NU ESTE SIGUR SĂ APLICI ORB. Un grup poate fi două lucruri diferite:
--   (a) cursă ștearsă din greșeală, dar transportul s-a făcut (F44: o cursă aux
--       `completed` ștearsă în iulie, 3 încărcări) => corect e să RESTAUREZI
--       cursa (action=restore_trip), nu să ștergi baloții din stoc;
--   (b) cursă ștearsă pe bună dreptate (plan abandonat / test) => corect e să
--       ȘTERGI încărcările (action=soft_delete_loads), aliniind stocul cu rapoartele.
-- Scriptul NU decide: listează, tu alegi grupurile, apoi aplici explicit.
--
-- Idempotent: după o aplicare, grupurile tratate dispar din listă (încărcările
-- șterse / cursa restaurată nu mai îndeplinesc condiția), deci o a doua rulare nu
-- face nimic. Totul se face într-O SINGURĂ tranzacție (ROLLBACK la orice eroare).
--
-- RULARE (NU o rula fără aprobare; nu se rulează automat):
--   1) dry-run (implicit, doar citire):
--        psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 \
--          -f scripts/remediation/2026-12-09/b4-orphan-bale-loads-on-deleted-trips.sql
--   2) aplicare, DOAR pe cursele alese din dry-run (listă de UUID-uri de curse):
--        ... -v apply=1 -v action=soft_delete_loads -v trip_ids='{<uuid>,<uuid>}'
--        ... -v apply=1 -v action=restore_trip      -v trip_ids='{<uuid>}'
--
-- Triggerele existente fac restul: `updated_at`, jurnalul de audit și
-- `sync_version` (tombstone-ul ajunge pe telefonul încărcătorului la următorul pull).
\set ON_ERROR_STOP 1
\pset pager off
\if :{?apply}
\else
  \set apply 0
\endif
\if :{?action}
\else
  \set action none
\endif
\if :{?trip_ids}
\else
  \set trip_ids '{}'
\endif

\echo
\echo '=== F45: încărcări vii pe curse șterse (grupate pe cursă) ==='
SELECT t.id                                     AS trip_id,
       t.trip_number,
       t.status,
       t.is_auxiliary,
       t.deleted_at::date                       AS deleted_on,
       t.created_at::date                       AS created_on,
       count(bl.id)                             AS live_loads,
       COALESCE(sum(bl.bale_count), 0)          AS live_bales,
       min(bl.loaded_at)::date                  AS first_load,
       max(bl.loaded_at)::date                  AS last_load,
       (t.status IN ('loaded', 'in_transit', 'arrived', 'delivering', 'delivered', 'completed'))
                                                AS looks_like_real_transport,
       (COALESCE(sum(bl.bale_count), 0) > 10000) AS suspicious_size
FROM bale_loads bl
JOIN trips t ON t.id = bl.trip_id
WHERE bl.deleted_at IS NULL
  AND t.deleted_at IS NOT NULL
GROUP BY t.id, t.trip_number, t.status, t.is_auxiliary, t.deleted_at, t.created_at
ORDER BY t.deleted_at DESC;

\echo
\echo 'Impact asupra stocului (încărcări vii pe curse șterse, pe parcelă):'
SELECT bl.parcel_id,
       p.name                                   AS parcel_name,
       count(*)                                 AS live_loads,
       sum(bl.bale_count)                       AS bales_counted_by_stock_gate
FROM bale_loads bl
JOIN trips t ON t.id = bl.trip_id AND t.deleted_at IS NOT NULL
LEFT JOIN parcels p ON p.id = bl.parcel_id
WHERE bl.deleted_at IS NULL
GROUP BY bl.parcel_id, p.name
ORDER BY bales_counted_by_stock_gate DESC
LIMIT 50;

\if :apply
  -- Gardă: trebuie ales explicit ce faci și pe ce curse. Calculată ca boolean și
  -- citită cu \gset, ca să decidă fluxul psql (fără expresii care pot cădea la plan).
  SELECT (:'action' IN ('soft_delete_loads', 'restore_trip')
          AND cardinality(:'trip_ids'::uuid[]) > 0) AS args_ok \gset
  \if :args_ok
    \echo
    \echo '=== APLICARE ==='
    \echo 'action   = ':action
    \echo 'trip_ids = ':trip_ids
    BEGIN;

    -- (b) șterge încărcările cursei șterse (aliniază stocul cu rapoartele).
    WITH done AS (
      UPDATE bale_loads bl
         SET deleted_at = NOW(), updated_at = NOW()
        FROM trips t
       WHERE t.id = bl.trip_id
         AND t.deleted_at IS NOT NULL
         AND bl.deleted_at IS NULL
         AND bl.trip_id = ANY(:'trip_ids'::uuid[])
         AND :'action' = 'soft_delete_loads'
      RETURNING bl.id
    )
    SELECT 'încărcări șterse' AS what, count(*) AS n FROM done;

    -- (a) restaurează cursa ștearsă din greșeală (încărcările rămân vii, acum pe o
    -- cursă vie). Nu atinge task_assignments / trip_requests — dacă transportul era
    -- aux și cererea a fost „de-planificată", legătura se refă manual din admin.
    WITH done AS (
      UPDATE trips
         SET deleted_at = NULL, updated_at = NOW()
       WHERE id = ANY(:'trip_ids'::uuid[])
         AND deleted_at IS NOT NULL
         AND :'action' = 'restore_trip'
      RETURNING id
    )
    SELECT 'curse restaurate' AS what, count(*) AS n FROM done;

    COMMIT;

    \echo
    \echo 'Verificare — ce a rămas (trebuie să lipsească cursele tratate):'
    SELECT t.id AS trip_id, t.trip_number, count(bl.id) AS live_loads
    FROM bale_loads bl
    JOIN trips t ON t.id = bl.trip_id
    WHERE bl.deleted_at IS NULL AND t.deleted_at IS NOT NULL
    GROUP BY t.id, t.trip_number
    ORDER BY t.trip_number;
  \else
    \echo
    \echo 'EROARE: cu apply=1 trebuie și -v action=soft_delete_loads|restore_trip ȘI -v trip_ids=''{uuid,...}''. Nu s-a modificat nimic.'
  \endif
\else
  \echo
  \echo 'DRY-RUN: nu s-a modificat nimic. Alege grupurile de mai sus și rulează cu -v apply=1.'
\endif
