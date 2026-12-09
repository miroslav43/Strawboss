import { Inject, Injectable } from '@nestjs/common';
import { Redis } from 'ioredis';
import type { Logger } from 'winston';
import { WINSTON_MODULE_PROVIDER } from 'nest-winston';
import { REDIS_CONNECTION } from '../../config/redis.config';
import { withDeadline } from '../../auth/jwks-fetch';

/** Outcome of one counted attempt. */
export interface RateLimitResult {
  /** False when the caller is over its budget (or locked out) and must get a 429. */
  allowed: boolean;
  /** Attempts counted in the current window, including this one (0 while locked). */
  count: number;
  /** Seconds until the caller may try again; 0 when `allowed`. */
  retryAfterSec: number;
  /** True only on the single call that tipped the counter over (log-once marker). */
  newlyBlocked: boolean;
  /** Redis was unreachable/slow, so the attempt was waved through. */
  failedOpen: boolean;
}

export interface LockoutOptions {
  /** Attempts allowed per `windowSec` before the key is locked. */
  limit: number;
  windowSec: number;
  /**
   * Lock durations, in seconds, for the 1st, 2nd, 3rd... time the budget is
   * blown inside `strikeTtlSec`; the last entry repeats. This is the
   * "progressive lockout".
   */
  lockoutStepsSec: readonly number[];
  /** How long a strike is remembered. */
  strikeTtlSec: number;
}

/**
 * Fixed window: INCR, arm the TTL on the first hit, report the remaining TTL.
 * One EVAL so a crash between INCR and EXPIRE can never leave an immortal counter
 * (which would lock the key forever). Self-heals a counter that somehow has no TTL.
 */
const HIT_SCRIPT = `
local c = redis.call('INCR', KEYS[1])
if c == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
local ttl = redis.call('TTL', KEYS[1])
if ttl < 0 then redis.call('EXPIRE', KEYS[1], ARGV[1]); ttl = tonumber(ARGV[1]) end
return {c, ttl}
`;

/**
 * Counted window with a progressive lockout.
 * KEYS: count, lock, strikes.  ARGV: limit, windowSec, strikeTtlSec, step1, step2...
 * Returns {allowed, count, retryAfter, newlyBlocked}.
 */
const LOCKOUT_SCRIPT = `
local lockTtl = redis.call('TTL', KEYS[2])
if lockTtl > 0 then return {0, 0, lockTtl, 0} end
local c = redis.call('INCR', KEYS[1])
if c == 1 then redis.call('EXPIRE', KEYS[1], ARGV[2]) end
if c > tonumber(ARGV[1]) then
  local strikes = redis.call('INCR', KEYS[3])
  redis.call('EXPIRE', KEYS[3], ARGV[3])
  local nSteps = #ARGV - 3
  local idx = strikes
  if idx > nSteps then idx = nSteps end
  local lock = tonumber(ARGV[3 + idx])
  redis.call('SET', KEYS[2], '1', 'EX', lock)
  redis.call('DEL', KEYS[1])
  return {0, c, lock, 1}
end
return {1, c, 0, 0}
`;

/**
 * A Redis call must never slow the request it is protecting by more than this:
 * the shared client's own `commandTimeout` is 1.5 s, far too long for a hook
 * that runs on every public request.
 */
const CALL_DEADLINE_MS = 250;
/** After a Redis failure, skip the limiter entirely for this long (no per-request wait). */
const DEGRADED_COOLDOWN_MS = 10_000;
/** The "failing open" warning is written at most this often. */
const FAIL_OPEN_LOG_EVERY_MS = 60_000;

const KEY_PREFIX = 'rl:';

/**
 * Redis-backed rate limiter for the Fastify hook in `rate-limit.hook.ts` (and for
 * any service that needs a counted window, e.g. a per-username lockout).
 *
 * FAILS OPEN: if Redis is down, slow or errors, every attempt is allowed and the
 * condition is logged (rate-limited). Availability of login / fleet check-in /
 * the public portal outranks throttling; the same stance as PinThrottleService.
 * The degraded flag is process-local on purpose — it is only a "stop waiting on a
 * dead dependency" circuit-breaker, never shared truth.
 */
@Injectable()
export class RedisRateLimiter {
  private degradedUntil = 0;
  private lastFailOpenLogAt = 0;

  constructor(
    @Inject(REDIS_CONNECTION) private readonly redis: Redis,
    @Inject(WINSTON_MODULE_PROVIDER) private readonly winston: Logger,
  ) {}

  /** Counts one attempt on `key` (a caller-chosen namespace, no PII) within `windowSec`. */
  async hit(key: string, limit: number, windowSec: number): Promise<RateLimitResult> {
    const raw = await this.run('hit', () =>
      this.redis.eval(HIT_SCRIPT, 1, KEY_PREFIX + key, String(windowSec)),
    );
    if (raw === null) return this.failOpenResult();
    const [count, ttl] = this.asNumbers(raw);
    const allowed = count <= limit;
    return {
      allowed,
      count,
      retryAfterSec: allowed ? 0 : Math.max(1, ttl),
      newlyBlocked: count === limit + 1,
      failedOpen: false,
    };
  }

  /**
   * Counts one attempt on `key`; once more than `opts.limit` land inside
   * `opts.windowSec` the key is LOCKED for the next step of `lockoutStepsSec`
   * (each lock inside `strikeTtlSec` escalates). While locked, attempts are
   * refused without being counted.
   */
  async hitWithLockout(key: string, opts: LockoutOptions): Promise<RateLimitResult> {
    const base = KEY_PREFIX + key;
    const raw = await this.run('hitWithLockout', () =>
      this.redis.eval(
        LOCKOUT_SCRIPT,
        3,
        `${base}:n`,
        `${base}:lock`,
        `${base}:strikes`,
        String(opts.limit),
        String(opts.windowSec),
        String(opts.strikeTtlSec),
        ...opts.lockoutStepsSec.map(String),
      ),
    );
    if (raw === null) return this.failOpenResult();
    const [allowed, count, retryAfter, newlyBlocked] = this.asNumbers(raw);
    return {
      allowed: allowed === 1,
      count,
      retryAfterSec: allowed === 1 ? 0 : Math.max(1, retryAfter),
      newlyBlocked: newlyBlocked === 1,
      failedOpen: false,
    };
  }

  private failOpenResult(): RateLimitResult {
    return { allowed: true, count: 0, retryAfterSec: 0, newlyBlocked: false, failedOpen: true };
  }

  private asNumbers(raw: unknown): number[] {
    if (!Array.isArray(raw)) return [0, 0, 0, 0];
    return raw.map((v) => Number(v) || 0);
  }

  /** Runs one Redis call with a short deadline; null = "treat as unavailable". */
  private async run(op: string, exec: () => Promise<unknown>): Promise<unknown | null> {
    const now = Date.now();
    if (now < this.degradedUntil) return null;
    if (this.redis.status !== 'ready') {
      this.markDegraded(op, new Error(`redis status ${this.redis.status}`));
      return null;
    }
    try {
      return await withDeadline(exec(), CALL_DEADLINE_MS, `rate-limit ${op}`);
    } catch (err) {
      this.markDegraded(op, err);
      return null;
    }
  }

  private markDegraded(op: string, err: unknown): void {
    const now = Date.now();
    this.degradedUntil = now + DEGRADED_COOLDOWN_MS;
    if (now - this.lastFailOpenLogAt < FAIL_OPEN_LOG_EVERY_MS) return;
    this.lastFailOpenLogAt = now;
    this.winston.warn(
      'RedisRateLimiter: Redis unavailable, failing open (requests are NOT throttled)',
      {
        context: 'RedisRateLimiter',
        op,
        err: err instanceof Error ? { name: err.name, message: err.message } : String(err),
      },
    );
  }
}
