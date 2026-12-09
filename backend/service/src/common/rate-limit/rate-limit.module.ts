import { Global, Module } from '@nestjs/common';
import { RedisRateLimiter } from './redis-rate-limiter';

/**
 * Makes `RedisRateLimiter` injectable app-wide (it needs the global
 * REDIS_CONNECTION from RedisModule and the global Winston provider).
 *
 * `main.ts` resolves the same singleton with `app.get(RedisRateLimiter)` to wire
 * the Fastify hooks, so the route table and any service-level use share one
 * circuit-breaker state.
 */
@Global()
@Module({
  providers: [RedisRateLimiter],
  exports: [RedisRateLimiter],
})
export class RateLimitModule {}
