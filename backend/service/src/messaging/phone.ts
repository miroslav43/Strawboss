/**
 * Phone-number normalization for the outbound SMS path (N01).
 *
 * WHY: the SMS gateway app only accepts `^\+?[0-9]{8,15}$` and the backend used to
 * store/forward whatever the portal form had captured ("0722 123 456", "0722-123-456",
 * "(0722) 123 456", a number pasted with an invisible character...). Every number with a
 * space, dash or stray character reached the phone as "Invalid phone number" and the SMS
 * was lost (20 rows 2026-07..12). Normalizing to E.164 on the way in AND on the way out
 * makes the gateway's regex a formality.
 *
 * Rules (Romania is the default country):
 *   - everything that is not a digit or '+' is dropped: spaces, '-', '.', '(', ')',
 *     NBSP / zero-width / bidi marks, letters ("tel:"). Full-width digits are folded
 *     to ASCII first (NFKC).
 *   - "+40…" stays, "0040…" / "40…" (11 digits) / "07…" (national, leading 0) become "+40…".
 *   - the trunk zero written after the country code ("+40 (0)722…") is removed.
 *   - any other "+CC…" / "00CC…" international number is kept as long as it has 8..15 digits.
 *   - anything else -> null (the caller decides what an invalid number means).
 *
 * KEEP IN LOCK-STEP with packages/validation/src/helpers/phone-normalize.ts (same
 * algorithm; the validation package cannot import from the backend and the backend does
 * not re-export it yet — see the cross-package note in the B3 report).
 */
export function normalizeRoPhone(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const kept = raw.normalize('NFKC').replace(/[^0-9+]/g, '');
  if (!kept) return null;

  const hasPlus = kept.startsWith('+');
  const s = kept.replace(/\+/g, '');
  if (!s) return null;

  let digits: string;
  if (hasPlus) digits = s;
  else if (s.startsWith('00')) digits = s.slice(2);
  else if (s.startsWith('0')) digits = `40${s.slice(1)}`;
  else if (s.startsWith('40') && s.length === 11) digits = s;
  else return null;

  // Trunk zero after the Romanian country code: +40 (0)722 123 456 -> +40722123456.
  if (digits.startsWith('400')) digits = `40${digits.slice(3)}`;

  if (digits.startsWith('40')) {
    if (!/^40\d{9}$/.test(digits)) return null;
  } else if (!/^[1-9]\d{7,14}$/.test(digits)) {
    return null;
  }
  return `+${digits}`;
}

/**
 * Value to PERSIST for a user-typed phone: the normalized E.164 form when the input can
 * be normalized, otherwise the trimmed original. Never rejects — legacy / foreign /
 * half-typed numbers are kept as typed and surface later as a visible `failed` SMS row
 * ("Număr de telefon invalid") instead of blocking the request.
 */
export function normalizePhoneForStorage(raw: string): string {
  return normalizeRoPhone(raw) ?? raw.trim();
}

/** Error text stored on an outbox row whose recipient number cannot be normalized. */
export const INVALID_PHONE_ERROR = 'Număr de telefon invalid';
