import { randomBytes } from 'node:crypto';
import { Inject, Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Logger } from 'winston';
import { WINSTON_MODULE_PROVIDER } from 'nest-winston';
import { EventLoopLagMonitor } from '../common/event-loop-lag';
import { boundedJwksFetch, withDeadline } from '../auth/jwks-fetch';

/** Route (under the global prefix) the loopback probe calls: authenticated, does nothing. */
export const AUTH_PROBE_PATH = '/api/v1/health/auth-probe';

/** The auth self-probe must be answered within this long (override: HEALTH_AUTH_PROBE_TIMEOUT_MS). */
const DEFAULT_PROBE_TIMEOUT_MS = 3_000;
/** Event loop worse than this is "wedged" (override: HEALTH_EVENT_LOOP_LAG_MS). */
const DEFAULT_MAX_LOOP_LAG_MS = 5_000;
/** How far back the lag check looks — about one Swarm health interval. */
const LAG_WINDOW_MS = 10_000;
/** A probe result younger than this is reused instead of firing another request. */
const PROBE_REUSE_MS = 3_000;
/** Refresh of the real signing-key id the probe token carries (one tiny GET per replica). */
const KID_REFRESH_MS = 10 * 60_000;
const KID_FETCH_TIMEOUT_MS = 5_000;
/** The on-demand reachability check made right after a probe got no answer. */
const JWKS_REACHABILITY_TIMEOUT_MS = 1_000;
/** The "degraded, not restarting" warning is written at most this often. */
const DEGRADED_LOG_EVERY_MS = 60_000;
/** Probe token `kid` when none is known yet. The verify fails either way. */
const FALLBACK_KID = 'strawboss-health-probe';

export interface AuthProbeResult {
  /** The guard answered in time (401, or 503 from its own deadline) — it is not wedged. */
  ok: boolean;
  /** HTTP status, or null when no answer arrived in time / the connection failed. */
  status: number | null;
  durationMs: number;
  error?: string;
  /**
   * Set when `ok` is true although the guard could not verify against its signing
   * keys: the JWKS endpoint itself is unreachable (an outage outside this process).
   * Reported, never restarted over.
   */
  degraded?: 'jwks-unreachable' | 'guard-503';
}

export interface LiveReport {
  healthy: boolean;
  reasons: string[];
  eventLoopLagMs: number;
  authProbe: AuthProbeResult | null;
  uptimeSec: number;
}

function envNumber(raw: string | undefined, fallback: number, min: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n >= min ? n : fallback;
}

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

/**
 * Liveness decision for `GET /api/v1/health/live`, the Swarm healthcheck.
 *
 * Fails when THIS PROCESS is wedged, and only then:
 *  (a) the authenticated request path does not answer: a loopback HTTP request
 *      carrying an obviously invalid ES256 JWT must come back as 401 within ~3 s.
 *      This is exactly the manual probe that diagnosed the 2026-12-07/08 incident
 *      (one replica's JWKS download hung forever; every ES256 request on it
 *      waited, while /health still said 200 and the VIP kept sending it half the
 *      traffic). It exercises the real stack — socket, Fastify hooks, Nest guard
 *      chain, jose, the JWKS cache/fetch;
 *  (b) the event loop is blocked for more than 5 s.
 *
 * Deliberately NOT part of the decision:
 *  - database reachability. A pooler outage hits both replicas at once; failing
 *    the healthcheck would make Swarm kill and restart both in a loop, turning a
 *    degraded service into a dead one, and a restart does not fix an external
 *    outage. DB trouble is for alerting, not for restarts;
 *  - a 503 from the guard. That is the guard's OWN deadline firing ("signing keys
 *    unavailable") — the process is demonstrably responsive and the cause is
 *    outside it;
 *  - an outage of the Supabase JWKS endpoint itself. A probe that gets no answer
 *    can mean two very different things: this replica's key download is stuck
 *    (restart cures it — the incident) or Supabase Auth is down for everybody (a
 *    restart cures nothing, and killing both replicas would also take down the
 *    fleet check-ins, which carry no JWT). So after a silent probe the replica asks
 *    the JWKS endpoint ITSELF, with its own short bounded fetch: unreachable ->
 *    external outage -> still healthy, logged as degraded; reachable but the guard
 *    stayed silent -> wedged -> 503.
 *    Only silence with a reachable key endpoint, a refused connection or an
 *    unexpected status counts as wedged.
 */
@Injectable()
export class HealthService implements OnModuleInit, OnModuleDestroy {
  private readonly lag = new EventLoopLagMonitor();
  private readonly startedAt = Date.now();
  private probeKid: string | null = null;
  private kidTimer: NodeJS.Timeout | null = null;
  private lastDegradedLogAt = 0;
  private lastProbe: { at: number; result: AuthProbeResult } | null = null;
  private probeInFlight: Promise<AuthProbeResult> | null = null;

  constructor(
    private readonly config: ConfigService,
    @Inject(WINSTON_MODULE_PROVIDER) private readonly winston: Logger,
  ) {}

  onModuleInit(): void {
    this.lag.start();
    if (!this.probeEnabled()) return;
    // Best-effort and off the request path: until it lands, the probe uses a
    // placeholder kid, which makes jose ask the JWKS endpoint (rate-limited by its
    // own 30 s cooldown) instead of verifying against its cache.
    void this.refreshKid();
    this.kidTimer = setInterval(() => void this.refreshKid(), KID_REFRESH_MS);
    this.kidTimer.unref();
  }

  onModuleDestroy(): void {
    this.lag.stop();
    if (this.kidTimer) clearInterval(this.kidTimer);
    this.kidTimer = null;
  }

  /** HEALTH_AUTH_PROBE=off disables (a) — an escape hatch, not a normal setting. */
  private probeEnabled(): boolean {
    return (process.env.HEALTH_AUTH_PROBE ?? 'on').toLowerCase() !== 'off';
  }

  async live(): Promise<LiveReport> {
    const maxLag = envNumber(process.env.HEALTH_EVENT_LOOP_LAG_MS, DEFAULT_MAX_LOOP_LAG_MS, 500);
    const eventLoopLagMs = this.lag.worstLagMs(LAG_WINDOW_MS);
    const reasons: string[] = [];
    if (eventLoopLagMs > maxLag) {
      reasons.push(`event loop lagged ${eventLoopLagMs} ms (limit ${maxLag} ms)`);
    }

    let authProbe: AuthProbeResult | null = null;
    if (this.probeEnabled()) {
      authProbe = await this.runProbe();
      if (!authProbe.ok) {
        reasons.push(
          authProbe.status === null
            ? `auth probe got no answer in ${authProbe.durationMs} ms (${authProbe.error ?? 'timeout'})`
            : `auth probe answered ${authProbe.status} instead of 401`,
        );
      }
    }

    const healthy = reasons.length === 0;
    if (!healthy) {
      this.winston.error(`Liveness check FAILED: ${reasons.join('; ')}`, {
        context: 'HealthService',
        eventLoopLagMs,
        authProbe,
      });
    }
    return {
      healthy,
      reasons,
      eventLoopLagMs,
      authProbe,
      uptimeSec: Math.round((Date.now() - this.startedAt) / 1000),
    };
  }

  private runProbe(): Promise<AuthProbeResult> {
    const recent = this.lastProbe;
    if (recent && Date.now() - recent.at < PROBE_REUSE_MS) return Promise.resolve(recent.result);
    if (this.probeInFlight) return this.probeInFlight;
    const p = this.probeOnce()
      .then((result) => {
        this.lastProbe = { at: Date.now(), result };
        return result;
      })
      .finally(() => {
        this.probeInFlight = null;
      });
    this.probeInFlight = p;
    return p;
  }

  private async probeOnce(): Promise<AuthProbeResult> {
    const timeoutMs = envNumber(
      process.env.HEALTH_AUTH_PROBE_TIMEOUT_MS,
      DEFAULT_PROBE_TIMEOUT_MS,
      500,
    );
    const port = process.env.PORT ?? '3001';
    const startedAt = Date.now();
    try {
      // withDeadline is the backstop for a fetch that ignores its own signal (the
      // exact failure mode of the incident); the signal itself closes the socket.
      const res = await withDeadline(
        fetch(`http://127.0.0.1:${port}${AUTH_PROBE_PATH}`, {
          headers: { authorization: `Bearer ${this.buildProbeToken()}` },
          signal: AbortSignal.timeout(timeoutMs),
        }).then(async (r) => {
          await r.arrayBuffer();
          return r;
        }),
        timeoutMs + 500,
        'auth self-probe',
      );
      const durationMs = Date.now() - startedAt;
      // 401 = the guard verified-and-rejected the token: the whole path works.
      if (res.status === 401) return { ok: true, status: res.status, durationMs };
      // 503 = the guard's own JWKS deadline fired: responsive, cause is external.
      if (res.status === 503) {
        return { ok: true, status: res.status, durationMs, degraded: 'guard-503' };
      }
      return this.classifySilence({ status: res.status, durationMs });
    } catch (err) {
      return this.classifySilence({
        status: null,
        durationMs: Date.now() - startedAt,
        error: err instanceof Error ? err.name : String(err),
      });
    }
  }

  /**
   * The guard did not answer 401/503 (no answer in time, refused connection, or a
   * status that should be impossible). Decides between "wedged" and "the signing
   * keys are unreachable for everybody" — see the class comment.
   *
   * Only a SILENT or timed-out guard is excused: an unexpected 200/500 is a real
   * defect whatever JWKS is doing.
   */
  private async classifySilence(
    failure: Pick<AuthProbeResult, 'status' | 'durationMs' | 'error'>,
  ): Promise<AuthProbeResult> {
    const bad: AuthProbeResult = { ok: false, ...failure };
    if (failure.status !== null) return bad;
    const outage = await this.jwksUnreachable();
    if (!outage) return bad;
    const now = Date.now();
    if (now - this.lastDegradedLogAt >= DEGRADED_LOG_EVERY_MS) {
      this.lastDegradedLogAt = now;
      this.winston.warn(
        'Health: signing keys (JWKS) unreachable from this replica — external outage, NOT restarting',
        { context: 'HealthService', probeDurationMs: failure.durationMs },
      );
    }
    return { ok: true, ...failure, degraded: 'jwks-unreachable' };
  }

  /**
   * True when this process cannot download the JWKS RIGHT NOW. Asked fresh on every
   * silent probe (never remembered from an earlier minute — a stale "it was down"
   * would excuse a real wedge after the outage ended) with a short bounded fetch, so
   * the whole liveness answer stays inside Swarm's 5 s healthcheck timeout.
   */
  private async jwksUnreachable(): Promise<boolean> {
    if (this.jwksBaseUrl() === null) return false;
    return (await this.fetchJwks(JWKS_REACHABILITY_TIMEOUT_MS)) === null;
  }

  /** An ES256-shaped JWT that cannot possibly verify (random signature). */
  private buildProbeToken(): string {
    const nowSec = Math.floor(Date.now() / 1000);
    const header = { alg: 'ES256', typ: 'JWT', kid: this.probeKid ?? FALLBACK_KID };
    const payload = {
      sub: '00000000-0000-0000-0000-000000000000',
      role: 'authenticated',
      aud: 'authenticated',
      iss: 'supabase',
      iat: nowSec,
      exp: nowSec + 60,
    };
    return `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}.${b64url(randomBytes(64))}`;
  }

  private jwksBaseUrl(): string | null {
    return this.config.get<string>('SUPABASE_URL') || null;
  }

  /**
   * One bounded download of the project's JWKS. Returns its keys, or null on ANY
   * failure (or when SUPABASE_URL is unset).
   */
  private async fetchJwks(
    timeoutMs: number,
  ): Promise<Array<{ kid?: unknown; alg?: unknown; kty?: unknown }> | null> {
    const base = this.jwksBaseUrl();
    if (!base) return null;
    try {
      const res = await boundedJwksFetch(timeoutMs)(`${base}/auth/v1/.well-known/jwks.json`, {
        headers: { accept: 'application/json' },
      });
      if (!res.ok) throw new Error(`JWKS HTTP ${res.status}`);
      const jwks = (await res.json()) as {
        keys?: Array<{ kid?: unknown; alg?: unknown; kty?: unknown }>;
      };
      return jwks.keys ?? [];
    } catch (err) {
      this.winston.debug('Health probe: JWKS download failed', {
        context: 'HealthService',
        err: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  /** Picks a real `kid` from the project's JWKS so the probe is verified from jose's cache. */
  private async refreshKid(): Promise<void> {
    const keys = await this.fetchJwks(KID_FETCH_TIMEOUT_MS);
    const key = (keys ?? []).find(
      (k) => typeof k.kid === 'string' && (k.alg === 'ES256' || k.kty === 'EC'),
    );
    if (key && typeof key.kid === 'string') this.probeKid = key.kid;
  }
}
