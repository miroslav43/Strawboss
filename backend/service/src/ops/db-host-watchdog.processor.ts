import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Inject } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Job } from 'bullmq';
import type { Redis } from 'ioredis';
import type { Logger } from 'winston';
import { WINSTON_MODULE_PROVIDER } from 'nest-winston';
import { sql } from 'drizzle-orm';
import {
  evaluateDbHost,
  parseNodeMetrics,
  stepNotify,
  type DbHostLevel,
  type DbHostNotifyState,
  type DbHostSample,
  type DbHostVerdict,
} from '@strawboss/domain';
import { DrizzleProvider } from '../database/drizzle.provider';
import { REDIS_CONNECTION } from '../config/redis.config';
import { QUEUE_DB_HOST_WATCHDOG } from '../jobs/queues';
import { withDeadline } from '../auth/jwks-fetch';
import { fetchWithDeadline } from '../common/http/fetch-with-deadline';
import { postResendEmail } from '../messaging/resend-client';

const PREV_SAMPLE_KEY = 'strawboss:ops:dbhost:prev';
const NOTIFY_STATE_KEY = 'strawboss:ops:dbhost:notify';
const UNKNOWN_LOGGED_KEY = 'strawboss:ops:dbhost:unknown_logged';
const NO_CHANNEL_LOGGED_KEY = 'strawboss:ops:dbhost:no_channel_logged';
const PREV_SAMPLE_TTL_S = 3600;
const NOTIFY_STATE_TTL_S = 7 * 24 * 3600;
const UNKNOWN_LOG_EVERY_S = 3600;
const NO_CHANNEL_LOG_EVERY_S = 24 * 3600;
const METRICS_TIMEOUT_MS = 10_000;
const PING_TIMEOUT_MS = 5_000;

const MiB = 1024 * 1024;

const LEVEL_RO: Record<DbHostLevel, string> = {
  ok: 'OK (revenit la normal)',
  warn: 'ATENȚIE',
  critical: 'CRITIC',
  unknown: 'necunoscut',
};

/**
 * DB-host watchdog — the early warning the 14/15/18 Dec 2026 outages did not have.
 *
 * The Supabase DB host ran out of memory and thrashed swap for hours; Postgres and Auth
 * stalled and every login failed, and we learned it from users. Every 5 minutes this job
 * reads Supabase's privileged metrics endpoint (node_exporter memory/swap fields) and
 * times a `SELECT 1` through the app's own pool (so a saturated pool shows up as a slow
 * ping), then lets `evaluateDbHost` / `stepNotify` (@strawboss/domain) decide — an alarm or a
 * recovery must hold for two consecutive runs (10 min) before anyone is notified.
 *
 * It deliberately writes nothing to Postgres: when the DB is the thing failing, an alert
 * stored there is the alert nobody sees. State lives in Redis, the notification goes to
 * the winston log (error / warn / info) and — when OPS_ALERT_EMAIL and RESEND_* are set —
 * straight to Resend (not the outbox, which is a DB table).
 *
 * Runs only where DB_WATCHDOG_ENABLED=true (declared in docker-stack.yml): dev and prod
 * share .env and the production database, so a dev backend must not double the alerts.
 * Never throws — a failing check must not turn into a failing job loop.
 */
@Processor(QUEUE_DB_HOST_WATCHDOG)
export class DbHostWatchdogProcessor extends WorkerHost {
  constructor(
    private readonly drizzleProvider: DrizzleProvider,
    private readonly config: ConfigService,
    @Inject(REDIS_CONNECTION) private readonly redis: Redis,
    @Inject(WINSTON_MODULE_PROVIDER) private readonly winston: Logger,
  ) {
    super();
  }

  async process(_job: Job): Promise<void> {
    if (this.config.get<string>('DB_WATCHDOG_ENABLED') !== 'true') return;
    try {
      await this.check();
    } catch (err) {
      this.winston.warn('DB host watchdog: check failed', {
        context: 'DbHostWatchdog',
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async check(): Promise<void> {
    const now = Date.now();
    await this.warnIfNoChannel();
    const [sample, dbPingMs] = await Promise.all([this.readMetrics(now), this.ping()]);
    const prev = await this.readJson<DbHostSample>(PREV_SAMPLE_KEY);
    const verdict = evaluateDbHost(sample, prev, dbPingMs);
    if (sample) {
      await this.redis.set(PREV_SAMPLE_KEY, JSON.stringify(sample), 'EX', PREV_SAMPLE_TTL_S);
    }

    const details = {
      context: 'DbHostWatchdog',
      level: verdict.level,
      reasons: verdict.reasons,
      memAvailableMiB: sample ? Math.round(sample.memAvailableBytes / MiB) : null,
      swapInPagesPerSec: verdict.swapInPagesPerSec,
      dbPingMs,
    };
    // Every verdict, so the thresholds can be tuned from logs/web/debug.
    this.winston.debug('DB host verdict', details);

    if (verdict.level === 'unknown') {
      // The metrics endpoint (not the DB) is the problem: say so once an hour, no email.
      const first = await this.redis.set(UNKNOWN_LOGGED_KEY, '1', 'EX', UNKNOWN_LOG_EVERY_S, 'NX');
      if (first === 'OK') {
        this.winston.warn('DB host watchdog: host metrics unavailable', {
          context: 'DbHostWatchdog',
          dbPingMs,
        });
      }
      return;
    }

    const prevState = await this.readJson<DbHostNotifyState>(NOTIFY_STATE_KEY);
    const { notify, state } = stepNotify(prevState, verdict.level, now);
    await this.redis.set(NOTIFY_STATE_KEY, JSON.stringify(state), 'EX', NOTIFY_STATE_TTL_S);
    if (!notify) return;

    if (verdict.level === 'critical') this.winston.error('DB host CRITICAL', details);
    else if (verdict.level === 'warn') this.winston.warn('DB host degraded', details);
    else this.winston.info('DB host recovered', details);

    await this.email(verdict, sample, dbPingMs);
  }

  /** Once a day: an enabled watchdog with nowhere to send alerts is only half on. */
  private async warnIfNoChannel(): Promise<void> {
    if (this.recipients().length > 0 && this.resendConfigured()) return;
    const first = await this.redis.set(
      NO_CHANNEL_LOGGED_KEY,
      '1',
      'EX',
      NO_CHANNEL_LOG_EVERY_S,
      'NX',
    );
    if (first === 'OK') {
      this.winston.warn(
        'DB host watchdog: no alert email configured (OPS_ALERT_EMAIL + RESEND_API_KEY + RESEND_FROM) — alerts go to the logs only',
        { context: 'DbHostWatchdog' },
      );
    }
  }

  private recipients(): string[] {
    return (this.config.get<string>('OPS_ALERT_EMAIL') ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }

  private resendConfigured(): boolean {
    return Boolean(
      this.config.get<string>('RESEND_API_KEY') && this.config.get<string>('RESEND_FROM'),
    );
  }

  /** Host memory sample, or null when the endpoint is unreachable / unparseable. */
  private async readMetrics(now: number): Promise<DbHostSample | null> {
    const base = this.config.get<string>('SUPABASE_URL');
    const key = this.config.get<string>('SUPABASE_SERVICE_ROLE_KEY');
    if (!base || !key) return null;
    try {
      const res = await fetchWithDeadline(
        `${base.replace(/\/+$/, '')}/customer/v1/privileged/metrics`,
        {
          headers: {
            Authorization: `Basic ${Buffer.from(`service_role:${key}`).toString('base64')}`,
          },
        },
        METRICS_TIMEOUT_MS,
      );
      if (!res.ok) return null;
      return parseNodeMetrics(await res.text(), now);
    } catch {
      return null;
    }
  }

  /** Milliseconds for `SELECT 1` through the app pool, or null on failure/timeout. */
  private async ping(): Promise<number | null> {
    const started = Date.now();
    try {
      await withDeadline(
        this.drizzleProvider.db.execute(sql`SELECT 1`),
        PING_TIMEOUT_MS,
        'db-host-watchdog ping',
      );
      return Date.now() - started;
    } catch {
      return null;
    }
  }

  private async readJson<T>(key: string): Promise<T | null> {
    try {
      const raw = await this.redis.get(key);
      return raw ? (JSON.parse(raw) as T) : null;
    } catch {
      return null;
    }
  }

  private async email(
    verdict: DbHostVerdict,
    sample: DbHostSample | null,
    dbPingMs: number | null,
  ): Promise<void> {
    const to = this.recipients();
    const apiKey = this.config.get<string>('RESEND_API_KEY');
    const from = this.config.get<string>('RESEND_FROM');
    if (to.length === 0 || !apiKey || !from) return;

    const lines = [
      `Starea serverului de bază de date (Supabase): ${LEVEL_RO[verdict.level]}`,
      '',
      ...(verdict.reasons.length > 0
        ? ['Motive:', ...verdict.reasons.map((r) => `  - ${r}`), '']
        : []),
      sample
        ? `Memorie disponibilă: ${Math.round(sample.memAvailableBytes / MiB)} MiB din ${Math.round(sample.memTotalBytes / MiB)} MiB`
        : 'Memorie: indisponibil (endpoint-ul de metrici nu a răspuns)',
      sample
        ? `Swap folosit: ${Math.round((sample.swapTotalBytes - sample.swapFreeBytes) / MiB)} MiB`
        : '',
      `Swap-in: ${verdict.swapInPagesPerSec === null ? 'n/a' : `${verdict.swapInPagesPerSec.toFixed(1)} pagini/s`}`,
      `Ping DB: ${dbPingMs === null ? 'eșuat / peste 5 s' : `${dbPingMs} ms`}`,
      '',
      verdict.level === 'ok'
        ? 'Serverul și-a revenit.'
        : 'Dacă persistă, utilizatorii nu se mai pot autentifica. Verifică în dashboard-ul Supabase: Reports → Database (memorie, swap).',
      `Ora: ${new Date().toISOString()}`,
    ].filter((l, i, all) => l !== '' || all[i - 1] !== '');

    const subject = `[StrawBoss] Server DB: ${LEVEL_RO[verdict.level]}`;
    for (const addr of to) {
      const result = await postResendEmail(apiKey, from, {
        to: addr,
        subject,
        text: lines.join('\n'),
      });
      if (!result.ok) {
        this.winston.warn('DB host watchdog: alert email failed', {
          context: 'DbHostWatchdog',
          error: result.error,
        });
      }
    }
  }
}
