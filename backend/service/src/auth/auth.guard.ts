import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
  SetMetadata,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import * as jose from 'jose';
import { sql } from 'drizzle-orm';
import {
  UserRole,
  type FeatureKey,
  type FeatureOverrides,
  type Locale,
  normalizeLocale,
} from '@strawboss/types';
import { DrizzleProvider } from '../database/drizzle.provider';
import { FeaturesService } from '../features/features.service';
import {
  boundedJwksFetch,
  DeadlineExceededError,
  isJwksUnavailableError,
  JWKS_CACHE_MAX_AGE_MS,
  JWKS_FAILURE_COOLDOWN_MS,
  JWKS_FETCH_TIMEOUT_MS,
  JWKS_STALE_MAX_AGE_MS,
  JWKS_VERIFY_DEADLINE_MS,
  USER_CTX_DEADLINE_MS,
  withDeadline,
} from './jwks-fetch';

export const IS_PUBLIC_KEY = 'isPublic';
export const Public = () => SetMetadata(IS_PUBLIC_KEY, true);

/** Known application roles. Excludes Supabase's built-in `anon`/`service_role`. */
const KNOWN_USER_ROLES: ReadonlySet<string> = new Set<string>(Object.values(UserRole));

/** Supabase JWTs are always issued for this audience. */
const EXPECTED_AUDIENCE = 'authenticated';

/** What one `loadUserContext` round-trip yields, and what the TTL cache holds. */
interface UserContext {
  /**
   * `users.role` as the DATABASE has it. The JWT's role claim is only ever a
   * hint that has to agree with this value — see the check in `canActivate`.
   */
  role: string;
  isActive: boolean;
  organizationId: string | null;
  organizationSlug: string | null;
  disabledFeatures: FeatureKey[];
  activeSeasonYear: number | null;
  locale: Locale;
}

export interface RequestUser {
  id: string;
  email: string;
  role: string;
  organizationId: string | null; // null for super_admin users
  organizationSlug: string | null; // null for super_admin users
  /**
   * Feature keys switched off for this user's organization, resolved once per
   * user-context cache miss (never per request). Empty for super_admin, and
   * empty whenever the flag kill-switch is off — the system degrades to
   * "everything enabled", never the reverse.
   */
  disabledFeatures: FeatureKey[];
  /**
   * The organization's current season (calendar year), or null for an org that
   * has never closed one.
   *
   * Carried on the request rather than fetched per endpoint because it rides
   * the users/organizations join AuthGuard already performs, behind the same
   * TTL + generation cache as the feature flags — so season-scoping every
   * report costs zero extra queries. A rollover bumps that generation, which
   * is what makes the new season visible on the other replica.
   *
   * null for super_admin, who reads across organizations and is therefore never
   * season-filtered (see SeasonsService.resolveWindow).
   */
  activeSeasonYear: number | null;
  /**
   * The user's interface language, for server-generated strings (push, email,
   * SMS, PDFs, error messages) that have no request-time locale to read.
   *
   * Rides the same users/organizations join and cache as the fields above, so
   * it costs zero extra queries. Normalised with `normalizeLocale` on read —
   * the `users.locale` column is plain TEXT with no CHECK constraint (see
   * packages/types/src/locale.ts), so a null or legacy value never leaks
   * through as an untyped string.
   *
   * Unlike `activeSeasonYear` above, a locale write does NOT bump the
   * cluster-wide generation counter — propagation is the plain 60s TTL only.
   * Deliberate: that counter evicts every user's cached context on every
   * replica, which is right for a rare org-wide event but disproportionate
   * for one user's language preference.
   *
   * super_admin has a locale like everyone else: since the guard now verifies
   * that role against the database too, its row is read and this is its own
   * `users.locale`.
   */
  locale: Locale;
}

/** The 503 every "could not authenticate because WE could not look something up" path returns. */
export function authUnavailable(): ServiceUnavailableException {
  return new ServiceUnavailableException({
    error: 'Service Unavailable',
    message: 'Autentificare temporar indisponibilă',
    i18nKey: 'errors.authUnavailable',
  });
}

/** `name/code: message` of an arbitrary thrown value, for a log line. */
function describeError(err: unknown): string {
  if (err instanceof Error) {
    const code = (err as { code?: unknown }).code;
    return `${err.name}${typeof code === 'string' ? `/${code}` : ''}: ${err.message}`;
  }
  return String(err);
}

@Injectable()
export class AuthGuard implements CanActivate {
  private readonly logger = new Logger(AuthGuard.name);

  /**
   * Cached JWKS fetcher for the current Supabase project (ECC / RS256 keys).
   * Reset to null when a verification overruns its deadline, so the next
   * request starts a fresh download instead of joining a stuck one — see
   * jwks-fetch.ts for the incident this guards against.
   */
  private jwks: ReturnType<typeof jose.createRemoteJWKSet> | null = null;

  /**
   * The last key set jose downloaded successfully (jose writes `uat` + `jwks`
   * into this object after every good fetch — its documented `jwksCache`
   * option). Lives on the guard rather than inside `this.jwks`, so it survives
   * the `this.jwks = null` reset and is what stale-if-error falls back to when
   * the JWKS endpoint is failing.
   */
  private readonly jwksCache: { uat?: number; jwks?: jose.JSONWebKeySet } = {};

  /** Last time a "serving from last-known keys" warning was logged (throttle). */
  private lastStaleKeysWarnAt = 0;

  /**
   * When the JWKS endpoint last failed to deliver keys (0 = it has not, or has
   * since delivered). For `JWKS_FAILURE_COOLDOWN_MS` after that, a token the
   * last-known keys can verify is verified with them straight away instead of
   * every request starting another download that waits out its own timeout.
   * Per replica and in memory by design: it only skips a retry, never decides a
   * verdict.
   */
  private lastJwksFailureAt = 0;

  /** TTL (ms) for the per-instance user-context cache below. */
  private static readonly USER_CTX_TTL_MS = 60_000;
  /**
   * How long past its TTL a cached context may still be served when the
   * database lookup FAILS (never otherwise). Bounds how long a deactivation can
   * be missed during an outage; outside an outage the TTL above is the bound.
   */
  private static readonly USER_CTX_STALE_IF_ERROR_MS = 10 * 60_000;
  /** Hard cap on cached entries; evicted FIFO on overflow. */
  private static readonly USER_CTX_MAX_ENTRIES = 5_000;

  /**
   * Per-replica in-memory cache of `loadUserContext` results, keyed by user id.
   * Every authenticated request would otherwise run the users/organizations
   * lookup — at ~30 phones that's ~6 queries/s just for auth. Negative results
   * (soft-deleted / missing user → `null`) are cached too, so a phone with a
   * deleted account can't hammer the DB every request.
   *
   * ONLY a successful lookup is ever stored. A lookup that threw (connection
   * timeout, pool exhaustion, the deadline below) is neither stored as `null`
   * — which would present a database blip as "account does not exist" for a
   * minute — nor allowed to evict a good entry.
   *
   * Map iteration order == insertion order, which gives us cheap FIFO
   * eviction once `USER_CTX_MAX_ENTRIES` is exceeded (see `getUserContext`).
   *
   * Constraint this cache introduces (accepted per plan): deactivating a
   * user (`is_active = false`) or changing their role now takes up to
   * `USER_CTX_TTL_MS` (60s) to propagate per backend replica — the JWT itself
   * still expires hourly regardless, so this doesn't extend the outer bound on
   * access.
   */
  private readonly userCtxCache = new Map<
    string,
    {
      at: number;
      /**
       * Feature-flag generation this entry was built under. A super-admin write
       * bumps it cluster-wide, so a stale entry is dropped within ~2s instead of
       * riding out the full 60s TTL. Without it the two replicas would expire at
       * independent moments and return on/off/on for the better part of a
       * minute after a toggle — worse than a plain delay, because it reads as a
       * broken switch. See FeaturesCacheService.
       */
      gen: number;
      ctx: UserContext | null;
    }
  >();

  /**
   * Lookups in flight, so a burst of requests for the same user (the admin
   * dashboard fires a dozen in parallel) shares ONE query instead of queueing a
   * dozen behind a 4-connection pool. Every promise stored here is wrapped in
   * `withDeadline`, so it settles within `USER_CTX_DEADLINE_MS` whatever the
   * database does and the entry can never wedge — the lesson of the JWKS
   * incident (jwks-fetch.ts) applied to the one other shared wait.
   */
  private readonly userCtxInflight = new Map<string, Promise<UserContext | null>>();

  constructor(
    private readonly configService: ConfigService,
    private readonly reflector: Reflector,
    private readonly drizzleProvider: DrizzleProvider,
    private readonly featuresService: FeaturesService,
  ) {}

  /**
   * Load the user row and (when applicable) the org metadata in a single
   * round-trip. Used both to hydrate org claims missing from the JWT and to
   * enforce the `is_active = true` check on every protected request.
   *
   * Returns `null` when the user has been soft-deleted (deleted_at IS NOT NULL)
   * or does not exist. THROWS on any database/infrastructure failure — callers
   * must never read that as "no such user".
   *
   * `role` is selected so the caller can compare it with the role claim in the
   * JWT; the claim alone is never trusted (see `canActivate`).
   */
  private async loadUserContext(userId: string): Promise<UserContext | null> {
    const result = await this.drizzleProvider.db.execute(sql`
      SELECT
        u.role::text AS "role",
        u.is_active AS "isActive",
        u.organization_id AS "organizationId",
        u.locale,
        o.slug AS "organizationSlug",
        o.feature_overrides AS "featureOverrides",
        o.active_season_year AS "activeSeasonYear"
      FROM users u
      LEFT JOIN organizations o ON o.id = u.organization_id AND o.deleted_at IS NULL
      WHERE u.id = ${userId}::uuid AND u.deleted_at IS NULL
      LIMIT 1
    `);
    const rows = result as unknown as {
      role: string;
      isActive: boolean;
      organizationId: string | null;
      locale: string | null;
      organizationSlug: string | null;
      featureOverrides: FeatureOverrides | null;
      activeSeasonYear: number | null;
    }[];
    const row = rows[0];
    if (!row) return null;

    // super_admin lives outside any org — drop the org fields, so it has no
    // flags and no season of its own either. Keyed on the role the DATABASE
    // reports, not the one in the token: this branch is reached for every
    // super_admin request, which is the whole point of F11 (a token claiming
    // super_admin is checked against a row that really says so).
    if (row.role === 'super_admin') {
      return {
        role: row.role,
        isActive: row.isActive,
        organizationId: null,
        organizationSlug: null,
        disabledFeatures: [],
        activeSeasonYear: null,
        locale: normalizeLocale(row.locale),
      };
    }

    // Resolved HERE, inside the cached path, so the registry walk happens once
    // per cache miss rather than on every request.
    return {
      role: row.role,
      isActive: row.isActive,
      organizationId: row.organizationId,
      organizationSlug: row.organizationSlug,
      disabledFeatures: this.featuresService.resolve(row.featureOverrides),
      // Numeric in Postgres, but postgres.js hands back some numerics as
      // strings — coerce here so every consumer can trust the type.
      activeSeasonYear: row.activeSeasonYear == null ? null : Number(row.activeSeasonYear),
      // users.locale is plain TEXT (no CHECK — see packages/types/src/locale.ts),
      // so a null or legacy/unsupported value must be normalised, not trusted.
      locale: normalizeLocale(row.locale),
    };
  }

  /**
   * `loadUserContext`, fronted by the per-replica TTL cache described above.
   * Hit (fresh) → return the cached value as-is (including cached `null`).
   * Miss / expired → query (deduplicated, deadline-bounded), then store,
   * evicting the oldest entry first (FIFO via Map insertion order) if we're at
   * capacity.
   *
   * A failed lookup is a 503 — never a 401, never cached. If an entry for this
   * user exists and is no older than `USER_CTX_STALE_IF_ERROR_MS`, it is served
   * instead (stale-if-error): the account was valid minutes ago and the outage
   * is ours, so phones in the field keep working through it.
   *
   * `fromCache` says whether the answer came from the cache (a fresh entry, or a
   * stale one served because the lookup failed) rather than from a query this
   * call just completed — `canActivate` needs it to tell "the cache is behind"
   * from "the token is behind". `bypassCache` forces the query: it neither reads
   * a fresh entry nor falls back to a stale one when the query fails (a 503 is
   * the honest answer when the cached value is exactly what is in doubt).
   */
  private async getUserContext(
    userId: string,
    opts: { bypassCache?: boolean } = {},
  ): Promise<{ ctx: UserContext | null; fromCache: boolean }> {
    const now = Date.now();
    // Synchronous and non-blocking: returns the last known value and refreshes
    // in the background, so Redis latency never lands on the request path.
    const gen = this.featuresService.cacheGeneration();
    const cached = this.userCtxCache.get(userId);
    if (
      !opts.bypassCache &&
      cached &&
      cached.gen === gen &&
      now - cached.at < AuthGuard.USER_CTX_TTL_MS
    ) {
      return { ctx: cached.ctx, fromCache: true };
    }

    let lookup = this.userCtxInflight.get(userId);
    if (!lookup) {
      lookup = withDeadline(
        this.loadUserContext(userId),
        USER_CTX_DEADLINE_MS,
        'loadUserContext',
      ).finally(() => {
        this.userCtxInflight.delete(userId);
      });
      this.userCtxInflight.set(userId, lookup);
    }

    let ctx: UserContext | null;
    try {
      ctx = await lookup;
    } catch (err) {
      // Database, pool or deadline: says nothing about the token or the account.
      this.logger.warn(`User-context lookup failed (${describeError(err)})`);
      if (
        !opts.bypassCache &&
        cached?.ctx &&
        now - cached.at < AuthGuard.USER_CTX_STALE_IF_ERROR_MS
      ) {
        return { ctx: cached.ctx, fromCache: true };
      }
      throw authUnavailable();
    }

    // Refresh-in-place would leave a stale insertion position, so drop
    // before re-inserting to keep FIFO eviction meaningful for hot keys.
    this.userCtxCache.delete(userId);
    if (this.userCtxCache.size >= AuthGuard.USER_CTX_MAX_ENTRIES) {
      const oldestKey = this.userCtxCache.keys().next().value;
      if (oldestKey !== undefined) this.userCtxCache.delete(oldestKey);
    }
    this.userCtxCache.set(userId, { at: now, gen, ctx });

    return { ctx, fromCache: false };
  }

  /**
   * Verify `token` against the last key set jose downloaded successfully, for
   * the case where the JWKS endpoint is failing right now.
   *
   * Returns the payload on success, `null` when that is not possible (no key set
   * yet, too old, or the token names a key we do not hold — which could be a
   * rotation we have not seen or a forgery, so it must not be called invalid).
   * A genuine token fault (expired, bad signature, wrong issuer) is thrown and
   * stays a 401.
   */
  private async verifyWithLastKnownKeys(
    token: string,
    options: jose.JWTVerifyOptions,
  ): Promise<jose.JWTPayload | null> {
    const { uat, jwks } = this.jwksCache;
    if (!jwks || typeof uat !== 'number' || Date.now() - uat > JWKS_STALE_MAX_AGE_MS) {
      return null;
    }
    try {
      const { payload } = await jose.jwtVerify(token, jose.createLocalJWKSet(jwks), options);
      return payload;
    } catch (err) {
      if (err instanceof jose.errors.JWKSNoMatchingKey) return null;
      throw err;
    }
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) {
      return true;
    }

    const request = context.switchToHttp().getRequest();
    const authHeader: string | undefined =
      request.headers?.authorization ?? request.headers?.Authorization;

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      throw new UnauthorizedException('Missing or malformed Authorization header');
    }

    const token = authHeader.slice(7);

    try {
      // Peek at the header to determine algorithm without full verification.
      const [headerB64] = token.split('.');
      const header = JSON.parse(Buffer.from(headerB64, 'base64url').toString());

      const supabaseUrl = this.configService.getOrThrow<string>('SUPABASE_URL');
      // Accept both the modern full-URL issuer and the legacy short "supabase"
      // issuer. This project predates the URL format (its anon key still carries
      // iss:"supabase"), and GoTrue may emit either depending on its version —
      // pinning only the URL form would lock out every real login. The anon /
      // service_role keys are still rejected by the sub/role check below
      // regardless of which issuer they carry, so accepting both is safe.
      const acceptedIssuers = [`${supabaseUrl}/auth/v1`, 'supabase'];

      let payload: jose.JWTPayload;

      if (header.alg === 'HS256') {
        // Legacy JWT signed with the shared HS256 secret (service_role / anon keys).
        const secret = this.configService.getOrThrow<string>('SUPABASE_JWT_SECRET');
        const encodedSecret = new TextEncoder().encode(secret);
        ({ payload } = await jose.jwtVerify(token, encodedSecret, {
          algorithms: ['HS256'],
          issuer: acceptedIssuers,
          audience: EXPECTED_AUDIENCE,
        }));
      } else {
        // Modern asymmetric JWT (ECC P-256 / RS256) — verify via Supabase JWKS.
        const verifyOptions: jose.JWTVerifyOptions = {
          algorithms: ['ES256', 'RS256'],
          issuer: acceptedIssuers,
          audience: EXPECTED_AUDIENCE,
        };
        if (!this.jwks) {
          this.jwks = jose.createRemoteJWKSet(
            new URL(`${supabaseUrl}/auth/v1/.well-known/jwks.json`),
            {
              timeoutDuration: JWKS_FETCH_TIMEOUT_MS,
              cacheMaxAge: JWKS_CACHE_MAX_AGE_MS,
              [jose.customFetch]: boundedJwksFetch(JWKS_FETCH_TIMEOUT_MS),
              [jose.jwksCache]: this.jwksCache as jose.JWKSCacheInput,
            },
          );
        }
        const jwks = this.jwks;
        try {
          // Negative cooldown: the endpoint failed a moment ago, so do not start
          // (or join) another download for a token the keys we already hold can
          // verify. A token they cannot verify (null: no such key, nothing held)
          // still takes the normal path below — that is the only way it can ever
          // be answered, and a recovered endpoint is noticed on the next try.
          const inCooldown = Date.now() - this.lastJwksFailureAt < JWKS_FAILURE_COOLDOWN_MS;
          const fromKnownKeys = inCooldown
            ? await this.verifyWithLastKnownKeys(token, verifyOptions)
            : null;
          if (fromKnownKeys) {
            payload = fromKnownKeys;
          } else {
            ({ payload } = await withDeadline(
              jose.jwtVerify(token, jwks, verifyOptions),
              JWKS_VERIFY_DEADLINE_MS,
              'JWKS jwtVerify',
            ));
            this.lastJwksFailureAt = 0;
          }
        } catch (err) {
          // Anything that is about the token (expired, bad signature, unknown
          // key) is the caller's problem and stays a 401 via the catch below.
          if (!isJwksUnavailableError(err)) throw err;
          this.lastJwksFailureAt = Date.now();

          // The signing keys could not be obtained. That says nothing about the
          // token, so it must not be a 401: a 401 makes every client force a
          // token refresh and retry, for a fault that is not theirs.
          //
          // A hung download wedges jose's shared fetch, so drop the key set and
          // let the next request start clean. Compare-and-set: a slow request
          // that timed out late must not discard the fresh set a newer request
          // has already built.
          if (err instanceof DeadlineExceededError || err instanceof jose.errors.JWKSTimeout) {
            if (this.jwks === jwks) this.jwks = null;
          }

          // Stale-if-error: the keys we fetched earlier are still good for a
          // token they sign. Only when we hold none (cold start, or older than
          // JWKS_STALE_MAX_AGE_MS) is the answer 503.
          const stale = await this.verifyWithLastKnownKeys(token, verifyOptions);
          if (!stale) {
            this.logger.warn(`JWKS unavailable, no usable cached keys: ${describeError(err)}`);
            throw authUnavailable();
          }
          const now = Date.now();
          if (now - this.lastStaleKeysWarnAt > 30_000) {
            this.lastStaleKeysWarnAt = now;
            this.logger.warn(
              `JWKS unavailable, verified with last-known keys: ${describeError(err)}`,
            );
          }
          payload = stale;
        }
      }

      // Role lives in app_metadata for ECC tokens, or at the root for legacy tokens.
      const appMeta = payload.app_metadata as Record<string, unknown> | undefined;
      const role =
        (appMeta?.role as string | undefined) ??
        (payload.user_role as string | undefined) ??
        (payload.role as string | undefined) ??
        '';

      const sub = (payload.sub as string) ?? '';

      // Reject tokens that aren't a real application user: the Supabase anon
      // and service_role keys are signed with the same SUPABASE_JWT_SECRET but
      // carry no `sub` and a `role` of `anon`/`service_role` — neither is a
      // member of the known UserRole enum. Without this check both keys (the
      // anon key is public, shipped in every client bundle) would sail through
      // as an unauthenticated, org-less identity.
      if (!sub || !KNOWN_USER_ROLES.has(role)) {
        throw new UnauthorizedException('Invalid token identity');
      }

      // The token's claims are NOT the source of truth for who this is — the
      // `users` row is, for EVERY role, super_admin included. The role claim is
      // copied into the JWT from `users.role` when the token is issued (a
      // Supabase auth hook), so a token can outlive the row it was issued for:
      // the account may since have been deactivated, deleted, demoted, or —
      // before the grants on `users` were revoked — had its own role column
      // rewritten to mint a more powerful token. So on every protected request:
      //   - the row must exist and be active (not soft-deleted, not disabled);
      //   - its role must equal the token's role claim;
      //   - org membership is read from the row, never from a claim.
      // `getUserContext` answers from a 60 s per-replica cache, so this costs
      // one query per user per minute, not one per request.
      const first = await this.getUserContext(sub);
      let ctx = first.ctx;
      // A mismatch against a CACHED context is not yet a verdict: the cache can
      // be up to a minute behind a role change that the token (issued after it)
      // already reflects, and answering 401 ROLE_CHANGED then makes the client
      // refresh, retry, get the same 401 and — on a phone — give up and sign the
      // user out. Ask the database once; only a fresh row that still disagrees
      // is a real ROLE_CHANGED.
      if (ctx && first.fromCache && ctx.role !== role) {
        ctx = (await this.getUserContext(sub, { bypassCache: true })).ctx;
      }
      if (!ctx) {
        // i18n (Task 6.4): thrown BEFORE `request.user` is assigned below,
        // so AllExceptionsFilter has no `RequestUser.locale` to read for
        // this one — it falls back to Accept-Language / DEFAULT_LOCALE,
        // same as every other locale-less rejection (see that filter's
        // `resolveLocale` doc comment). `message` is the Romanian safety
        // net; `i18nKey` is what actually renders in the caller's locale.
        throw new UnauthorizedException({
          error: 'Unauthorized',
          message: 'Cont inexistent sau șters',
          i18nKey: 'errors.accountNotFound',
        });
      }
      if (!ctx.isActive) {
        // Same locale caveat as above — even though `ctx.locale` IS known
        // here (the user row loaded fine, just `is_active = false`), this
        // is deliberately not threaded through as a one-off override; see
        // the filter's `resolveLocale` comment for why.
        throw new UnauthorizedException({
          error: 'Unauthorized',
          message: 'Cont inactiv',
          i18nKey: 'errors.accountInactive',
        });
      }
      if (ctx.role !== role) {
        // A 401, not a 403: the token no longer describes this account, and
        // signing in again (or the client's token refresh) issues one that does.
        throw new UnauthorizedException({
          error: 'Unauthorized',
          code: 'ROLE_CHANGED',
          // Romanian safety net; `i18nKey` renders in the caller's locale (same
          // locale caveat as the two rejections above).
          message: 'Rolul contului s-a schimbat. Autentifică-te din nou.',
          i18nKey: 'errors.roleChanged',
        });
      }
      // Every role except super_admin works inside exactly one organization. A
      // row without one would otherwise reach handlers that read a null
      // `organizationId` as "no filter" and list every tenant's data
      // (reports, alerts, the admin user list). Refuse it here, once, instead of
      // trusting each of those call sites to remember.
      if (ctx.role !== 'super_admin' && !ctx.organizationId) {
        throw new ForbiddenException({
          error: 'Forbidden',
          code: 'NO_ORGANIZATION',
          message: 'Contul nu este asociat unei organizații',
          i18nKey: 'errors.noOrganization',
        });
      }

      request.user = {
        id: sub,
        email: (payload.email as string) ?? '',
        role,
        organizationId: ctx.organizationId,
        organizationSlug: ctx.organizationSlug,
        disabledFeatures: ctx.disabledFeatures,
        activeSeasonYear: ctx.activeSeasonYear,
        locale: ctx.locale,
      } satisfies RequestUser;

      return true;
    } catch (err) {
      // Surface our own rejections untouched — 401 reasons (inactive, role
      // changed, ...), the 403 for an org-less account, and the 503 for keys or
      // the database being unavailable — so clients can tell them from "bad token".
      if (err instanceof HttpException) throw err;
      // What is left is a token that did not verify (jose errors: expired, bad
      // signature, wrong issuer, malformed) or something unexpected. Expired
      // tokens are routine, so only the unexpected ones are worth a warning.
      if (err instanceof jose.errors.JOSEError) {
        this.logger.debug(`Token rejected (${describeError(err)})`);
      } else {
        this.logger.warn(`Token verification failed unexpectedly (${describeError(err)})`);
      }
      throw new UnauthorizedException('Invalid or expired token');
    }
  }
}
