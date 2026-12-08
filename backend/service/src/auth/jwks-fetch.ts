/**
 * Deadlines for the JWKS path of AuthGuard — the one place a user request waits
 * on the network before it can be authenticated.
 *
 * Incident 2026-12-08: one backend replica stopped authenticating every ES256
 * user token for hours while the other replica, the HS256 path and the database
 * were all fine. jose's RemoteJWKSet funnels every concurrent verification
 * through ONE shared download (`#pendingFetch`), and the only thing bounding it
 * is the `AbortSignal.timeout()` it hands to fetch. That download never settled
 * — no socket left open, no rejection — so each request on that replica awaited
 * it forever. Requests never finished, so they never reached the http log
 * (LoggingInterceptor writes on completion); nginx answered 504 after 60s; the
 * swarm VIP round-robins, so the admin dashboard's parallel burst almost always
 * hit the stuck replica and "nothing opened". A restart cleared it.
 *
 * jose has no deadline of its own beyond that signal: a fetch that does not
 * honour it wedges the key set permanently (reproduced against jose 6.2.2).
 * The deadlines below are plain timers owned by this module, racing the work
 * itself, so they settle whatever the underlying fetch does with its signal.
 */

/** One JWKS download, headers and body together. Matches jose's default. */
export const JWKS_FETCH_TIMEOUT_MS = 5_000;

/**
 * A whole JWKS-backed `jwtVerify`. Longer than the fetch deadline so that, in
 * the ordinary failure, the fetch deadline fires first and jose clears its own
 * shared download; this one is the backstop for anything else that hangs.
 * Well under nginx's 60s proxy timeout, so the caller gets a real answer.
 */
export const JWKS_VERIFY_DEADLINE_MS = 8_000;

/** Statuses whose Response may not carry a body (the constructor throws). */
const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([101, 103, 204, 205, 304]);

/**
 * A fetch for jose's `createRemoteJWKSet` (`[jose.customFetch]`) that always
 * settles within `timeoutMs`.
 *
 * The body is read inside the deadline and handed back already buffered,
 * because jose calls `response.json()` after the fetch resolves — a body that
 * stalls there would otherwise be outside every timer.
 *
 * Rejects with an error named `TimeoutError`, which jose maps to its own
 * `JWKSTimeout`. jose's signal is still honoured: if it fires first, the
 * download is aborted with its reason.
 */
export function boundedJwksFetch(
  timeoutMs: number,
  fetchImpl: typeof fetch = fetch,
): (url: string, init?: RequestInit) => Promise<Response> {
  return async (url, init = {}) => {
    const controller = new AbortController();
    const upstream = init.signal ?? undefined;
    const onUpstreamAbort = () => controller.abort(upstream?.reason);
    if (upstream?.aborted) onUpstreamAbort();
    else upstream?.addEventListener('abort', onUpstreamAbort, { once: true });

    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const err = new DOMException(`JWKS download exceeded ${timeoutMs}ms`, 'TimeoutError');
        controller.abort(err);
        reject(err);
      }, timeoutMs);
    });

    const exchange = (async () => {
      const res = await fetchImpl(url, { ...init, signal: controller.signal });
      const body = NULL_BODY_STATUSES.has(res.status) ? null : await res.arrayBuffer();
      return new Response(body, {
        status: res.status,
        statusText: res.statusText,
        headers: res.headers,
      });
    })();

    try {
      // Promise.race subscribes to both, so an `exchange` that rejects after
      // the deadline already won is handled, not an unhandled rejection.
      return await Promise.race([exchange, deadline]);
    } finally {
      clearTimeout(timer);
      upstream?.removeEventListener('abort', onUpstreamAbort);
    }
  };
}

export class DeadlineExceededError extends Error {
  constructor(label: string, ms: number) {
    super(`${label} exceeded ${ms}ms`);
    this.name = 'DeadlineExceededError';
  }
}

/**
 * Resolve with `work`, or reject with DeadlineExceededError after `ms`.
 * `work` is not cancelled — the caller must drop whatever owns it.
 */
export function withDeadline<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new DeadlineExceededError(label, ms)), ms);
  });
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}
