import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Logger } from 'winston';
import { clientIpOf } from './client-ip';
import { resolveRequestId } from './request-id';
import { pathWithoutQuery } from './url-path';

/**
 * The request as the hooks below see it: Fastify's request plus the bookkeeping
 * these hooks stash on it, plus the `user` AuthGuard assigns later in the
 * lifecycle (it lives on the same object, which is why onResponse can read it).
 */
export type TrackedRequest = FastifyRequest & {
  requestId?: string;
  startedAtMs?: number;
  httpLogged?: boolean;
  trackKey?: number;
  /** Peer was 127.0.0.1/::1 when the request arrived (the socket may be gone by onResponse). */
  loopback?: boolean;
  user?: { id?: string; role?: string };
};

/** A request in flight for longer than this is reported by the watchdog. */
const SLOW_IN_FLIGHT_MS = 30_000;
/** How often the watchdog scans. */
const WATCHDOG_INTERVAL_MS = 15_000;
/** Hard cap on tracked entries — the Map must never become a leak of its own. */
const MAX_TRACKED = 10_000;
/** An entry this old whose response/abort hook never fired is dropped silently. */
const TRACK_PURGE_MS = 10 * 60_000;

interface InFlightEntry {
  startedAtMs: number;
  method: string;
  path: string;
  requestId: string;
  /** Large uploads/downloads legitimately take a long time — never reported. */
  exempt: boolean;
}

function isLoopbackSocket(req: FastifyRequest): boolean {
  const addr = req.raw.socket?.remoteAddress;
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

/**
 * True for the Swarm healthcheck and the loopback auth self-probe. They fire
 * every ~10 s per replica (≈17k lines/day each before this), carry no
 * information when they succeed and drown the log; failures (>= 500, and the
 * explicit 503 of /health/live) are still written.
 */
function isQuietProbe(req: TrackedRequest, path: string, statusCode: number): boolean {
  if (statusCode >= 500) return false;
  return path.startsWith('/api/v1/health') && req.loopback === true;
}

/**
 * One http log line for EVERY request, written from Fastify's own lifecycle hooks.
 *
 * Why not an interceptor: Nest interceptors run after the guards and only around
 * a handler that finishes. The 2026-12-07/08 incident produced ~1,240 nginx 504s
 * and ZERO backend log lines, because the stuck requests never reached the
 * handler's completion, and every guard rejection (401/403/404/503) never reached
 * an interceptor at all. These hooks see:
 *  - `onResponse`      every response, including guard/filter rejections, 404s,
 *                      rate-limit 429s and the static /uploads route;
 *  - `onRequestAbort`  the client hanging up first (nginx's 499) — written with
 *                      status 499 and `aborted: true`.
 * Plus a watchdog that warns about requests that have been in flight too long, so
 * the NEXT wedge leaves a trace in the backend's own log while it is happening.
 *
 * The line carries the path WITHOUT its query string: the query of an /uploads
 * request holds the HMAC `sig`, and of a public link can hold a token.
 */
export function registerHttpLogging(fastify: FastifyInstance, winston: Logger): void {
  const inFlight = new Map<number, InFlightEntry>();
  let seq = 0;

  const untrack = (r: TrackedRequest): void => {
    if (r.trackKey !== undefined) inFlight.delete(r.trackKey);
  };

  fastify.addHook('onRequest', (req, reply, done) => {
    const r = req as TrackedRequest;
    const requestId = resolveRequestId(req.headers['x-request-id']);
    r.requestId = requestId;
    r.startedAtMs = Date.now();
    r.loopback = isLoopbackSocket(req);
    reply.header('X-Request-Id', requestId);

    const path = pathWithoutQuery(req.url);
    const contentType = req.headers['content-type'];
    const exempt =
      (typeof contentType === 'string' && contentType.startsWith('multipart/')) ||
      path.startsWith('/api/v1/uploads/');
    seq += 1;
    r.trackKey = seq;
    if (inFlight.size >= MAX_TRACKED) {
      const oldest = inFlight.keys().next();
      if (!oldest.done) inFlight.delete(oldest.value);
    }
    inFlight.set(seq, { startedAtMs: r.startedAtMs, method: req.method, path, requestId, exempt });
    done();
  });

  const write = (req: FastifyRequest, statusCode: number, aborted: boolean): void => {
    const r = req as TrackedRequest;
    if (r.httpLogged) return;
    r.httpLogged = true;
    untrack(r);

    const path = pathWithoutQuery(req.url);
    if (isQuietProbe(r, path, statusCode)) return;

    const durationMs = r.startedAtMs !== undefined ? Date.now() - r.startedAtMs : 0;
    winston.log(
      'http',
      `${req.method} ${path} ${statusCode} ${durationMs}ms${aborted ? ' (aborted by client)' : ''}`,
      {
        context: 'HTTP',
        requestId: r.requestId,
        method: req.method,
        path,
        statusCode,
        durationMs,
        userId: r.user?.id ?? null,
        ip: clientIpOf(req),
        ...(aborted ? { aborted: true } : {}),
        ...(statusCode >= 400 ? { error: true } : {}),
      },
    );
  };

  fastify.addHook('onResponse', (req: FastifyRequest, reply: FastifyReply, done) => {
    write(req, reply.statusCode, false);
    done();
  });

  fastify.addHook('onRequestAbort', (req: FastifyRequest, done) => {
    write(req, 499, true);
    done();
  });

  const timer = setInterval(() => {
    const now = Date.now();
    let slowCount = 0;
    let oldest: InFlightEntry | null = null;
    for (const [key, entry] of inFlight) {
      const age = now - entry.startedAtMs;
      if (age > TRACK_PURGE_MS) {
        inFlight.delete(key);
        continue;
      }
      if (entry.exempt || age < SLOW_IN_FLIGHT_MS) continue;
      slowCount += 1;
      if (oldest === null || entry.startedAtMs < oldest.startedAtMs) oldest = entry;
    }
    if (slowCount > 0 && oldest !== null) {
      winston.warn(`${slowCount} request(s) in flight for more than ${SLOW_IN_FLIGHT_MS / 1000}s`, {
        context: 'HttpWatchdog',
        slowCount,
        inFlightTotal: inFlight.size,
        oldestAgeMs: now - oldest.startedAtMs,
        oldestRoute: `${oldest.method} ${oldest.path}`,
        oldestRequestId: oldest.requestId,
      });
    }
  }, WATCHDOG_INTERVAL_MS);
  timer.unref();
  fastify.addHook('onClose', (_instance, done) => {
    clearInterval(timer);
    done();
  });
}
