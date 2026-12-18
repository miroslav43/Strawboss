import { Inject, Injectable, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { drizzle, PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import type { Logger } from 'winston';
import { WINSTON_MODULE_PROVIDER } from 'nest-winston';

export const DRIZZLE = 'DRIZZLE';

/** A positive integer from env, or null when unset/invalid. */
function positiveIntEnv(raw: string | undefined): number | null {
  if (raw === undefined || raw.trim() === '') return null;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

@Injectable()
export class DrizzleProvider implements OnModuleInit {
  public db!: PostgresJsDatabase;
  /** Raw postgres.js client — exposed for connection-pinned work such as
   *  session-level advisory locks (see TripsService.onModuleInit). */
  public client!: ReturnType<typeof postgres>;

  constructor(
    private readonly configService: ConfigService,
    @Inject(WINSTON_MODULE_PROVIDER) private readonly winston: Logger,
  ) {}

  onModuleInit() {
    const connectionString = this.configService.getOrThrow<string>('DATABASE_URL');

    // Server-side guards, sent as connection startup parameters — OFF unless
    // DB_STATEMENT_TIMEOUT_MS is set. The Supabase session pooler (Supavisor) may
    // reject startup parameters it does not know, and a rejected parameter means
    // NO connection, i.e. a total outage at boot; so the switch stays off until a
    // human has confirmed on a real connection that the pooler accepts them
    // (`SHOW statement_timeout` after a deploy with it set), then flips it on.
    //  - statement_timeout:  a runaway query is cancelled instead of pinning one of
    //    the 4 pool connections for minutes (12-02/12-03: check-ins took up to 442 s);
    //  - lock_timeout:       a statement stuck behind a lock gives up;
    //  - idle_in_transaction_session_timeout: a transaction whose client vanished
    //    releases its connection and locks.
    // Legitimately long statements (reports, retention deletes) must use
    // `SET LOCAL statement_timeout` inside their own transaction.
    const statementTimeoutMs = positiveIntEnv(process.env.DB_STATEMENT_TIMEOUT_MS);
    const lockTimeoutMs = positiveIntEnv(process.env.DB_LOCK_TIMEOUT_MS) ?? 10_000;
    const idleInTxTimeoutMs = positiveIntEnv(process.env.DB_IDLE_IN_TX_TIMEOUT_MS) ?? 60_000;
    const connection =
      statementTimeoutMs !== null
        ? {
            statement_timeout: statementTimeoutMs,
            lock_timeout: lockTimeoutMs,
            idle_in_transaction_session_timeout: idleInTxTimeoutMs,
          }
        : undefined;
    if (connection) {
      this.winston.info('Postgres session timeouts enabled via DB_STATEMENT_TIMEOUT_MS', {
        context: 'DrizzleProvider',
        ...connection,
      });
    }

    // The API runs as 2 replicas behind Swarm and DATABASE_URL points at the
    // Supabase session-mode pooler (one upstream server connection held per
    // client connection, pool_size 15). Cap each replica's pool so the fleet
    // fits the pooler budget INCLUDING a rolling deploy: with start-first +
    // parallelism 1 the rollout briefly runs 3 replicas, so the ceiling is
    // 3 × max. max:4 → 12 at peak, 8 steady — leaving headroom for CLI psql
    // (db:migrate, release registration) and one-off admin work. The previous
    // max:8 made 2 replicas alone reach 16 ≥ 15 and starved every CLI
    // connection with EMAXCONNSESSION. (Transaction mode / port 6543 would lift
    // the budget but breaks the session-level pg_advisory_lock in
    // trips.service.ts, so it needs a refactor first — not a drop-in switch.)
    const client = postgres(connectionString, {
      max: 4,
      // Seconds an idle connection is kept before being closed. Was 20: between
      // requests the pool emptied and every burst reconnected — ~2,500
      // reconnects/day, each costing a pooler auth lookup (pgbouncer.get_auth),
      // a DISCARD ALL and postgres.js's pg_type fetch on a fresh backend
      // (1.36M / 906k / 666k calls since 2026-03 in pg_stat_statements). On the
      // small Supabase host that churn is memory and CPU it cannot spare (see
      // the 14/15/18 Dec 2026 outages). 10 min keeps a warm pool without raising
      // the ceiling: max is still 4 per replica, so the session-pooler budget
      // above is unchanged, and max_lifetime below still recycles connections.
      idle_timeout: 600,
      // Seconds to wait for a connection to be established. A pooler under a
      // connect storm answers slowly or not at all; without this bound a request
      // waits as long as the OS gives it.
      connect_timeout: 10,
      // Seconds a connection lives before being recycled (checked when idle).
      // Explicit so the value is a decision, not a library default: it keeps
      // long-lived sessions from outliving a pooler/server restart unnoticed.
      // 30–60 min (the library's own range) with the jitter drawn once per
      // process, so the two replicas do not recycle their pools in lockstep.
      max_lifetime: 30 * 60 + Math.floor(Math.random() * 30 * 60),
      ...(connection ? { connection } : {}),
    });
    this.client = client;
    this.db = drizzle(client);
  }
}
