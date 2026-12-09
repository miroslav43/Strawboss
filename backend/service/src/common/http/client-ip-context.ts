import { AsyncLocalStorage } from 'node:async_hooks';
import {
  Injectable,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import { Observable } from 'rxjs';
import { clientIpOf, rateLimitKeyForIp } from './client-ip';

/**
 * Per-request client-IP scope, for deep request-agnostic code that keys a per-IP
 * counter (the public-portal PIN throttle's failure accounting, reached through
 * `TripRequestsService` and `BeneficiaryPinVerifier`) WITHOUT every public route
 * threading an `ip` argument through three layers of signatures.
 *
 * The address itself comes from the ONE derivation in `client-ip.ts` — Fastify's
 * `request.ip` under `trustProxy` (main.ts) — the same value the rate-limit hook and
 * the http log use. The value stored here is already the COUNTER KEY
 * (`rateLimitKeyForIp`: IPv4 as is, IPv6 folded to its /64), so a client rotating
 * through its IPv6 prefix cannot reset a per-IP counter.
 */

const storage = new AsyncLocalStorage<{ ip: string }>();

/** The per-IP counter key for a request (see the file comment). */
export function clientIpKeyOf(req: { ip?: string; socket?: { remoteAddress?: string } }): string {
  const ip = clientIpOf(req);
  return ip === 'unknown' ? ip : rateLimitKeyForIp(ip);
}

/**
 * The counter key of the request currently being handled, or undefined outside a
 * request wrapped by {@link ClientIpContextInterceptor}.
 */
export function currentClientIp(): string | undefined {
  return storage.getStore()?.ip;
}

/**
 * Opens the per-request IP scope around the route handler (pipes + handler).
 *
 * An interceptor, not a guard, on purpose: `AsyncLocalStorage.enterWith()` inside
 * an `await`ed guard is lost when control returns to the caller, whereas
 * `run()` wrapped around the handler's own subscription is visible to every
 * async continuation the handler starts.
 */
@Injectable()
export class ClientIpContextInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req = context.switchToHttp().getRequest<{
      ip?: string;
      socket?: { remoteAddress?: string };
    }>();
    const ip = clientIpKeyOf(req);
    return new Observable<unknown>((subscriber) => {
      const subscription = storage.run({ ip }, () => next.handle().subscribe(subscriber));
      return () => subscription.unsubscribe();
    });
  }
}
