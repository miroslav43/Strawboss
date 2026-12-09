import { AsyncLocalStorage } from 'node:async_hooks';
import {
  Injectable,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import { Observable } from 'rxjs';

/** The few request fields the client-IP derivation reads (Fastify satisfies it). */
export interface IpRequestLike {
  ip?: string;
  headers?: Record<string, unknown>;
}

// Kept next to its only consumers (the public-portal PIN/token throttles) on
// purpose: `common/` is shared with the central trust-proxy / rate-limit work, and
// a second helper there would be a duplicate to reconcile. If that work lands a
// single canonical client-IP derivation, delete this file and import that one.

/**
 * The caller's IP, as seen behind nginx.
 *
 * The socket IP is the proxy. `X-Real-IP` is always set by nginx to
 * `$remote_addr` and is never client-controlled; `X-Forwarded-For` is
 * `$proxy_add_x_forwarded_for`, which APPENDS to whatever the client already
 * sent, so its FIRST hop is attacker-controlled and would let a caller reset any
 * per-IP counter by rotating a fake value. Prefer `X-Real-IP`; fall back to the
 * LAST XFF hop (nginx's own append) only when it is absent.
 *
 * Single implementation: the PIN guard and the token guard each carried their own
 * copy of this block, which is how copies drift.
 */
export function clientIpFromRequest(req: IpRequestLike): string {
  const realIp = req.headers?.['x-real-ip'];
  const xff = req.headers?.['x-forwarded-for'];
  const xffLastHop = typeof xff === 'string' ? xff.split(',').pop()?.trim() : undefined;
  return (
    (typeof realIp === 'string' ? realIp.trim() : undefined) || xffLastHop || req.ip || 'unknown'
  );
}

const storage = new AsyncLocalStorage<{ ip: string }>();

/**
 * The IP of the request currently being handled, or undefined outside a request
 * wrapped by {@link ClientIpContextInterceptor}.
 *
 * Exists so deep, request-agnostic code (the PIN throttle's failure accounting,
 * reached through `TripRequestsService` and `BeneficiaryPinVerifier`) can key a
 * per-IP counter WITHOUT every public route threading an `ip` argument through
 * three layers of signatures.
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
    const req = context.switchToHttp().getRequest<IpRequestLike>();
    const ip = clientIpFromRequest(req);
    return new Observable<unknown>((subscriber) => {
      const subscription = storage.run({ ip }, () => next.handle().subscribe(subscriber));
      return () => subscription.unsubscribe();
    });
  }
}
