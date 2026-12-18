# DB load diet + early warning — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Keep the Supabase DB host (now Micro, 904 MB RAM) far from the memory exhaustion that froze Postgres + Auth on 14/15/18 Dec, get warned before users notice, and make an outage read as "server unavailable" instead of "wrong password". Zero added cost.

**Architecture:** (1) Remove the Realtime `postgres_changes` channels from admin-web: 8 of 9 tables are not in the `supabase_realtime` publication, yet the channel keeps Supabase decoding the whole WAL (~16% of all DB time). A 30 s poll of a tiny `GET /trip-requests/changes` fingerprint replaces it. (2) Cut client churn (`idle_timeout`) and bound `/auth/resolve`. (3) Add a BullMQ watchdog that reads the Supabase host metrics endpoint plus a `SELECT 1` ping, evaluated by a pure, tested function in `@strawboss/domain`; it never writes to Postgres. (4) Run a weekly `REINDEX CONCURRENTLY` of the GPS table (103 MB of indexes for 7 MB of rows). (5) One-off night DB ops with the user's go.

**Tech Stack:** NestJS 11 + BullMQ + postgres.js/Drizzle (backend), Next.js 15 + TanStack Query (admin-web), `@strawboss/domain` (pure TS, `node --test` against `dist/`).

**Spec:** `/tmp/claude-1000/s/050181089646/scratchpad/plan-for-review.md` (approved by the user 2026-12-18); diagnosis in memory `project_login_complaints_supabase_outages`.

## Global Constraints

- Zero added cost: no new paid services, no compute or disk changes.
- Work on `main`; commit only files this plan touches (the tree has the user's unrelated dirty files and an auto-commit routine).
- Verification = typecheck + lint + domain tests. Never run the UI build or `./strawboss.sh prod` (the user deploys).
- Typecheck targets: `./strawboss.sh typecheck domain|backend|admin-web` (the app target is `admin-web`; a wrong name falsely prints "All typechecks passed").
- The watchdog must not touch Postgres except one `SELECT 1` bounded at 5 s; alerts go to the winston log plus optional email via `postResendEmail` (not the outbox, which writes to the DB).
- i18n: every new user-facing string gets ro/en/hu.
- Prod DB actions (reindex now, 00107, audit purge, pg_stat_statements reset) run only after the user's explicit "go", at a quiet hour.
- Deploying this also ships the 56 commits already on main since running image `d913fbd`. Follow `/home/miro/strawboss-remediation/2026-12-09/STATE.md` deploy order (healthcheck `/health/live` ships with the new image; 00106 is held and the new backend does not depend on it).

## Review Focus

1. Metrics endpoint down, 401 or timing out → verdict `unknown`, one warn log, no email spam, the job still completes. Test: `evaluateDbHost(null, …)` in Task 1.
2. Real Prometheus text: labels, several series, `4.31304704e+08` notation, `# HELP` lines → parsed exactly. Test: parser fixture in Task 1.
3. A counter reset after a DB restart (`pswpin` smaller than the previous sample) → no negative rate, no false critical. Test in Task 1.
4. Roles without access to `/trip-requests/changes` (super_admin, transportator) → must not poll, and must never see the "disconnected" banner. Owned by Task 5, which passes `pollChanges` from the layout's role.
5. `/auth/resolve` answering 404 or 429 → the login keeps today's generic "invalid credentials" path (anti-enumeration); only 5xx, network errors or the client timeout show "server unavailable". Owned by Task 6.

---

### Task 1: Pure DB-host health evaluation (domain)

**Files:**
- Create: `packages/domain/src/ops/db-host-health.ts`, `packages/domain/src/ops/index.ts`
- Modify: `packages/domain/src/index.ts` (add `export * from './ops/index.js';`, matching existing export style)
- Test: `packages/domain/test/db-host-health.test.mjs`

**Interfaces (Produces):**
```ts
export interface DbHostSample { tsMs: number; memTotalBytes: number; memAvailableBytes: number;
  swapTotalBytes: number; swapFreeBytes: number; committedAsBytes: number; commitLimitBytes: number;
  swapInPagesTotal: number }
export type DbHostLevel = 'ok' | 'warn' | 'critical' | 'unknown';
export interface DbHostThresholds { memAvailableWarnBytes: number; memAvailableCriticalBytes: number;
  swapInWarnPagesPerSec: number; swapInCriticalPagesPerSec: number; commitRatioWarn: number; pingWarnMs: number }
export const DEFAULT_DB_HOST_THRESHOLDS: DbHostThresholds; // 150 MiB, 80 MiB, 20, 100, 0.95, 2000
export interface DbHostVerdict { level: DbHostLevel; reasons: string[]; swapInPagesPerSec: number | null }
export function parseNodeMetrics(text: string, tsMs: number): DbHostSample | null;
export function evaluateDbHost(curr: DbHostSample | null, prev: DbHostSample | null,
  dbPingMs: number | null, t?: DbHostThresholds): DbHostVerdict;
export interface DbHostNotifyState { level: DbHostLevel; lastNotifiedMs: number }
export function shouldNotify(prev: DbHostNotifyState | null, next: DbHostLevel, nowMs: number,
  repeatMs?: number /* default 3_600_000 */): boolean;
```

Rules (decided here):
- **Parser.** Skip `#` lines. Match `^(name)(\{labels\})?\s+(value)(\s+ts)?$`. For each needed metric, take the first series whose labels contain `service_type="db"` or that has no labels. Return `null` if any of the 8 values is missing or not finite. Needed names: `node_memory_MemTotal_bytes`, `node_memory_MemAvailable_bytes`, `node_memory_SwapTotal_bytes`, `node_memory_SwapFree_bytes`, `node_memory_Committed_AS_bytes`, `node_memory_CommitLimit_bytes`, `node_vmstat_pswpin`.
- **Swap-in rate.** `(curr.swapInPagesTotal - prev.swapInPagesTotal) / ((curr.tsMs - prev.tsMs)/1000)`. It is `null` when there is no prev, the time delta is ≤ 0, or the counter went down.
- **Level.** `dbPingMs === null` → critical ("db ping failed"). `memAvailable < critical` or `rate ≥ swapInCritical` → critical. `memAvailable < warn`, `rate ≥ swapInWarn`, `committed/commitLimit ≥ commitRatioWarn` or `dbPingMs ≥ pingWarnMs` → warn. `curr === null` with the ping OK → unknown. Otherwise ok. Every triggered rule pushes a short English reason with the measured value.
- **shouldNotify.** `unknown` → never. Level changed to warn/critical → true. Changed from warn/critical to ok (recovery) → true. Same warn/critical level and `nowMs - lastNotifiedMs ≥ repeatMs` → true. Else false; `prev === null && next === 'ok'` → false.

- [ ] **Step 1: Write the failing tests** in `test/db-host-health.test.mjs` (style of `test/meteo.test.mjs`: `node:test`, `assert/strict`, `require('../dist/index.js')`):
  - `parses real metrics text`: fixture lines copied from `/tmp/claude-1000/s/050181089646/scratchpad/sb-metrics-after.txt`. Include `# HELP`, label sets, a second series with another `service_type`, and `9.04e+08` notation. Assert `memTotalBytes === 904e6` style exact values.
  - `returns null when a metric is missing`.
  - `ok on healthy sample` (avail 540 MiB, rate 0, ratio 0.85, ping 15) → `level 'ok'`, `reasons []`.
  - `warn on low memory` (avail 120 MiB) → `'warn'`.
  - `critical on swap thrash` (prev/curr 300 s apart, +45 000 pages → 150 pages/s) → `'critical'`, `swapInPagesPerSec === 150`.
  - `critical when ping failed` (`dbPingMs null`, healthy sample) → `'critical'`.
  - `unknown when metrics missing but ping ok` → `'unknown'`.
  - `counter reset gives null rate` (curr pswpin < prev) → `swapInPagesPerSec === null`, level from memory only.
  - `shouldNotify`: escalation true; same level within 1 h false; same level after 1 h true; recovery to ok true; unknown false; first-ever ok false.
- [ ] **Step 2: Build and run, expect FAIL.** Run `pnpm --filter @strawboss/domain build && pnpm --filter @strawboss/domain test`. Expected: the new tests fail (exports undefined); the existing tests pass.
- [ ] **Step 3: Implement** `db-host-health.ts` per the rules above and export it.
- [ ] **Step 4: Build and test, expect PASS.** Same command; all tests pass. Then `./strawboss.sh typecheck domain`.
- [ ] **Step 5: Commit**: `git add packages/domain/src/ops packages/domain/src/index.ts packages/domain/test/db-host-health.test.mjs && git commit -m "feat(domain): evaluare sănătate server DB (memorie, swap-in, ping) + teste"`

### Task 2: DB-host watchdog job (backend)

**Files:**
- Create: `backend/service/src/ops/db-host-watchdog.processor.ts`, `backend/service/src/ops/ops.module.ts`
- Modify: `backend/service/src/jobs/queues.ts` (add `QUEUE_DB_HOST_WATCHDOG = 'db-host-watchdog'`), `backend/service/src/jobs/jobs.module.ts` (register the queue), `backend/service/src/jobs/job-scheduler.service.ts` (`upsertJobScheduler('db-host-watchdog-repeat', { every: 5 * 60_000 }, { name: 'check', data: {} })` and the seeded-jobs log line), `backend/service/src/app.module.ts` (import `OpsModule`), `.env.example` (`OPS_ALERT_EMAIL=` with a one-line comment)

**Interfaces:** Consumes Task 1 (`parseNodeMetrics`, `evaluateDbHost`, `shouldNotify`, `DEFAULT_DB_HOST_THRESHOLDS`) and Task 3's `withDeadline`.

Behaviour of `DbHostWatchdogProcessor.process()`:
1. GET `${SUPABASE_URL}/customer/v1/privileged/metrics` with `Authorization: Basic base64("service_role:" + SUPABASE_SERVICE_ROLE_KEY)` and `AbortSignal.timeout(10_000)`. On a non-2xx status or a throw → `sample = null`.
2. Ping: `withDeadline(db.execute(sql\`SELECT 1\`), 5_000, …)`. On success, `dbPingMs` = elapsed ms; on timeout or throw, `dbPingMs = null`.
3. Read the previous sample from Redis `strawboss:ops:dbhost:prev` (JSON), evaluate, then store the current sample if it is non-null (TTL 1 h).
4. Notify state is in Redis `strawboss:ops:dbhost:notify`. If `shouldNotify(...)`, then:
   - log at `error` for critical, `warn` for warn, `info` for recovery, context `DbHostWatchdog`, with `{ level, reasons, memAvailableMiB, swapInPagesPerSec, dbPingMs }`;
   - if `OPS_ALERT_EMAIL`, `RESEND_API_KEY` and `RESEND_FROM` are all set, call `postResendEmail` once per comma-separated address. Subject `[StrawBoss] Server DB: <LEVEL>`, plain-text body with the reasons and values in Romanian.
   - Then save `{ level, lastNotifiedMs: now }`.
5. `unknown` → one `warn` log per hour (same notify-state key with level `unknown`); no email. The job never throws.

- [ ] **Step 1:** Add the queue constant, register the queue in `JobsModule` and the scheduler, and import `OpsModule` (which registers the queue and provides the processor, following `fleet.module.ts`) in `app.module.ts`.
- [ ] **Step 2:** Implement the processor (inject `DrizzleProvider`, `ConfigService`, `REDIS_CONNECTION`, `WINSTON_MODULE_PROVIDER`).
- [ ] **Step 3: Verify.** Run `./strawboss.sh typecheck backend && ./strawboss.sh lint`. Expected: no errors in the touched files.
- [ ] **Step 4: Live read-only check of the parser against prod metrics.** Run `node -e` that requires `packages/domain/dist/index.js`, calls `parseNodeMetrics` on the saved `sb-metrics-after.txt`, and prints `evaluateDbHost(sample, null, 20)`. Expected: `level 'ok'`.
- [ ] **Step 5: Commit**: `feat(backend): job db-host-watchdog la 5 min (memorie/swap/ping) cu email opțional OPS_ALERT_EMAIL`

### Task 3: Less connection churn + bounded /auth/resolve (backend)

**Files:**
- Create: `backend/service/src/common/with-deadline.ts`
- Modify: `backend/service/src/database/drizzle.provider.ts:76-77`, `backend/service/src/admin-users/admin-users.controller.ts:145-154`

**Interfaces (Produces):** `export function withDeadline<T>(work: Promise<T>, ms: number, onTimeout: () => Error): Promise<T>`. It races `work` against a `setTimeout` that rejects with `onTimeout()`, and always clears the timer.

- [ ] **Step 1:** Set `idle_timeout: 600` in `drizzle.provider.ts`. Rewrite its comment: 20 s caused ~2,500 reconnects/day (each = `pgbouncer.get_auth` + `DISCARD ALL` + the postgres.js `pg_type` fetch: 1.36M / 906k / 666k calls since 2026-03). The pool ceiling is unchanged (`max: 4`, so the 3-replica rolling-deploy budget still holds); `max_lifetime` still recycles.
- [ ] **Step 2:** Create `with-deadline.ts`. In `AuthResolveController.resolve`, wrap `resolveLogin` with `withDeadline(…, 8_000, () => new ServiceUnavailableException('errors.authUnavailable'))`. That key already exists in ro/en/hu (`common/i18n/catalogs`).
- [ ] **Step 3: Verify:** `./strawboss.sh typecheck backend`. Expected: pass.
- [ ] **Step 4: Commit**: `perf(backend): idle_timeout 600s (fără reconectări continue) + /auth/resolve limitat la 8s (503)`

### Task 4: `GET /trip-requests/changes` fingerprint (backend)

**Files:**
- Modify: `backend/service/src/trip-requests/trip-requests.controller.ts` (new handler declared **above** `@Get(':id')`), `backend/service/src/trip-requests/trip-requests.service.ts`

**Interfaces (Produces):** `GET /api/v1/trip-requests/changes` → `{ version: string }`, roles admin and dispatcher, using `this.requireOrg(user)`. Service: `changesVersion(orgId: string): Promise<string>`. It is a single query: count of `trip_requests` for the org (soft-deleted rows included, so inserts and deletes both move it), `max(updated_at)` of `trip_requests` for the org, and `max(updated_at)` of `trips` for the org `WHERE is_auxiliary`, joined with `':'` (NULL → `''`).

- [ ] **Step 1: Confirm** every UPDATE in `trip-requests.service.ts` and the aux-trip transitions in `trips.service.ts` set `updated_at = NOW()` (11 hits already in trip-requests). If a status path does not set it, add it there.
- [ ] **Step 2:** Implement the handler and the service method.
- [ ] **Step 3: Verify:** `./strawboss.sh typecheck backend`. Then run the SQL via the Supabase MCP `execute_sql` (read-only) for the live org to confirm it returns one short string in < 50 ms.
- [ ] **Step 4: Commit**: `feat(backend): GET /trip-requests/changes — amprentă ieftină pentru reîmprospătarea listei`

### Task 5: Admin-web — poll instead of Realtime (admin-web + docs)

**Files:**
- Modify: `apps/admin-web/src/lib/realtime.tsx` (rewrite the internals; keep the exports `RealtimeProvider`, `useRealtimeStatus` and `RealtimeStatus` so `LiveStatusPill`, `RealtimeStatusBanner` and the map page stay untouched), `apps/admin-web/src/app/[slug]/(dashboard)/layout.tsx` (keep `role` in state from `appMeta.role`; render `<RealtimeProvider pollChanges={ready && (role === 'admin' || role === 'dispatcher')}>`), `CLAUDE.md` ("Admin Dashboard Real-Time" paragraph)
- Delete: `apps/admin-web/src/hooks/useRealtimeSubscription.ts` (no consumers)

Behaviour:
- **Poll.** `useQuery({ queryKey: ['tripRequestChanges'], queryFn: () => apiClient.get<{ version: string }>('/api/v1/trip-requests/changes'), enabled: pollChanges, refetchInterval: 30_000, refetchIntervalInBackground: false, retry: false })`. The key is deliberately outside the `['tripRequests']` prefix.
- **Invalidation.** When `version` differs from the previously seen one (not on the first value), invalidate `queryKeys.tripRequests.all` and `queryKeys.trips.all`.
- **Status.** A successful poll → `connected`. 1–3 consecutive failures → `reconnecting`. 4 or more → `disconnected`. `pollChanges === false` → always `connected`. `reconnect()` resets the counter and refetches.
- **Imports.** No `supabase.channel` or `postgres_changes` anywhere in admin-web afterwards (`grep -rn "postgres_changes\|\.channel(" apps/admin-web/src` → no hits).
- **CLAUDE.md.** Replace the Realtime paragraph: admin-web no longer uses Supabase Realtime; it polls `/trip-requests/changes` every 30 s while the tab is visible; other lists refresh on focus/staleTime and mutation invalidation. Give the reason (WAL decoding cost on a small instance; only `trip_requests` was ever published).

- [ ] **Step 1:** Rewrite `realtime.tsx`, update the layout, delete the dead hook.
- [ ] **Step 2: Verify:** `./strawboss.sh typecheck admin-web && ./strawboss.sh lint` plus the grep above. Expected: typecheck and lint pass, and the grep finds no hits.
- [ ] **Step 3:** Edit `CLAUDE.md`.
- [ ] **Step 4: Commit**: `perf(admin-web): fără Supabase Realtime (decoda tot WAL-ul) — poll 30s pe /trip-requests/changes`

### Task 6: Admin login — "server unavailable" is not "wrong password" (admin-web)

**Files:**
- Modify: `apps/admin-web/src/app/(auth)/login/page.tsx:31-46,116-130`, `apps/admin-web/messages/{ro,en,hu}.json` (`login.errors.serverUnavailable`)

Behaviour:
- `resolveLogin(login): Promise<{ kind: 'ok'; email: string } | { kind: 'notFound' } | { kind: 'unavailable' }>`. It uses an `AbortController` with a 10 s timeout. Contains `@` → ok. HTTP 2xx with an email → ok. Status `< 500` (404, 429, 400) → notFound, keeping today's synthetic-email path. Status `≥ 500`, a fetch throw or an abort → unavailable.
- `unavailable` → `setError(t('login.errors.serverUnavailable'))` and **skip** `signInWithPassword`.
- After `signInWithPassword`, treat the error as unavailable when `authError.status === 0 || (authError.status ?? 0) >= 500 || authError.name === 'AuthRetryableFetchError'`. Otherwise keep `invalidCredentials`. Keep the existing `clientLogger.warn`, adding `kind`.
- Copy:
  - ro: „Serverul nu răspunde momentan. Încearcă din nou peste câteva minute.”
  - en: "The server is not responding right now. Please try again in a few minutes."
  - hu: „A szerver jelenleg nem válaszol. Kérjük, próbálja újra néhány perc múlva.”
- Mobile is out of scope: its login already has a 20 s timeout and separate messages, and changing it needs an OTA.

- [ ] **Step 1:** Implement and add the 3 strings.
- [ ] **Step 2: Verify:** `./strawboss.sh typecheck admin-web && ./strawboss.sh lint`. Check that the JSON files parse: `node -e "for (const l of ['ro','en','hu']) JSON.parse(require('fs').readFileSync('apps/admin-web/messages/'+l+'.json'))"`.
- [ ] **Step 3: Commit**: `fix(admin-web): la login, server căzut ≠ parolă greșită (mesaj serverUnavailable ro/en/hu)`

### Task 7: Weekly GPS reindex (backend)

**Files:**
- Modify: `backend/service/src/location/gps-retention.processor.ts`, `backend/service/src/jobs/job-scheduler.service.ts` (`upsertJobScheduler('gps-reindex-weekly', { pattern: '0 3 * * 0', tz: 'Europe/Bucharest' }, { name: 'reindex', data: {} })` on `gpsRetentionQueue`, and extend the seeded log line)

Behaviour: `process(job)` branches on `job.name === 'reindex'`. The other names keep today's cleanup.
1. Drop leftovers first. Select `indexrelid::regclass` for `pg_index WHERE indrelid = 'public.machine_location_events'::regclass AND NOT indisvalid`. For each, run `DROP INDEX CONCURRENTLY IF EXISTS <name>`, passing the name through `sql.identifier`/quoted ident and never by string concat.
2. Then run `REINDEX TABLE CONCURRENTLY public.machine_location_events`.
3. Log a `flow` line `GPS reindex completed` with `pg_total_relation_size` before and after, in MiB.

Each statement goes through its own `db.execute` (autocommit; CONCURRENTLY cannot run in a transaction).

- [ ] **Step 1:** Implement.
- [ ] **Step 2: Verify:** `./strawboss.sh typecheck backend`.
- [ ] **Step 3: Commit**: `perf(backend): REINDEX CONCURRENTLY săptămânal pe machine_location_events (indecși 103 MB → ~10 MB)`

### Task 8: One-off prod DB operations (user's "go", quiet hour)

No code. Each item is announced, run once and verified, read-only before and after.

- [ ] **Step 1: GPS indexes now.** Run `REINDEX TABLE CONCURRENTLY public.machine_location_events;` via the Supabase MCP `execute_sql`. If it refuses because of a transaction block, use the repo runner `scripts/remediation/2026-12-09/apply-migration-retry.sh --no-single-transaction` with a temp file. Verify the `pg_stat_user_indexes` sizes: total ≈ 10–15 MB.
- [ ] **Step 2: Migration 00107.** Run `scripts/remediation/2026-12-09/apply-migration-retry.sh --no-single-transaction supabase/migrations/00107_index_hygiene.sql`. Verify `idx_mle_coords` is gone and the last query returns 0 rows. Do not run it in parallel with Step 3.
- [ ] **Step 3: Presence-noise audit rows.** Run `delete-presence-noise-audit.sql`: first the dry-run (prints the count, expected ≈ 720k), then `-v apply=1 -v approved=1` at night, resuming with `start_block` if interrupted. Verify the `table_name='users' AND operation='update'` sample count drops to ~0. The retention policy (12 months) is **deferred**: no row is older than 2026-03, and an automatic delete means lifting the `audit_logs_no_delete` RULE, which is a security-control decision for later.
- [ ] **Step 4: After the deploy.** Run `select extensions.pg_stat_statements_reset();`. 3 days later, compare `realtime.list_changes` calls (expected ≈ 0), `pgbouncer.get_auth` / `pg_type` calls (expected ≪ 2,500/day), and the host metrics (swap-in ≈ 0, MemAvailable steady). Also confirm the old unwindowed map query (queryid 1438112781189751910) gets no new calls: it is already replaced by `machine_last_positions` (00081), so no code change is needed there.

### Task 9: Hand-off

- [ ] **Step 1:** Run `./strawboss.sh typecheck domain && ./strawboss.sh typecheck backend && ./strawboss.sh typecheck admin-web && ./strawboss.sh lint && pnpm --filter @strawboss/domain test`. Expected: all pass.
- [ ] **Step 2:** `git push` (main).
- [ ] **Step 3:** Tell the user:
  - deploy = backend + admin-web, and it carries the 56 pending commits (follow STATE.md order);
  - set `OPS_ALERT_EMAIL` (plus `RESEND_*` if email is wanted) in the stack env;
  - Task 8's DB steps wait for the user's "go".
- [ ] **Step 4:** Update the memory `project_login_complaints_supabase_outages` (what shipped, what is pending).
