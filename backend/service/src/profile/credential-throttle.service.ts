import { HttpException, HttpStatus, Inject, Injectable } from '@nestjs/common';
import { Redis } from 'ioredis';
import type { Logger } from 'winston';
import { WINSTON_MODULE_PROVIDER } from 'nest-winston';
import { REDIS_CONNECTION } from '../config/redis.config';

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
 * So the count is kept here, per USER: after `MAX_FAILURES` wrong current
 * credentials inside `WINDOW_SEC` (counted from the first one) further attempts
 * are refused with 429 until the window ends, without touching Auth at all. A
 * correct credential clears the count.
 *
 * Fails OPEN when Redis is unavailable, like the beneficiary-portal throttle: a
 * Redis blip must not stop people changing their own credential.
 */
@Injectable()
export class CredentialThrottleService {
  static readonly MAX_FAILURES = 5;
  static readonly WINDOW_SEC = 900;

  constructor(
    @Inject(REDIS_CONNECTION) private readonly redis: Redis,
    @Inject(WINSTON_MODULE_PROVIDER) private readonly winston: Logger,
  ) {}

  private key(userId: string): string {
    return `cred:fail:${userId}`;
  }

  /** Throws 429 (`TOO_MANY_ATTEMPTS`) when `userId` has used up its failures. */
  async assertAllowed(userId: string): Promise<void> {
    let failures = 0;
    try {
      failures = Number(await this.redis.get(this.key(userId))) || 0;
    } catch (e) {
      this.failOpen('assertAllowed', e);
      return;
    }
    if (failures >= CredentialThrottleService.MAX_FAILURES) {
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

  /** Records one wrong current credential. */
  async recordFailure(userId: string): Promise<void> {
    try {
      const key = this.key(userId);
      const n = await this.redis.incr(key);
      // Arm the window on the first failure — and re-arm it if a crash between
      // INCR and EXPIRE ever left the counter without one, which would otherwise
      // be a lock that never lifts.
      if (n === 1 || (await this.redis.ttl(key)) < 0) {
        await this.redis.expire(key, CredentialThrottleService.WINDOW_SEC);
      }
      if (n === CredentialThrottleService.MAX_FAILURES) {
        this.winston.warn('Credential change locked after repeated wrong current credential', {
          context: 'CredentialThrottleService',
          userId,
          windowSec: CredentialThrottleService.WINDOW_SEC,
        });
      }
    } catch (e) {
      this.failOpen('recordFailure', e);
    }
  }

  /** Clears the count after a correct current credential. */
  async recordSuccess(userId: string): Promise<void> {
    try {
      await this.redis.del(this.key(userId));
    } catch (e) {
      this.failOpen('recordSuccess', e);
    }
  }

  private failOpen(op: string, e: unknown): void {
    this.winston.warn(`CredentialThrottleService.${op}: Redis unavailable, failing open`, {
      context: 'CredentialThrottleService',
      err: e instanceof Error ? { message: e.message } : e,
    });
  }
}
