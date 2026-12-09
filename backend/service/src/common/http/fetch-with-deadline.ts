import { withDeadline } from '../../auth/jwks-fetch';

/**
 * Deadline for calls to an EXTERNAL HTTP service (Expo push, Resend, Tailscale,
 * the supabase-js admin client). Node's own fetch has no timeout of its own beyond
 * undici's ~300 s header/body defaults, so a provider that stops answering holds the
 * caller — a BullMQ slot, a request, a geofence pass — for minutes (F06).
 */
export const DEFAULT_EXTERNAL_FETCH_TIMEOUT_MS = 10_000;

/** Slack on top of the signal so the timer we own only fires if the fetch ignores its signal. */
const BACKSTOP_SLACK_MS = 1_000;

/**
 * `fetch` that always settles within `timeoutMs` (headers AND body: the signal also
 * aborts a body read that stalls after the headers arrived). A caller-supplied
 * `signal` is honoured too — whichever fires first wins.
 *
 * The signal ends a stalled request; the `withDeadline` timer behind it is the
 * backstop for a fetch that ignores its signal (the failure mode behind the
 * 2026-12-08 JWKS incident, see auth/jwks-fetch.ts).
 */
export function fetchWithDeadline(
  input: string | URL | Request,
  init: RequestInit = {},
  timeoutMs: number = DEFAULT_EXTERNAL_FETCH_TIMEOUT_MS,
): Promise<Response> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  return withDeadline(
    fetch(input, { ...init, signal }),
    timeoutMs + BACKSTOP_SLACK_MS,
    `fetch ${hostOf(input)}`,
  );
}

/** Host for the deadline error message only; never throws. */
function hostOf(input: string | URL | Request): string {
  try {
    return new URL(input instanceof Request ? input.url : input).host;
  } catch {
    return 'external service';
  }
}

/**
 * A `typeof fetch` with a fixed deadline, for libraries that take a fetch
 * implementation — e.g. `createClient(url, key, { global: { fetch: deadlineFetch() } })`
 * for supabase-js, whose admin calls would otherwise wait on the default.
 */
export function deadlineFetch(timeoutMs: number = DEFAULT_EXTERNAL_FETCH_TIMEOUT_MS): typeof fetch {
  return (input, init) => fetchWithDeadline(input, init, timeoutMs);
}
