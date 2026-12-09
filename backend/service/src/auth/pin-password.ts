/**
 * The Supabase Auth password of an account that signs in with username + PIN.
 *
 * Supabase Auth enforces a minimum password length of 6 chars, but our PINs
 * are 4 digits. We deterministically pad the PIN before storing/verifying it
 * against Supabase Auth. Mobile + admin-web login helpers apply the same
 * transformation so the end-user only ever types 4 digits.
 *
 * Must stay in sync with:
 *  - apps/mobile/app/(auth)/login.tsx            → pinToAuthPassword
 *  - apps/admin-web/src/app/(auth)/login/page.tsx → pinToAuthPassword
 *
 * The PIN format (exactly 4 digits) and this padding are a user-facing login
 * contract — changing either locks every existing account out.
 */
export function pinToAuthPassword(pin: string): string {
  return `sb_${pin}`;
}

/** A well-formed PIN: exactly four digits. */
export const PIN_PATTERN = /^\d{4}$/;

/**
 * A PIN as the system issues it, and so as a user may choose one for themselves:
 * 1000-9999 (no leading zero). The PIN stays four digits by decision, which makes
 * it only as strong as the guessing it survives — hence this range (the same one
 * the generator draws from) and the `weak` refusals in `validateNewPin`.
 *
 * Deliberately NOT used to recognise an EXISTING PIN (that is `PIN_PATTERN`):
 * an account created before the CSPRNG generator may hold one outside this range,
 * and it must still be able to sign in and change it.
 */
export const NEW_PIN_PATTERN = /^[1-9]\d{3}$/;

/**
 * PINs people pick first and attackers try first, beyond what the structural
 * rules in `isWeakPin` already catch: dates and years, keypad columns and
 * shapes, "round" numbers.
 */
const COMMON_PINS: ReadonlySet<string> = new Set([
  '1001',
  '1004',
  '1010',
  '1020',
  '1100',
  '1230',
  '1313',
  '1357',
  '1470',
  '2000',
  '2001',
  '2468',
  '2580',
  '3690',
  '6969',
]);

/**
 * Is `pin` (already shaped like a PIN) trivially guessable?
 *  - every digit the same (1111, 7777);
 *  - a run of consecutive digits, up or down (1234, 6789, 4321);
 *  - a repeated pair (1212, 3434) or two doubled digits (1122, 4455);
 *  - a palindrome (1221);
 *  - one of `COMMON_PINS`.
 */
export function isWeakPin(pin: string): boolean {
  if (COMMON_PINS.has(pin)) return true;
  const d = [...pin].map(Number);
  if (d.length !== 4 || d.some((n) => Number.isNaN(n))) return false;
  if (d.every((n) => n === d[0])) return true;
  const step = d[1] - d[0];
  if ((step === 1 || step === -1) && d.every((n, i) => i === 0 || n - d[i - 1] === step)) {
    return true;
  }
  if (d[0] === d[2] && d[1] === d[3]) return true; // ABAB
  if (d[0] === d[1] && d[2] === d[3]) return true; // AABB
  if (d[0] === d[3] && d[1] === d[2]) return true; // ABBA
  return false;
}

/**
 * Verdict on a PIN somebody wants to start using:
 *  - `ok`      — usable;
 *  - `invalid` — not four digits in 1000-9999;
 *  - `weak`    — well-formed but trivially guessable.
 *
 * The one place the rule lives, so the self-service change (Settings) and any
 * later path that lets a person choose a PIN can share it.
 */
export function validateNewPin(pin: string): 'ok' | 'invalid' | 'weak' {
  if (!NEW_PIN_PATTERN.test(pin)) return 'invalid';
  return isWeakPin(pin) ? 'weak' : 'ok';
}
