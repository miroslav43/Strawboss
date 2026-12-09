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
