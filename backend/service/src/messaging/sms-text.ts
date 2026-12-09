/**
 * GSM-7 helpers for server-rendered SMS bodies (N01).
 *
 * WHY: a single character outside the GSM 03.38 alphabet (every Romanian diacritic: ă â î
 * ș ț) switches the WHOLE message to UCS-2 — 70 chars per segment instead of 160, and on
 * the live gateway phone (Samsung, since 2026-11-12) every UCS-2 / multipart send died with
 * "getGroupIdLevel1" (a READ_PHONE_STATE SecurityException inside SmsManager), while the
 * short GSM-7 kinds (`aviz_uploaded_sms`, `transport_confirmed_driver_sms`) kept being
 * delivered to the very same numbers. The driver_* templates are therefore authored
 * diacritic-free and run every dynamic field (parcel / depot / loader names, locality,
 * crop) through {@link gsm7Safe} so one "Câmpul Țării" cannot flip a message back to UCS-2.
 */

/** Characters that fit a single GSM-7 septet (basic table, minus the ones we never emit). */
const GSM7_BASIC =
  /^[A-Za-z0-9 \r\n@£$¥èéùìòÇØøÅåΔ_ΦΓΛΩΠΨΣΘΞÆæÉ!"#¤%&'()*+,\-./:;<=>?¡ÄÖÑÜ§¿äöñüà]$/;
/** Extension-table characters (cost two septets each) — allowed, but not worth the risk. */
const GSM7_EXT = /^[\^{}\\[~\]|€]$/;

/** Typographic characters that have an obvious ASCII equivalent. */
const PUNCT_MAP: Record<string, string> = {
  '‐': '-',
  '‑': '-',
  '‒': '-',
  '–': '-',
  '—': '-',
  '−': '-',
  '‘': "'",
  '’': "'",
  '‚': ',',
  '“': '"',
  '”': '"',
  '„': '"',
  '…': '...',
  ' ': ' ',
  ' ': ' ',
  ' ': ' ',
  ' ': ' ',
  '​': '',
  '‌': '',
  '‍': '',
  '﻿': '',
  ß: 'ss',
  Ł: 'L',
  ł: 'l',
  Đ: 'D',
  đ: 'd',
};

/**
 * Transliterate free text to a string that encodes as GSM-7: strips diacritics
 * (NFD + drop combining marks), maps common typographic punctuation to ASCII and replaces
 * anything still outside the alphabet with '?'. Extension-table characters are kept out
 * too (they would cost two septets) — they become '?'.
 */
export function gsm7Safe(input: string | null | undefined): string {
  if (!input) return '';
  const decomposed = input.normalize('NFD').replace(/[̀-ͯ]/g, '');
  let out = '';
  for (const ch of decomposed) {
    const mapped = PUNCT_MAP[ch];
    if (mapped !== undefined) {
      out += mapped;
    } else if (GSM7_BASIC.test(ch) && !GSM7_EXT.test(ch)) {
      out += ch;
    } else {
      out += '?';
    }
  }
  return out;
}

/** GSM-7-safe, whitespace-collapsed and length-capped (cap in characters). */
export function smsField(input: string | null | undefined, max: number): string {
  const s = gsm7Safe(input).replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, Math.max(0, max - 1)).trimEnd()}.` : s;
}
