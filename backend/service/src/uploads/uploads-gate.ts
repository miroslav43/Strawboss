import type { FastifyInstance } from 'fastify';
import { canonicalizePath, looseDecodePath, splitUrl } from '../common/http/url-path';
import { UPLOADS_URL_PREFIX, verifyUploadSignature } from './uploads-signing';

/** Body of the 401 every denied uploads request gets (unchanged wire contract). */
const DENIED_BODY = { statusCode: 401, message: 'Invalid or expired upload URL' } as const;

/**
 * Whether a raw request path is — by ANY reading of its encoding — a request for
 * something under `/api/v1/uploads/`.
 *
 * `canonical` is the path decoded and normalised exactly once; when it cannot be
 * (invalid or double encoding, dot segments, backslash, NUL) the loosely decoded
 * form is used instead, so that a malformed path which the static handler might
 * still resolve is DENIED rather than waved through for "not matching".
 */
export function isUploadsRequestPath(rawPath: string): boolean {
  const canonical = canonicalizePath(rawPath);
  const probe = (canonical.ok ? canonical.path : looseDecodePath(rawPath)).toLowerCase();
  // `+ '/'` so the bare `/api/v1/uploads` (which the static plugin also serves) is covered.
  return `${probe}/`.startsWith(UPLOADS_URL_PREFIX);
}

/**
 * Pure decision for one GET/HEAD: may this uploads request be served?
 * Exported for tests; `registerUploadsGate` is the only production caller.
 */
export function checkUploadsRequest(
  rawUrl: string,
  verifyKeys: readonly string[],
  nowMs: number,
): 'not-uploads' | 'allow' | 'deny' {
  const { rawPath, query } = splitUrl(rawUrl);
  if (!isUploadsRequestPath(rawPath)) return 'not-uploads';
  const canonical = canonicalizePath(rawPath);
  // Ambiguous encoding: never guess what the static handler will do with it.
  if (!canonical.ok) return 'deny';
  const params = new URLSearchParams(query);
  const ok = verifyUploadSignature(
    canonical.path,
    params.get('exp'),
    params.get('sig'),
    verifyKeys,
    nowMs,
  );
  return ok ? 'allow' : 'deny';
}

/**
 * HMAC gate for the static uploads route (F18).
 *
 * `@fastify/static` is mounted outside Nest, so AuthGuard never sees it; this hook
 * is its only protection. The previous version tested the RAW url with
 * `startsWith('/api/v1/uploads/')`, but the router decodes before matching, so
 * `/api/v1/%75ploads/avatars/x.png` skipped the gate and was served (reproduced
 * against a local Fastify + static, 401 vs 200). The decision is now taken on the
 * decoded, normalised path — the same string the signature was made over.
 *
 * Only GET/HEAD are gated: the upload POSTs (/uploads/receipt, /uploads/signature)
 * are Nest routes behind AuthGuard.
 */
export function registerUploadsGate(fastify: FastifyInstance, verifyKeys: readonly string[]): void {
  fastify.addHook('onRequest', async (req, reply) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return;
    const verdict = checkUploadsRequest(req.url ?? '', verifyKeys, Date.now());
    if (verdict === 'deny') {
      return reply.code(401).send(DENIED_BODY);
    }
    return;
  });
}
