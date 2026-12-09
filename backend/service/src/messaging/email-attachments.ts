import { promises as fsp } from 'node:fs';
import * as path from 'node:path';
import type { ConfigService } from '@nestjs/config';
import { MessageKind } from '@strawboss/types';
import { resolveUploadsRoot } from '../uploads/uploads.service';
import type { EmailAttachment } from './messaging.tokens';

/**
 * Rebuild the attachment of an email that is being RETRIED from the /messages monitor
 * (F109).
 *
 * The outbox deliberately stores no attachment bytes (a base64 PDF per row would bloat
 * the table), so a manual retry used to re-POST subject/html/text only — the recipient
 * got the "(the PDF is also attached)" email WITHOUT the PDF, and the monitor still
 * showed a green `sent`.
 *
 * Only `aviz_uploaded` carries an attachment today (the uploaded aviz PDF). Its plain-text
 * body always embeds the signed download link, whose path is
 * `/api/v1/uploads/avize/<uuid>.pdf` — that is enough to find the very same file again on
 * the shared uploads volume. The path is matched against a strict UUID pattern (no
 * traversal possible) before it touches the filesystem.
 *
 * Result:
 *  - `{ required: false }`            the kind has no attachment — retry as before;
 *  - `{ required: true, attachments }` the PDF was found and is re-attached;
 *  - `{ required: true, attachments: undefined }` the kind needs an attachment but the
 *    file can no longer be read (deleted / replaced / unparseable body) — the caller must
 *    REFUSE the retry rather than send an incomplete email.
 */
const AVIZ_PATH_RE =
  /\/api\/v1\/uploads\/(avize\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.pdf)/i;

export interface RetryAttachmentResult {
  required: boolean;
  attachments?: EmailAttachment[];
}

export async function loadRetryAttachments(
  config: ConfigService,
  kind: string,
  body: string,
  html?: string | null,
): Promise<RetryAttachmentResult> {
  if (kind !== MessageKind.aviz_uploaded) return { required: false };

  const m = AVIZ_PATH_RE.exec(body) ?? (html ? AVIZ_PATH_RE.exec(html) : null);
  if (!m) return { required: true };

  try {
    const abs = path.join(resolveUploadsRoot(config), m[1]);
    const content = (await fsp.readFile(abs)).toString('base64');
    const id = m[1].slice('avize/'.length, -'.pdf'.length).slice(0, 8);
    return {
      required: true,
      attachments: [{ filename: `aviz-${id}.pdf`, content, contentType: 'application/pdf' }],
    };
  } catch {
    return { required: true };
  }
}

/** Message shown to the operator when an attachment-bearing email cannot be retried. */
export const RETRY_ATTACHMENT_MISSING =
  'Atașamentul PDF al acestui email nu mai poate fi reconstruit (fișierul a fost înlocuit sau șters). ' +
  'Retrimiteți avizul din cererea de transport.';
