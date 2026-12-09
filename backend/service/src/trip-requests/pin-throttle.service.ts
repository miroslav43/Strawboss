import { HttpException, HttpStatus, Inject, Injectable } from '@nestjs/common';
import { Redis } from 'ioredis';
import type { Logger } from 'winston';
import { WINSTON_MODULE_PROVIDER } from 'nest-winston';
import { REDIS_CONNECTION } from '../config/redis.config';
import { currentClientIp } from '../common/http/client-ip-context';

/**
 * Redis-backed brute-force protection for the public beneficiary PIN portal.
 *
 * Three layers:
 *  - per-beneficiary lockout: after `maxFailures` wrong PINs within `failWindowSec`,
 *    the beneficiary is locked for `lockoutSec` (every verify/submit returns 429).
 *    This is the backstop against a DISTRIBUTED guesser; it also lets an attacker
 *    lock the real user out, which is why it stays short and flat.
 *  - per-(IP, beneficiary) lockout, ESCALATING (F51): one source gets only
 *    `ipBenFailures` wrong guesses per window, then is locked 15 min -> 1 h -> 24 h
 *    on repeat offences (strike memory 48 h). A single machine therefore gets
 *    ~15 guesses a day at a 4-digit PIN instead of ~770, and — unlike the layer
 *    above — it locks out the ATTACKER, not the legitimate user.
 *  - per-IP request cap: at most `ipLimit` portal requests per IP per `ipWindowSec`.
 *
 * All operations fail OPEN: if Redis is unavailable the portal keeps working
 * (availability over strict limiting for this low-value endpoint).
 */
@Injectable()
export class PinThrottleService {
  private readonly failWindowSec = 900; // count failures over 15 min
  private readonly maxFailures = 8; // lock after 8 wrong PINs
  private readonly lockoutSec = 900; // 15 min lockout
  private readonly ipWindowSec = 300; // per-IP rolling window
  private readonly ipLimit = 60; // max portal requests / IP / window

  private readonly ipBenFailures = 5; // wrong guesses per source per window
  private readonly ipBenLockoutsSec: readonly number[] = [900, 3_600, 86_400];
  private readonly strikeMemorySec = 172_800; // repeat offences are remembered 48 h

  constructor(
    @Inject(REDIS_CONNECTION) private readonly redis: Redis,
    @Inject(WINSTON_MODULE_PROVIDER) private readonly winston: Logger,
  ) {}

  private lockKey(o: string, b: string): string {
    return `pin:lock:${o}:${b}`;
  }
  private failKey(o: string, b: string): string {
    return `pin:fail:${o}:${b}`;
  }
  private ipKey(ip: string): string {
    return `pin:ip:${ip}`;
  }
  private ipLockKey(ip: string, o: string, b: string): string {
    return `pin:iplock:${ip}:${o}:${b}`;
  }
  private ipFailKey(ip: string, o: string, b: string): string {
    return `pin:ipfail:${ip}:${o}:${b}`;
  }
  private ipStrikeKey(ip: string, o: string, b: string): string {
    return `pin:ipstrike:${ip}:${o}:${b}`;
  }

  /** Throws 429 if the beneficiary / this source is locked out or the IP is over its request cap. */
  async assertAllowed(orgSlug: string, beneficiarySlug: string, ip: string): Promise<void> {
    try {
      if (await this.redis.exists(this.lockKey(orgSlug, beneficiarySlug))) {
        throw this.tooMany();
      }
      if (await this.redis.exists(this.ipLockKey(ip, orgSlug, beneficiarySlug))) {
        throw this.tooMany();
      }
      const n = await this.redis.incr(this.ipKey(ip));
      if (n === 1) await this.redis.expire(this.ipKey(ip), this.ipWindowSec);
      if (n > this.ipLimit) throw this.tooMany();
    } catch (e) {
      if (e instanceof HttpException) throw e;
      this.failOpen('assertAllowed', e);
    }
  }

  /**
   * Records a wrong-PIN attempt; locks the beneficiary at the failure threshold
   * and, when the caller's IP is known, locks THAT source on its own (escalating)
   * threshold. `ip` defaults to the IP of the request being handled
   * (ClientIpContextInterceptor), so call sites deep in the service layer need not
   * carry it.
   */
  async recordFailure(
    orgSlug: string,
    beneficiarySlug: string,
    ip: string | undefined = currentClientIp(),
  ): Promise<void> {
    try {
      const key = this.failKey(orgSlug, beneficiarySlug);
      const n = await this.redis.incr(key);
      if (n === 1) await this.redis.expire(key, this.failWindowSec);
      if (n >= this.maxFailures) {
        await this.redis.set(this.lockKey(orgSlug, beneficiarySlug), '1', 'EX', this.lockoutSec);
        await this.redis.del(key);
        this.winston.warn(`Beneficiary PIN locked after ${n} failed attempts`, {
          context: 'PinThrottleService',
          orgSlug,
          beneficiarySlug,
          lockoutSec: this.lockoutSec,
        });
      }
      if (ip && ip !== 'unknown') await this.recordSourceFailure(orgSlug, beneficiarySlug, ip);
    } catch (e) {
      this.failOpen('recordFailure', e);
    }
  }

  /** Per-(IP, beneficiary) counter with escalating lockout. */
  private async recordSourceFailure(o: string, b: string, ip: string): Promise<void> {
    const failKey = this.ipFailKey(ip, o, b);
    const n = await this.redis.incr(failKey);
    if (n === 1) await this.redis.expire(failKey, this.failWindowSec);
    if (n < this.ipBenFailures) return;

    const strikeKey = this.ipStrikeKey(ip, o, b);
    const strikes = await this.redis.incr(strikeKey);
    await this.redis.expire(strikeKey, this.strikeMemorySec);
    const lockoutSec =
      this.ipBenLockoutsSec[Math.min(strikes, this.ipBenLockoutsSec.length) - 1] ?? this.lockoutSec;
    await this.redis.set(this.ipLockKey(ip, o, b), '1', 'EX', lockoutSec);
    await this.redis.del(failKey);
    // The IP itself is deliberately not logged: it is personal data and the slugs
    // + strike count are enough to spot an attack.
    this.winston.warn(`Beneficiary PIN source locked (strike ${strikes})`, {
      context: 'PinThrottleService',
      orgSlug: o,
      beneficiarySlug: b,
      strikes,
      lockoutSec,
    });
  }

  /**
   * Clears the failure counters after a correct PIN. Strike memory is NOT cleared:
   * a source that guesses right after four wrong tries is still an offender.
   */
  async recordSuccess(
    orgSlug: string,
    beneficiarySlug: string,
    ip: string | undefined = currentClientIp(),
  ): Promise<void> {
    try {
      await this.redis.del(this.failKey(orgSlug, beneficiarySlug));
      if (ip && ip !== 'unknown') {
        await this.redis.del(this.ipFailKey(ip, orgSlug, beneficiarySlug));
      }
    } catch (e) {
      this.failOpen('recordSuccess', e);
    }
  }

  private tooMany(): HttpException {
    return new HttpException(
      'Prea multe încercări. Încearcă din nou mai târziu.',
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }

  private failOpen(op: string, e: unknown): void {
    this.winston.warn(`PinThrottleService.${op}: Redis unavailable, failing open`, {
      context: 'PinThrottleService',
      err: e instanceof Error ? { message: e.message } : e,
    });
  }
}
