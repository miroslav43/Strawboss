# Rehearsal of the 2026 season close (F50)

Closing a season is the one operation in this system that is **not reversible by
the application**: it writes a frozen opening balance per depot, resets the
parcels' harvest state, and moves `organizations.active_season_year`. It is meant
to be run for the first time on **2027-01-01** (the season picker only offers a
year once it is over). The first real run must therefore not be the first run.

This is a procedure for a human with database access. Nothing here is executed by
the remediation agent.

## 0. What the code now guarantees (backend, F50)

* `year` must be a **finished** season (`year < current calendar year`).
* `year` must be the **next season in line** (`nextClosableYear`):
  * an organization that has never closed a season (`active_season_year IS NULL`)
    closes `current - 1`;
  * an organization that has closed one closes `active_season_year` itself (after
    a close it points at the season now being worked).
  Anything else answers `400 season_out_of_order` with the year that is expected.
  The check runs in the pre-flight **and again inside the close transaction**, under
  the per-organization advisory lock, so two admins cannot race it.
* `GET /seasons` also returns `closableYear` (additive field) and the pre-flight
  returns `openTripsByStatus` and `negativeStockDepots` (additive).
* Open trips block the close; silent devices and negative depot stock only warn.

## 1. Take a copy of production

Done by the operator, on the VM that already holds the backups:

```bash
# custom format, so pg_restore can restore into an empty database
pg_dump "$DATABASE_URL" --format=custom --no-owner --no-privileges \
        --file /srv/backups/rehearsal-$(date +%F).dump
```

The dump contains personal data. Keep it on the VM, do not copy it to a laptop or a
shared drive, and delete it once the rehearsal is over.

## 2. Restore it into a throw-away local Postgres

```bash
docker run -d --name season-rehearsal -e POSTGRES_PASSWORD=rehearsal \
           -p 127.0.0.1:55432:5432 postgis/postgis:16-3.4
# wait for it, then:
createdb -h 127.0.0.1 -p 55432 -U postgres rehearsal
pg_restore -h 127.0.0.1 -p 55432 -U postgres -d rehearsal \
           --no-owner --no-privileges --exit-on-error /srv/backups/rehearsal-*.dump
```

Use the same major version as production. Supabase-specific roles/extensions may
print warnings on restore; the application tables are what matters.

## 3. Point a backend at the copy and move the clock

Start a backend with `DATABASE_URL` pointing at `127.0.0.1:55432/rehearsal`
(`REDIS_URL` can be a throw-away Redis; the close does not queue anything).

The close refuses a season that has not ended, and production today is still in
2026. Rehearse against the **previous** year, which is a finished season right now:

* if the organization has **never closed**: close `2025` (`current - 1`);
* the **real** rehearsal of the 2026 close needs the clock at 2027 — run the backend
  under `faketime` (`faketime '2027-01-02 09:00:00' node dist/main.js`) or set the
  container clock, so that `currentSeasonYear()` returns 2027.

## 4. Run the close on the copy, as the organization's admin

```
GET  /api/v1/seasons                      -> note closableYear
GET  /api/v1/seasons/2026/preflight       -> canClose? openTripsByStatus? negativeStockDepots?
POST /api/v1/seasons/close                -> body { "year": 2026, "reason": "<free text>" }
```

Expected outcomes to **try on purpose** (each on its own fresh restore, or after the
previous close is undone by re-restoring):

| Try | Expected |
|---|---|
| close `2027` (current year) | `400 season_not_finished` |
| close any finished year that is not the expected one (e.g. `2024` when `closableYear` is `2026`) | `400 season_out_of_order`, `expectedYear` set |
| close `2026` with a non-completed trip created in 2026 | pre-flight `canClose=false`, `openTripsByStatus` lists them; `POST` refuses |
| close `2026`, nothing open | `200`; `active_season_year = 2027` |
| close `2026` again | `400 season_already_closed` |
| close `2027` immediately after | `400 season_not_finished` (the current year) |

## 5. Checks on the copy after a successful close

Run in the rehearsal database.

```sql
-- the pointer moved exactly one year, for this organization only
SELECT id, active_season_year FROM organizations WHERE deleted_at IS NULL;

-- one opening balance per depot WITH stock, written for the NEW season (year + 1),
-- never negative, never for a depot of another organization
SELECT sob.organization_id, sob.season_year, sob.source_season_year,
       COUNT(*) AS depots, SUM(sob.bale_count) AS bales, MIN(sob.bale_count) AS min_bales
  FROM season_opening_balances sob
  JOIN delivery_destinations d ON d.id = sob.depot_id
                              AND d.organization_id = sob.organization_id
 GROUP BY 1, 2, 3 ORDER BY 1, 2;

-- the per-parcel snapshot of the season that was just frozen
SELECT season_year, COUNT(*) AS parcels, SUM(bales_produced) AS produced, SUM(bales_loaded) AS loaded
  FROM parcel_season_snapshots GROUP BY 1 ORDER BY 1;

-- the carried-forward total equals the live closing balance computed BEFORE the close
-- (compare with the pre-flight's balesCarriedForward: they must be equal unless a
--  depot had a negative real balance, which carries as 0 and is counted in
--  negativeStockDepots)

-- parcels were reset, and only the ones that were not already 'planned'
SELECT harvest_status, COUNT(*) FROM parcels WHERE deleted_at IS NULL GROUP BY 1;

-- the season is frozen, the next one is open
SELECT organization_id, year, status, closed_at FROM organization_seasons
 ORDER BY year DESC LIMIT 6;
```

Then, **through the API** on the copy:

1. a write dated inside 2026 (e.g. a fuel log, a bale production) is refused with the
   stable `season_closed` error;
2. a write dated 2027 succeeds;
3. `GET /dashboard/overview`, `/reports/depots` and `/deposit-inventory/:id` show 2027
   figures starting from the carried-forward stock, not from zero and not doubled;
4. the 2026 view (`?season=2026` / the season picker) still shows 2026 unchanged.

## 6. Timing and lock behaviour

On the copy, note how long `POST /close` takes and, in a second session during it,
confirm that `GET /trips` and a GPS `POST /location/report` are **not** blocked (the
close takes only a per-organization advisory lock and row locks on parcels). The
close runs in one transaction: a failure must leave `active_season_year` and
`season_opening_balances` exactly as before — force one (kill the backend mid-close)
and re-check.

## 7. Clean up

```bash
docker rm -f season-rehearsal
shred -u /srv/backups/rehearsal-*.dump   # or the VM's usual secure-delete
```

## What was NOT verified here

Everything above is untested: the agent that wrote the F50 change had no database
and no typecheck in its worktree. The `nextClosableYear` rule and the
`assertNextInLine` check are the parts to read twice, because they run **inside**
the close transaction.
