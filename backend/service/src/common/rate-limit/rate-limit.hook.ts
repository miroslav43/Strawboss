import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Logger } from 'winston';
import { clientIpOf, rateLimitKeyForIp } from '../http/client-ip';
import { canonicalizePath, looseDecodePath, pathWithoutQuery } from '../http/url-path';
import { resolveLocale } from '../filters/all-exceptions.filter';
import { tServer } from '../i18n';
import type { RateLimitResult, RedisRateLimiter } from './redis-rate-limiter';
import { AUTH_RESOLVE_PATH, AUTH_RESOLVE_USER, matchRules } from './rate-limit-rules';

type RequestWithId = FastifyRequest & { requestId?: string };

/** Path used for rule matching: canonical when it can be, best-effort decoded when not. */
function matchPath(req: FastifyRequest): string {
  const raw = pathWithoutQuery(req.url);
  const canonical = canonicalizePath(raw);
  const path = canonical.ok ? canonical.path : looseDecodePath(raw);
  return path.length > 1 ? path.replace(/\/+$/, '') : path;
}

async function reject(
  req: FastifyRequest,
  reply: FastifyReply,
  result: RateLimitResult,
): Promise<FastifyReply> {
  const message = tServer(
    resolveLocale({
      headers: req.headers as Record<string, unknown>,
    }),
    'errors.tooManyRequests',
  );
  return reply
    .header('Retry-After', String(result.retryAfterSec))
    .code(429)
    .send({
      statusCode: 429,
      error: 'Too Many Requests',
      message,
      code: 'RATE_LIMITED',
      retryAfterSec: result.retryAfterSec,
      timestamp: new Date().toISOString(),
      ...((req as RequestWithId).requestId ? { requestId: (req as RequestWithId).requestId } : {}),
    });
}

/**
 * Registers the throttle for the routes in `rate-limit-rules.ts`.
 *
 * Two hooks, because two kinds of key:
 *  - `onRequest`     per-address budgets — runs before the body is read, so a flood
 *                    never costs a JSON/multipart parse;
 *  - `preValidation` the per-username budget of POST /auth/resolve — the username
 *                    is in the body, which Fastify has parsed by this stage.
 *
 * Runs ahead of Nest's guards (it is a Fastify hook), so a throttled request never
 * touches AuthGuard, the database or a controller. Fail-open: see
 * `RedisRateLimiter`. Counters carry no personal data — the username is hashed.
 */
export function registerRateLimitHooks(
  fastify: FastifyInstance,
  limiter: RedisRateLimiter,
  winston: Logger,
): void {
  fastify.addHook('onRequest', async (req, reply) => {
    const method = req.method;
    // A CORS preflight never reaches a handler and carries no credentials — counting
    // it would charge the browser's own bookkeeping to the caller's budget. Every
    // other method is matched: `matchRules` treats HEAD as GET (Fastify serves HEAD
    // from the GET handler, so it must not slip past the GET budgets), rules that
    // name GET/POST skip other methods, and the `*` rules (all of /public/*) cover
    // every method — e.g. the PIN-carrying beneficiary-record PATCHes.
    if (method === 'OPTIONS') return;
    const path = matchPath(req);
    const matches = matchRules(method, path);
    if (matches.length === 0) return;

    const ipKey = rateLimitKeyForIp(clientIpOf(req));
    for (const { rule, match } of matches) {
      const result = await limiter.hit(
        `${rule.name}:${rule.key(ipKey, match)}`,
        rule.limit,
        rule.windowSec,
      );
      if (result.allowed) continue;
      if (result.newlyBlocked) {
        winston.warn(`Rate limit exceeded: ${rule.name}`, {
          context: 'RateLimit',
          rule: rule.name,
          path,
          ip: clientIpOf(req),
          limit: rule.limit,
          windowSec: rule.windowSec,
          requestId: (req as RequestWithId).requestId,
        });
      }
      return reject(req, reply, result);
    }
    return;
  });

  fastify.addHook('preValidation', async (req, reply) => {
    if (req.method !== 'POST' || matchPath(req) !== AUTH_RESOLVE_PATH) return;
    const body = req.body as { login?: unknown } | null | undefined;
    const login = typeof body?.login === 'string' ? body.login.trim().toLowerCase() : '';
    // Missing/odd bodies fall through to the controller's own 400.
    if (!login || login.length > 256) return;

    const digest = createHash('sha256').update(login).digest('hex').slice(0, 32);
    const result = await limiter.hitWithLockout(`${AUTH_RESOLVE_USER.name}:${digest}`, {
      limit: AUTH_RESOLVE_USER.limit,
      windowSec: AUTH_RESOLVE_USER.windowSec,
      lockoutStepsSec: AUTH_RESOLVE_USER.lockoutStepsSec,
      strikeTtlSec: AUTH_RESOLVE_USER.strikeTtlSec,
    });
    if (result.allowed) return;
    if (result.newlyBlocked) {
      winston.warn('Rate limit exceeded: login resolve locked for a username', {
        context: 'RateLimit',
        rule: AUTH_RESOLVE_USER.name,
        // The username is deliberately NOT logged — only a short hash, to correlate repeats.
        usernameHash: digest.slice(0, 8),
        ip: clientIpOf(req),
        lockSec: result.retryAfterSec,
        requestId: (req as RequestWithId).requestId,
      });
    }
    return reject(req, reply, result);
  });
}
