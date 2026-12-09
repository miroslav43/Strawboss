import { randomUUID } from 'node:crypto';

/**
 * Shape of a request id we are willing to echo into logs and response headers.
 * nginx's `$request_id` is 32 hex chars; a UUID is 36. Anything else (empty,
 * oversized, control characters, log-injection attempts) is replaced rather than
 * trusted.
 */
const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{8,64}$/;

/** Returns the caller-supplied `X-Request-Id` when it is well-formed, else a fresh UUID. */
export function resolveRequestId(incoming: unknown): string {
  const value = Array.isArray(incoming) ? incoming[0] : incoming;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (REQUEST_ID_RE.test(trimmed)) return trimmed;
  }
  return randomUUID();
}
