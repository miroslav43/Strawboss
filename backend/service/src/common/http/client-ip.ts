/**
 * Client address helpers.
 *
 * The backend sits behind exactly one proxy hop (nginx), and the Fastify
 * instance is created with `trustProxy: 1` by default, so `request.ip` is the address nginx
 * itself saw (nginx APPENDS to X-Forwarded-For, so a client-supplied prefix never
 * reaches the position Fastify reads — for traffic that goes THROUGH nginx; a peer on
 * the overlay that connects to the backend directly can still pick its own `ip`, see
 * `trustProxySetting` in main.ts / TRUSTED_PROXY). Loopback health probes carry no
 * X-Forwarded-For, so their `ip` stays 127.0.0.1.
 *
 * THE single client-address derivation: the rate-limit hook, the http log, the audit
 * interceptor and the public-portal PIN/token throttles (via `client-ip-context.ts`)
 * all read it. Do not add a second one that parses X-Real-IP / X-Forwarded-For.
 */

interface IpCarrier {
  ip?: string;
  socket?: { remoteAddress?: string };
}

/** `request.ip`, with the IPv4-mapped IPv6 prefix removed; `'unknown'` when absent. */
export function clientIpOf(req: IpCarrier): string {
  const raw = req.ip || req.socket?.remoteAddress || '';
  if (!raw) return 'unknown';
  return raw.startsWith('::ffff:') ? raw.slice(7) : raw;
}

/** Expands an IPv6 literal to 8 groups, or null if it is not a plain IPv6 address. */
function expandIpv6(ip: string): string[] | null {
  const bare = ip.split('%')[0] ?? ip;
  if (!bare.includes(':') || bare.includes('.')) return null;
  const halves = bare.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  if (halves.length === 1) return head.length === 8 ? head : null;
  const tail = halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if (missing < 1) return null;
  return [...head, ...new Array<string>(missing).fill('0'), ...tail];
}

/**
 * The value a per-IP counter should be keyed on. IPv4 stays as is; an IPv6 client
 * is keyed on its /64, because a single subscriber can rotate through the whole
 * prefix and would otherwise get a fresh budget on every address.
 */
export function rateLimitKeyForIp(ip: string): string {
  const groups = expandIpv6(ip);
  if (!groups) return ip;
  return groups
    .slice(0, 4)
    .map((g) => g.toLowerCase().replace(/^0+(?=.)/, ''))
    .join(':')
    .concat('::/64');
}
