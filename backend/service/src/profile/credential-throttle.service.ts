import {
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Redis } from 'ioredis';
import type { Logger } from 'winston';
import { WINSTON_MODULE_PROVIDER } from 'nest-winston';
import { REDIS_CONNECTION } from '../config/redis.config';
import { withDeadline } from '../auth/jwks-fetch';

/**
 * Reserve one attempt: INCR and arm the window on the first one, in ONE EVAL so
 * concurrent requests cannot both read "below the limit" before either counts
 * (the TOCTOU a GET-then-INCR had). Self-heals a counter left without a TTL,
 * which would otherwise be a lock that never lifts. Returns {count, ttl}.
 */
const RESERVE_SCRIPT = `
local c = redis.call('INCR', KEYS[1])
if c == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
local ttl = redis.call('TTL', KEYS[1])
if ttl < 0 then redis.call('EXPIRE', KEYS[1], ARGV[1]); ttl = tonumber(ARGV[1]) end
return {c, ttl}
`;

/** A Redis call must not hold the request longer than this. */
const REDIS_DEADLINE_MS = 2_000;

/**
 * Per-user lockout for `POST /profile/change-password`.
 *
 * That endpoint answers "is this the account's current PIN/password?" — with a
 * 4-digit PIN that is an oracle for 9000 guesses, and whoever holds a stolen
 * access token could walk through it and then set a PIN of their own. Supabase
 * Auth's own sign-in rate limit does not help: every check leaves from the
 * backend's one IP, so that limit is shared by every user and a single attacker
 * can burn it for all of them.
 *
 * So the count is kept here, per USER, and an attempt is RESERVED (counted)
 * atomically BEFORE the credential is checked: at most `MAX_ATTEMPTS` checks per
 * `WINDOW_SEC` (counted from the first one) reach Auth, however many requests
 * race in parallel; the rest get 429 without touching Auth. A correct credential
 * clears the count, so normal use never accumulates.
 *
 * Fails CLOSED (503) when Redis is unavailable: this is a credential oracle, and
 * "no counter" must never mean "unlimited guesses". Changing one's own PIN is
 * rare and can wait for Redis to come back.
 */
@Injectable()
export class CredentialThrottleService {
  /** Checks of the current credential allowed per window (the 6th is refused). */
  static readonly MAX_ATTEMPTS = 5;
  static readonly WINDOW_SEC = 900;

  constructor(
    @Inject(REDIS_CONNECTION) private readonly redis: Redis,
    @Inject(WINSTON_MODULE_PROVIDER) private readonly winston: Logger,
  ) {}

  private key(userId: string): string {
    return `cred:fail:${userId}`;
  }

  /**
   * Counts one credential check for `userId` BEFORE it is made. Throws 429
   * (`TOO_MANY_ATTEMPTS`) when the window's allowance is used up, 503 when the
   * counter cannot be reached.
   */
  async reserveAttempt(userId: string): Promise<void> {
    let count: number;
    try {
      if (this.redis.status !== 'ready') {
        throw new Error(`redis status ${this.redis.status}`);
      }
      const raw = await withDeadline(
        this.redis.eval(
          RESERVE_SCRIPT,
          1,
          this.key(userId),
          String(CredentialThrottleService.WINDOW_SEC),
        ),
        REDIS_DEADLINE_MS,
        'credential throttle reserve',
      );
      count = Array.isArray(raw) ? Number(raw[0]) : NaN;
      if (!Number.isFinite(count)) throw new Error('unexpected reserve reply');
    } catch (e) {
      this.winston.warn('CredentialThrottleService: Redis unavailable, failing CLOSED', {
        context: 'CredentialThrottleService',
        userId,
        err: e instanceof Error ? { message: e.message } : String(e),
      });
      throw new ServiceUnavailableException({
        error: 'Service Unavailable',
        code: 'CREDENTIAL_CHECK_UNAVAILABLE',
        message:
          'Schimbarea PIN-ului nu este disponibilă momentan. Încearcă din nou peste câteva minute.',
      });
    }

    if (count > CredentialThrottleService.MAX_ATTEMPTS) {
      if (count === CredentialThrottleService.MAX_ATTEMPTS + 1) {
        this.winston.warn('Credential change locked after repeated attempts', {
          context: 'CredentialThrottleService',
          userId,
          windowSec: CredentialThrottleService.WINDOW_SEC,
        });
      }
      throw new HttpException(
        {
          error: 'Too Many Requests',
          code: 'TOO_MANY_ATTEMPTS',
          message: 'Prea multe încercări greșite. Încearcă din nou peste câteva minute.',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  /**
   * Clears the count after a correct current credential. Best effort: if the DEL
   * is lost the reserved attempts simply expire with the window.
   */
  async recordSuccess(userId: string): Promise<void> {
    try {
      await withDeadline(
        this.redis.del(this.key(userId)),
        REDIS_DEADLINE_MS,
        'credential throttle clear',
      );
    } catch (e) {
      this.winston.warn('CredentialThrottleService.recordSuccess: could not clear the count', {
        context: 'CredentialThrottleService',
        userId,
        err: e instanceof Error ? { message: e.message } : String(e),
      });
    }
  }
}
