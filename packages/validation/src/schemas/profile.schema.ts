import { z } from 'zod';
import { SUPPORTED_LOCALES } from '@strawboss/types';
import { signatureUrlSchema } from '../helpers/signature-url.js';

/** Limba interfeței — stocată pe users.locale, controlează i18n în admin-web și pe telefon. */
export const updateProfileLocaleSchema = z.object({
  locale: z.enum(SUPPORTED_LOCALES),
});

export const updateProfileSchema = z.object({
  fullName: z.string().min(1).optional(),
  phone: z.string().nullable().optional(),
  locale: z.enum(SUPPORTED_LOCALES).optional(),
  notificationPrefs: z.record(z.boolean()).optional(),
  signatureSpecimenUrl: signatureUrlSchema.nullable().optional(),
});

/**
 * `POST /profile/change-password`.
 *
 * `newPassword` is a new PASSWORD (>= 8 chars) for an account that signs in with
 * one, but a new 4-digit PIN for an account that signs in with username + PIN
 * (its Auth password is `sb_<PIN>`). Which one applies depends on the account,
 * which only the server can establish — so this schema only rejects what is
 * wrong for both (shorter than a PIN, longer than bcrypt's 72 bytes) and the
 * service enforces the per-kind rule with an explicit error code
 * (`INVALID_PIN` / `PASSWORD_TOO_SHORT`).
 */
export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1),
  newPassword: z.string().min(4).max(72),
});

/** Plan C — heartbeat request takes no body. */
export const heartbeatRequestSchema = z.object({}).strict();
