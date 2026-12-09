/**
 * The central throttle table: which unauthenticated / high-abuse routes get which
 * budget. One place, so a limit change is a one-line diff and the whole policy is
 * reviewable at a glance.
 *
 * Evaluated by `rate-limit.hook.ts` BEFORE routing (and before AuthGuard), on the
 * canonical decoded path. Budgets are fixed windows (Redis INCR + EXPIRE) and are
 * deliberately generous for legitimate use; they exist to stop a script, not a
 * person.
 *
 * Decisions that are NOT in this table:
 *  - the per-beneficiary wrong-PIN lockout stays in `PinThrottleService` (it needs
 *    to know whether the PIN was right);
 *  - the per-username lockout for /auth/resolve is below as `AUTH_RESOLVE_USER`
 *    because its key comes from the request body (checked in `preValidation`).
 */

export interface RateRule {
  /** Redis namespace + the label in the "limit exceeded" log line. */
  name: string;
  /** HTTP method this rule applies to, or `*` for any (PATCH/PUT/DELETE included; not OPTIONS). */
  method: 'GET' | 'POST' | '*';
  /** Tested against the canonical (decoded, slash-collapsed) path. */
  pattern: RegExp;
  /**
   * The counter key beyond the rule name. `ipKey` is the (IPv6-/64-normalised)
   * client address, `match` the regex match so a rule can scope by route params.
   */
  key: (ipKey: string, match: RegExpMatchArray) => string;
  limit: number;
  windowSec: number;
}

/** Route params go into Redis keys: lower-case, strip anything odd, cap the length. */
function slugPart(value: string | undefined): string {
  return (value ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '_')
    .slice(0, 64);
}

const MINUTE = 60;
const QUARTER_HOUR = 15 * 60;

export const RATE_RULES: readonly RateRule[] = [
  // Login username -> email resolver: an oracle for enumerating accounts.
  {
    name: 'auth-resolve-ip',
    method: 'POST',
    pattern: /^\/api\/v1\/auth\/resolve$/,
    key: (ip) => ip,
    limit: 20,
    windowSec: MINUTE,
  },
  // Fleet device check-in. ~30 phones check in about once a minute each (plus
  // wake/boot bursts), possibly from one office/carrier address — so this is a
  // flood guard, not a fairness limit: 10 requests per second per address.
  {
    name: 'fleet-checkin-ip',
    method: 'POST',
    pattern: /^\/api\/v1\/fleet\/checkin$/,
    key: (ip) => ip,
    limit: 600,
    windowSec: MINUTE,
  },
  // Everything under /public/* (portal, beneficiary info, arrival-CMR link).
  {
    name: 'public-ip',
    method: '*',
    pattern: /^\/api\/v1\/public\//,
    key: (ip) => ip,
    limit: 60,
    windowSec: MINUTE,
  },
  // The arrival-CMR link page: a bearer-token URL, so lookups are capped tighter.
  {
    name: 'public-cmr-get-ip',
    method: 'GET',
    pattern: /^\/api\/v1\/public\/cmr\/[^/]+$/,
    key: (ip) => ip,
    limit: 30,
    windowSec: MINUTE,
  },
  // Anonymous beneficiary lookup (company name / address / CUI by slug): an
  // enumeration oracle.
  {
    name: 'public-beneficiary-info-ip',
    method: 'GET',
    pattern: /^\/api\/v1\/public\/portal\/[^/]+\/beneficiary\/[^/]+$/,
    key: (ip) => ip,
    limit: 30,
    windowSec: MINUTE,
  },
  // PIN verification on the public portal (org-code and per-beneficiary variants),
  // per address and per portal/beneficiary — a 4-digit space must not be walkable
  // from one address. ONLY `verify` is capped this tightly: it is the call a person
  // makes once per session. `requests` is NOT a "PIN attempt" budget — one submitted
  // transport is one POST there (a beneficiary ordering a dozen trucks in a quarter of
  // an hour is normal use), and wrong PINs on it are already counted and locked out by
  // PinThrottleService (8 failures -> 15 min lockout).
  {
    name: 'public-pin-verify',
    method: 'POST',
    pattern: /^\/api\/v1\/public\/portal\/([^/]+)\/(?:beneficiary\/([^/]+)\/)?verify$/,
    key: (ip, m) => `${ip}:${slugPart(m[1])}:${slugPart(m[2])}`,
    limit: 10,
    windowSec: QUARTER_HOUR,
  },
  // Submitting transports on the public portal: a generous flood guard (8 per
  // minute on average per address and portal/beneficiary), not a PIN-guessing limit.
  {
    name: 'public-requests',
    method: 'POST',
    pattern: /^\/api\/v1\/public\/portal\/([^/]+)\/(?:beneficiary\/([^/]+)\/)?requests$/,
    key: (ip, m) => `${ip}:${slugPart(m[1])}:${slugPart(m[2])}`,
    limit: 120,
    windowSec: QUARTER_HOUR,
  },
  // The other PIN-carrying portal routes: the saved Contacts / Trucks / Drivers
  // CRUD of beneficiary-records.controller.ts (`.../list`, create, PATCH `/:id`,
  // `/:id/delete`). Every one re-checks the daily PIN, so without a per-portal
  // budget they would be a PIN oracle that only the global `public-ip` rule caps.
  // Like `requests`, this is a flood guard sized for normal use (a session opens
  // with three `/list` calls and then creates/edits a handful of records); wrong
  // PINs on these routes are counted and locked out by PinThrottleService
  // (BeneficiaryPinVerifier), which is the actual guessing limit. Own counter, so
  // editing saved records never eats the budget for submitting transports.
  {
    name: 'public-records',
    method: '*',
    pattern:
      /^\/api\/v1\/public\/portal\/([^/]+)\/beneficiary\/([^/]+)\/(?:contacts|trucks|drivers)(?:\/[^/]+){0,2}$/,
    key: (ip, m) => `${ip}:${slugPart(m[1])}:${slugPart(m[2])}`,
    limit: 120,
    windowSec: QUARTER_HOUR,
  },
];

/**
 * Fastify answers HEAD for every GET route with the GET handler (body dropped),
 * so for throttling purposes a HEAD IS a GET: otherwise every GET-only budget
 * (CMR link lookup, beneficiary info) could be walked with HEAD requests.
 */
function effectiveMethod(method: string): string {
  return method === 'HEAD' ? 'GET' : method;
}

/** The rules whose method and path match this request, in table order. */
export function matchRules(
  method: string,
  canonicalPath: string,
): Array<{
  rule: RateRule;
  match: RegExpMatchArray;
}> {
  const out: Array<{ rule: RateRule; match: RegExpMatchArray }> = [];
  const m = effectiveMethod(method);
  for (const rule of RATE_RULES) {
    // `*` rules apply to every method that reaches the hook (all but OPTIONS).
    if (rule.method !== '*' && rule.method !== m) continue;
    const match = canonicalPath.match(rule.pattern);
    if (match) out.push({ rule, match });
  }
  return out;
}

/** POST /auth/resolve — per-username budget with progressive lockout (key from the body). */
export const AUTH_RESOLVE_PATH = '/api/v1/auth/resolve';
export const AUTH_RESOLVE_USER = {
  name: 'auth-resolve-user',
  limit: 10,
  windowSec: QUARTER_HOUR,
  /**
   * 15 min, then 30 min, then 1 h (repeating) for repeated offences within a day.
   * Capped at an hour on purpose: the lock is keyed on the USERNAME, so anyone who
   * knows a username can lock it — the cap bounds what that costs a field worker.
   */
  lockoutStepsSec: [900, 1800, 3600],
  strikeTtlSec: 24 * 60 * 60,
} as const;
