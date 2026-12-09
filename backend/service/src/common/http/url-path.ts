/**
 * URL path helpers shared by every Fastify hook that decides something from the
 * request path BEFORE routing (uploads signature gate, rate limiter, http log).
 *
 * Why this exists: Fastify's router (find-my-way) matches on the percent-DECODED
 * path, while a hook that reads `req.url` sees the RAW one. A gate written as
 * `rawUrl.startsWith('/api/v1/uploads/')` is therefore bypassed by
 * `/api/v1/%75ploads/...` (F18) — the gate does not match, the static route
 * still does. Every path-based decision must run on the canonical form below.
 */

/** Splits a raw request URL into its path and query parts (the hash never reaches a server). */
export function splitUrl(rawUrl: string | undefined): { rawPath: string; query: string } {
  const url = rawUrl ?? '';
  const hash = url.indexOf('#');
  const noHash = hash === -1 ? url : url.slice(0, hash);
  const q = noHash.indexOf('?');
  return q === -1
    ? { rawPath: noHash, query: '' }
    : { rawPath: noHash.slice(0, q), query: noHash.slice(q + 1) };
}

/** The request path with the query string removed — what the http log and rule tables use. */
export function pathWithoutQuery(rawUrl: string | undefined): string {
  return splitUrl(rawUrl).rawPath;
}

export interface CanonicalPath {
  /** Decoded, slash-collapsed path (always starts with `/`). Meaningful only when `ok`. */
  path: string;
  /** False when the raw path cannot be given one unambiguous meaning. */
  ok: boolean;
}

/**
 * Decodes ONE level of percent-encoding, collapses repeated slashes and drops a
 * trailing slash. Marks the path `ok: false` (never "fixes" it) when it is:
 *  - not valid percent-encoding;
 *  - still carrying `%XX` after the first decode (double encoding — a downstream
 *    static-file handler decodes once more, so the two layers would disagree);
 *  - containing a NUL byte, a backslash, or a `.`/`..` segment.
 */
export function canonicalizePath(rawPath: string): CanonicalPath {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return { path: rawPath, ok: false };
  }
  if (/%[0-9a-fA-F]{2}/.test(decoded)) return { path: decoded, ok: false };
  if (decoded.includes('\0') || decoded.includes('\\')) return { path: decoded, ok: false };
  const collapsed = decoded.replace(/\/{2,}/g, '/');
  if (!collapsed.startsWith('/')) return { path: collapsed, ok: false };
  for (const segment of collapsed.split('/')) {
    if (segment === '.' || segment === '..') return { path: collapsed, ok: false };
  }
  const trimmed = collapsed.length > 1 ? collapsed.replace(/\/+$/, '') : collapsed;
  return { path: trimmed === '' ? '/' : trimmed, ok: true };
}

/**
 * Tolerant decode used ONLY to decide "could this be an uploads request?" for a
 * path that failed {@link canonicalizePath}: decodes every valid `%XX` it can
 * (twice, to see through double encoding), never throws.
 */
export function looseDecodePath(rawPath: string): string {
  const once = (s: string): string =>
    s.replace(/%([0-9a-fA-F]{2})/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  return once(once(rawPath))
    .replace(/\\/g, '/')
    .replace(/\/{2,}/g, '/');
}
