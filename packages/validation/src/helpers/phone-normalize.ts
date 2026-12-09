import { z } from 'zod';

/**
 * Phone-number normalization shared by the request / beneficiary schemas (N01).
 *
 * WHY: the SMS gateway app only accepts `^\+?[0-9]{8,15}$`, while the portal form let
 * people type "0722 123 456", "0722-123-456", "(0722) 123 456", a number pasted with an
 * invisible character... Each of those reached the gateway as "Invalid phone number" and
 * the SMS was lost. The schemas now store the E.164 form whenever the input can be
 * normalized, and the backend normalizes AGAIN right before sending (so rows written by
 * older clients or by other code paths are covered too).
 *
 * Rules (Romania is the default country):
 *   - everything that is not a digit or '+' is dropped: spaces, '-', '.', '(', ')',
 *     NBSP / zero-width / bidi marks, letters ("tel:"). Full-width digits are folded to
 *     ASCII first (NFKC).
 *   - "+40..." stays, "0040..." / "40..." (11 digits) / "07..." (national, leading 0)
 *     become "+40...".
 *   - the trunk zero written after the country code ("+40 (0)722...") is removed.
 *   - any other "+CC..." / "00CC..." international number is kept as long as it has 8..15
 *     digits.
 *   - anything else -> null (the caller decides what an invalid number means).
 *
 * KEEP IN LOCK-STEP with backend/service/src/messaging/phone.ts (same algorithm; the
 * backend cannot import from here yet because the package index does not export it — see
 * the cross-package note in the B3 report).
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
 * Value to PERSIST for a user-typed phone: the normalized E.164 form when the input can be
 * normalized, otherwise the trimmed original. Never rejects — legacy / foreign /
 * half-typed numbers are kept as typed and surface later as a visible failed SMS instead
 * of blocking the request.
 */
export function normalizePhoneForStorage(raw: string): string {
  return normalizeRoPhone(raw) ?? raw.trim();
}

/**
 * A phone field: same length bounds as before (4..40 as typed — checked BEFORE the
 * transform, so nothing that used to be accepted is rejected now) and a transform that
 * stores the normalized value. The output type is still `string`, so every consumer of
 * the inferred types and every `.omit()` / `.extend()` / `.partial()` on the objects that
 * embed it keeps working.
 */
export const phoneFieldSchema = z.string().min(4).max(40).transform(normalizePhoneForStorage);
