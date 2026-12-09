import {
  Injectable,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import type { Observable } from 'rxjs';
import { map } from 'rxjs/operators';

/**
 * Columns of `trips` that are bearer secrets and must never leave the backend
 * in a response body.
 *
 * `public_sign_token` is the one-time secret behind an external driver's public
 * CMR link (`/public/cmr/:token`). The READ endpoints already project an explicit
 * column list (`TRIP_COLS`) that omits it, but every transition endpoint answers
 * with the row it just wrote (`UPDATE ... RETURNING *`), and the token is minted
 * as soon as an auxiliary trip is `loaded` — so `force-status`, `complete`,
 * `cancel`, ... echoed it to whoever called them (F122). Loader / driver /
 * depot-manager callers are allowed on several of those routes.
 */
const SECRET_TRIP_KEYS: readonly string[] = ['public_sign_token', 'publicSignToken'];

/** How deep to look for a trip row inside a response (rows, `{ data: rows }`, `{ trip }`). */
const MAX_DEPTH = 3;

/**
 * Remove the secret keys from a trip row / list of rows / small wrapper object,
 * returning a copy only when something had to be removed.
 *
 * The wire shape is otherwise untouched on purpose: phones on vc55 and the live
 * admin build read these bodies (or ignore them) in their historical
 * array-of-snake_case form, so this must be a pure subtraction.
 */
export function stripTripSecrets<T>(value: T, depth = 0): T {
  if (value === null || typeof value !== 'object' || depth > MAX_DEPTH) return value;

  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((item) => {
      const next = stripTripSecrets(item, depth + 1);
      if (next !== item) changed = true;
      return next;
    });
    // `value` may be a postgres.js RowList (an Array subclass carrying `count`,
    // `command`, ...). A plain array serialises identically to JSON, which is all
    // an HTTP response needs.
    return (changed ? out : value) as T;
  }

  // Only plain data objects: leave Dates / Buffers / class instances alone.
  const proto = Object.getPrototypeOf(value) as unknown;
  if (proto !== Object.prototype && proto !== null) return value;

  const record = value as Record<string, unknown>;
  let copy: Record<string, unknown> | null = null;
  for (const key of Object.keys(record)) {
    if (SECRET_TRIP_KEYS.includes(key)) {
      copy ??= { ...record };
      delete copy[key];
      continue;
    }
    const child = record[key];
    if (child !== null && typeof child === 'object') {
      const next = stripTripSecrets(child, depth + 1);
      if (next !== child) {
        copy ??= { ...record };
        copy[key] = next;
      }
    }
  }
  return (copy ?? value) as T;
}

/**
 * Last line of defence for every `/trips/*` response: whatever a service method
 * returns, a bearer secret never reaches the client. Cheap (a shallow walk of an
 * already-materialised response) and it also protects against a future
 * `RETURNING *` added to a new transition.
 */
@Injectable()
export class TripSecretsInterceptor implements NestInterceptor {
  intercept(_context: ExecutionContext, next: CallHandler): Observable<unknown> {
    return next.handle().pipe(map((body: unknown) => stripTripSecrets(body)));
  }
}
