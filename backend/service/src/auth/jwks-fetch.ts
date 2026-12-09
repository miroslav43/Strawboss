import * as jose from 'jose';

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

/**
 * How long a downloaded key set counts as fresh before jose downloads it again
 * (jose's default is 10 min). Signing keys rotate on the scale of weeks and an
 * unknown `kid` forces a reload regardless (jose rate-limits that itself), so a
 * longer window only cuts how often a healthy request can find itself waiting on
 * a download — and how often a flaky endpoint gets the chance to hurt.
 */
export const JWKS_CACHE_MAX_AGE_MS = 60 * 60 * 1000;

/**
 * After a JWKS download fails (or hangs) this long is spent NOT trying again for
 * requests the last-known keys can already answer. Without it, once the cached
 * key set is older than its max age and the endpoint is down, every request
 * starts a download of its own and waits up to `JWKS_FETCH_TIMEOUT_MS` before
 * falling back to those keys — for as long as the outage lasts.
 */
export const JWKS_FAILURE_COOLDOWN_MS = 30_000;

/**
 * How long a key set that was good once may keep verifying tokens while the
 * JWKS endpoint is failing (stale-if-error). Signing keys rotate on the scale
 * of weeks; a day bounds how long a key that has since been REVOKED could still
 * be trusted during an outage, without making a short Supabase blip look like
 * an outage of ours.
 */
export const JWKS_STALE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * The per-request users/organizations lookup that follows token verification.
 * Same reasoning as above: the pool (max 4/replica) can queue for minutes behind
 * a connection storm (2026-12-02: check-in p95 26-164 s), and a request that
 * waits that long answers neither 200 nor a useful error. Well under nginx's
 * 60 s so the caller gets a real 503.
 */
export const USER_CTX_DEADLINE_MS = 5_000;

/**
 * One call to Supabase Auth (admin create/update/delete, or a password sign-in).
 * supabase-js has no timeout of its own; a hung call would otherwise hold the
 * request — and, inside a transaction, a pool connection and a row lock —
 * indefinitely.
 */
export const SUPABASE_AUTH_CALL_DEADLINE_MS = 10_000;

/**
 * The same call when it is made INSIDE a database transaction (admin-users:
 * the Auth update/delete is the last statement before commit). The transaction
 * holds one of the replica's 4 pool connections, a row lock and an advisory lock
 * for as long as the call runs, and the per-request auth lookup (deadline
 * `USER_CTX_DEADLINE_MS`) queues behind that pool — so a slow Auth must not be
 * allowed to hold it for the full `SUPABASE_AUTH_CALL_DEADLINE_MS`. A normal
 * admin call answers in well under a second.
 */
export const SUPABASE_AUTH_TX_CALL_DEADLINE_MS = 5_000;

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

/**
 * Did `jose.jwtVerify(token, remoteJwks)` fail because the SIGNING KEYS could
 * not be obtained — as opposed to the token being bad?
 *
 * The distinction decides the status code: a bad token is a 401, which makes
 * every client force a token refresh and retry; a key-fetch failure is OUR
 * problem (or Supabase's) and says nothing about the token, so it is a 503.
 *
 * Infrastructure failures, all of which surface from the single shared JWKS
 * download inside jose's `getKey()`:
 *  - our own `DeadlineExceededError` and jose's `JWKSTimeout`;
 *  - `JWKSInvalid`: the endpoint answered with something that is not a key set;
 *  - the bare `JOSEError` base class. jose throws it from exactly two places,
 *    both in `fetchJwks` (non-200 response; body that is not JSON) — checked
 *    against jose 6.2.2, `grep "new JOSEError("`;
 *  - anything that is not a jose error at all: the download itself failed
 *    (`TypeError: fetch failed`, DNS, connection reset, an abort).
 *
 * Everything else jose raises is about the token or about which key it names
 * (`JWTExpired`, `JWSSignatureVerificationFailed`, `JWKSNoMatchingKey`, ...) and
 * stays a 401.
 */
export function isJwksUnavailableError(err: unknown): boolean {
  if (err instanceof DeadlineExceededError) return true;
  if (err instanceof jose.errors.JWKSTimeout) return true;
  if (err instanceof jose.errors.JWKSInvalid) return true;
  if (err instanceof jose.errors.JOSEError) return err.code === 'ERR_JOSE_GENERIC';
  return true;
}
