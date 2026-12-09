import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Short-lived HMAC signing for `/api/v1/uploads/...` URLs.
 *
 * The static file route lives OUTSIDE NestJS routing (registered directly on
 * Fastify), so the AuthGuard never runs for it. Instead of leaving uploaded
 * signatures / receipts / avatars world-readable, every upload URL is signed at
 * response egress (UploadUrlSigningInterceptor) and the static route verifies
 * the signature on each GET (Fastify onRequest hook, see uploads-gate.ts). This
 * works with plain `<img src>` (no Authorization header needed) for both
 * admin-web and the mobile app, which just consume the pre-signed URL the API
 * returned.
 *
 * Key management (F101): URLs are signed with their OWN key, `UPLOADS_SIGNING_KEY`,
 * not the Supabase JWT secret — rotating the JWT secret must not invalidate every
 * link in flight, and a leak of one must not be a leak of the other. While the
 * dedicated key is not configured the JWT secret is used (with a boot warning),
 * so deploying this code changes nothing until the operator opts in.
 */

export const UPLOADS_URL_PREFIX = '/api/v1/uploads/';

/**
 * Validity window of a URL minted for an API RESPONSE or any other signed-in use
 * (UploadUrlSigningInterceptor, the documents download redirect): the client that
 * gets it is signed in and re-fetches the row, so 24 h is plenty. Was 7 days;
 * links already issued keep their own `exp` and stay valid until it passes.
 *
 * It is the DEFAULT of `signUploadUrl`, so a new call site that forgets to choose
 * fails SAFE (a short-lived link), never silently minting a week-long bearer URL.
 */
export const UPLOADS_RESPONSE_TTL_SEC = 24 * 60 * 60; // 24 hours
/**
 * Validity window of a link that leaves the app and is opened later by a person
 * with no session. Passed EXPLICITLY, and only, by: the aviz download link in the
 * beneficiary's e-mail/SMS (AvizNotificationService) and the OTA / Tailscale APK
 * URL handed to a fleet device (FleetService.signApkUrl). It is the old TTL and the
 * ceiling verification accepts.
 */
export const UPLOADS_EXTERNAL_LINK_TTL_SEC = 7 * 24 * 60 * 60; // 7 days
/**
 * Expiry granularity. `exp` is rounded UP to this bucket so the SAME asset gets
 * a STABLE signed URL within the window — browser / RN image caches stay warm
 * instead of re-downloading on every API fetch (which re-signs the field).
 */
const BUCKET_SEC = 60 * 60; // 1 hour
/**
 * Longest `exp` horizon verification will honour: the old 7-day TTL plus its
 * bucket and slack. Anything further out was not minted by this code, whatever
 * its signature says — it bounds what a leaked key can mint.
 */
const MAX_EXP_HORIZON_SEC = UPLOADS_EXTERNAL_LINK_TTL_SEC + 2 * BUCKET_SEC;

/** The key material in force for this process. */
export interface UploadsSigningConfig {
  /** Key every NEW signature is made with. */
  signKey: string;
  /** Keys a signature may verify against (new key first, then the legacy one). */
  verifyKeys: readonly string[];
  /** True while falling back to the JWT secret because no dedicated key is set. */
  usingFallback: boolean;
}

let configured: UploadsSigningConfig | null = null;

/**
 * Builds the signing config from env. Pure (no globals): `read` is
 * `ConfigService.get`, `warn` the logger.
 *
 *  - `UPLOADS_SIGNING_KEY` set  -> sign with it; also VERIFY against the JWT secret
 *    (links issued before the switch were signed with it and are valid until their
 *    own expiry — at most 7 days). Set `UPLOADS_ACCEPT_LEGACY_SIGNATURES=false`
 *    once that window has passed to stop accepting the old key altogether.
 *  - not set                    -> the JWT secret signs and verifies (unchanged
 *    behaviour), with a warning so the gap is visible.
 *  - `UPLOADS_SIGNING_KEY` set AND `UPLOADS_SIGNING_KEY_VERIFY_ONLY=true` -> the first
 *    step of a two-step rollout: the JWT secret still SIGNS, but the dedicated key is
 *    already ACCEPTED when verifying. Why two steps: a Swarm rolling update runs old
 *    and new replicas side by side behind one VIP, so a replica that has switched to
 *    signing with the dedicated key mints links that an older replica (verifying only
 *    the JWT secret) answers with 401. Deploy this mode first; once EVERY replica runs
 *    it, remove the flag and redeploy — now every replica, old or new, already verifies
 *    both keys, so the switch (and a rollback to this mode) causes no 401s.
 *    A rollback to a build older than this code cannot be made safe: it knows nothing
 *    of the dedicated key.
 */
export function loadUploadsSigningConfig(
  read: (key: string) => string | undefined,
  warn: (message: string) => void,
): UploadsSigningConfig {
  const jwtSecret = read('SUPABASE_JWT_SECRET');
  if (!jwtSecret) throw new Error('SUPABASE_JWT_SECRET is required');
  const dedicated = read('UPLOADS_SIGNING_KEY')?.trim();
  if (!dedicated) {
    warn(
      'UPLOADS_SIGNING_KEY is not set: upload URLs are signed with SUPABASE_JWT_SECRET (fallback). ' +
        'Set a dedicated random key (>= 32 chars) so rotating the JWT secret stops breaking upload links.',
    );
    return { signKey: jwtSecret, verifyKeys: [jwtSecret], usingFallback: true };
  }
  if (dedicated.length < 32) {
    warn('UPLOADS_SIGNING_KEY is shorter than 32 characters — use a long random value.');
  }
  const verifyOnly =
    (read('UPLOADS_SIGNING_KEY_VERIFY_ONLY') ?? 'false').trim().toLowerCase() === 'true';
  if (verifyOnly) {
    warn(
      'UPLOADS_SIGNING_KEY_VERIFY_ONLY=true: the dedicated key is accepted when verifying, but new ' +
        'URLs are still signed with SUPABASE_JWT_SECRET. Remove the flag once every replica runs this mode.',
    );
    return {
      signKey: jwtSecret,
      verifyKeys: dedicated !== jwtSecret ? [jwtSecret, dedicated] : [jwtSecret],
      usingFallback: true,
    };
  }
  const acceptLegacy =
    (read('UPLOADS_ACCEPT_LEGACY_SIGNATURES') ?? 'true').toLowerCase() !== 'false';
  return {
    signKey: dedicated,
    verifyKeys: acceptLegacy && dedicated !== jwtSecret ? [dedicated, jwtSecret] : [dedicated],
    usingFallback: false,
  };
}

/** Installs the process-wide signing config (called once from main.ts at boot). */
export function configureUploadsSigning(config: UploadsSigningConfig): void {
  configured = config;
}

function computeSig(pathname: string, exp: number, secret: string): string {
  return createHmac('sha256', secret).update(`${pathname}\n${exp}`).digest('hex');
}

/** Whether `url` is an uploads URL that should be signed / verified. */
export function isUploadUrl(url: string): boolean {
  return url.startsWith(UPLOADS_URL_PREFIX);
}

/**
 * Append a short-lived `exp`/`sig` to an uploads URL. Idempotent — any existing
 * exp/sig are stripped before re-signing, and other query params (e.g. the
 * `?v=` cache-buster) are preserved. Non-upload URLs are returned unchanged.
 *
 * `secret` is the key to use ONLY when no signing config was installed
 * (`configureUploadsSigning`); once one is, it wins — so call sites that still
 * pass the JWT secret (documents, aviz e-mail, OTA APK URLs) are moved onto the
 * dedicated key without being edited.
 *
 * `ttlSec` defaults to the SHORT response TTL; only a link that genuinely leaves
 * the app passes `UPLOADS_EXTERNAL_LINK_TTL_SEC`.
 */
export function signUploadUrl(
  url: string,
  secret: string,
  nowMs: number,
  ttlSec: number = UPLOADS_RESPONSE_TTL_SEC,
): string {
  if (!isUploadUrl(url)) return url;
  const key = configured?.signKey ?? secret;
  const [pathname, rawQuery = ''] = url.split('?');
  const params = new URLSearchParams(rawQuery);
  params.delete('exp');
  params.delete('sig');
  const nowSec = Math.floor(nowMs / 1000);
  const exp = Math.ceil(nowSec / BUCKET_SEC) * BUCKET_SEC + ttlSec;
  params.set('exp', String(exp));
  params.set('sig', computeSig(pathname, exp, key));
  return `${pathname}?${params.toString()}`;
}

/**
 * Verify the `exp`/`sig` of an incoming uploads request against its CANONICAL
 * path (see uploads-gate.ts: decoded, slash-collapsed, no dot segments). Returns
 * true only when the signature matches one of `secrets` and has not expired.
 */
export function verifyUploadSignature(
  pathname: string,
  exp: string | undefined | null,
  sig: string | undefined | null,
  secrets: string | readonly string[],
  nowMs: number,
): boolean {
  if (!exp || !sig) return false;
  const expNum = Number(exp);
  if (!Number.isFinite(expNum)) return false;
  if (expNum * 1000 < nowMs) return false;
  if (expNum > nowMs / 1000 + MAX_EXP_HORIZON_SEC) return false;
  const given = Buffer.from(sig);
  const keys = typeof secrets === 'string' ? [secrets] : secrets;
  let valid = false;
  // No early exit: the time taken must not depend on WHICH key matched.
  for (const key of keys) {
    const expected = Buffer.from(computeSig(pathname, expNum, key));
    if (given.length === expected.length && timingSafeEqual(given, expected)) valid = true;
  }
  return valid;
}
