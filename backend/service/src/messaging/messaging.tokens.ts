import type { MessageKind } from '@strawboss/types';

/** DI token for the (unwired) outbound messaging service. */
export const MESSAGING_SERVICE = Symbol('MESSAGING_SERVICE');

/**
 * Error text stored on an outbox row whose recipient number cannot be normalized
 * (`normalizeRoPhone` from @strawboss/validation returned null). Shown verbatim in the
 * /messages monitor.
 */
export const INVALID_PHONE_ERROR = 'Număr de telefon invalid';

/** A file attached to an outbound email (Resend format: base64 content). */
export interface EmailAttachment {
  filename: string;
  /** Base64-encoded file bytes. */
  content: string;
  /** Optional MIME type (e.g. 'application/pdf'); Resend infers from filename if absent. */
  contentType?: string;
}

/**
 * Delivery outcome of one send (F143). Until now `sendEmail`/`sendSms` returned `void`,
 * so a caller could not tell "handed to Resend / queued for the gateway" from "dropped"
 * and e.g. the meteo notifier stamped `notified_at` on an email that had failed.
 *
 *  - email: `ok` = Resend accepted it (`status = 'sent'`); `ok: false` = the outbox row
 *    is `failed` and `error` says why.
 *  - sms:   `ok` = the row is `pending` for the gateway (delivery is confirmed later by
 *    the gateway's report); `ok: false` = the row is already `failed` (feature off,
 *    invalid number).
 *  - `skipped` = an earlier attempt of the same job already handled this recipient.
 */
export interface MessageSendResult {
  ok: boolean;
  /** outbound_messages.id of the row this send wrote (absent when `skipped`). */
  id?: string;
  error?: string;
  skipped?: boolean;
}

export interface SendEmailParams {
  to: string;
  subject: string;
  body: string;
  /** Optional rich HTML body; falls back to `body` (plain text) when absent. */
  html?: string;
  /**
   * Optional file attachments (e.g. the aviz PDF). Not persisted to the outbox — a manual
   * retry from /messages rebuilds them from the stored file (see email-attachments.ts).
   */
  attachments?: EmailAttachment[];
  kind: MessageKind;
  /**
   * Context for the send. Well-known keys: `orgId` / `organizationId` (feature gate +
   * outbox scoping — a missing org makes the gate fail OPEN), `requestId` /
   * `tripRequestId` (outbox link), and `dedupeSince` (epoch ms): when present, a
   * recipient that already has a non-failed row for the same request/kind/address
   * created at or after that instant is skipped. A retried BullMQ job passes its own
   * enqueue time so attempt 2 does not re-send what attempt 1 already delivered.
   */
  metadata?: Record<string, unknown>;
}

export interface SendSmsParams {
  to: string;
  body: string;
  kind: MessageKind;
  metadata?: Record<string, unknown>;
}

/**
 * Outbound email/SMS contract for the auxiliary-truck flow.
 *
 * Intentionally UNWIRED — the default binding is StubMessagingService, which
 * only logs. A real provider (homemade or third-party) is dropped in later by
 * binding a different implementation to MESSAGING_SERVICE; no call site changes.
 */
export interface IMessagingService {
  sendEmail(params: SendEmailParams): Promise<MessageSendResult>;
  sendSms(params: SendSmsParams): Promise<MessageSendResult>;
}
