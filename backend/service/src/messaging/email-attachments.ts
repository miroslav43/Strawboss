import { promises as fsp } from 'node:fs';
import * as path from 'node:path';
import type { ConfigService } from '@nestjs/config';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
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
 * Only `aviz_uploaded` carries an attachment today (the uploaded aviz PDF). The file is
 * found from the outbox row's OWN linkage — `outbound_messages.trip_request_id` -> the
 * request's active aviz document (`documents.document_type = 'delivery_note'`) — scoped
 * to the row's `organization_id`. It is NEVER taken from the message body/html: those
 * are free text, and a path parsed out of them could point at another tenant's file.
 * The stored `file_url` is matched against a strict `avize/<uuid>.pdf` pattern (no
 * traversal possible) before it touches the filesystem.
 *
 * The body is consulted only to REFUSE: if it links a different aviz than the current
 * one (the aviz was replaced after this email went out), re-sending would pair an old
 * link with a new PDF, so the retry is refused instead.
 *
 * Result:
 *  - `{ required: false }`            the kind has no attachment — retry as before;
 *  - `{ required: true, attachments }` the PDF was found and is re-attached;
 *  - `{ required: true, attachments: undefined }` the kind needs an attachment but the
 *    file cannot be resolved (no org / no request / aviz deleted or replaced / file gone)
 *    — the caller must REFUSE the retry rather than send an incomplete email.
 */
const AVIZ_FILE_URL_RE =
  /^\/api\/v1\/uploads\/(avize\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.pdf)$/i;
/** Any aviz path mentioned in a body — used only for the "replaced since" refusal. */
const AVIZ_PATH_IN_TEXT_RE =
  /\/api\/v1\/uploads\/(avize\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.pdf)/gi;

export interface RetryAttachmentResult {
  required: boolean;
  attachments?: EmailAttachment[];
}

/** The outbox columns the rebuild needs. */
export interface RetryAttachmentRow {
  kind: string;
  organizationId: string | null;
  tripRequestId: string | null;
  body: string;
  html?: string | null;
}

function mentionedAvizKeys(text: string | null | undefined): string[] {
  if (!text) return [];
  return [...text.matchAll(AVIZ_PATH_IN_TEXT_RE)].map((m) => m[1].toLowerCase());
}

export async function loadRetryAttachments(
  config: ConfigService,
  db: Pick<PostgresJsDatabase, 'execute'>,
  row: RetryAttachmentRow,
): Promise<RetryAttachmentResult> {
  if (row.kind !== MessageKind.aviz_uploaded) return { required: false };
  if (!row.organizationId || !row.tripRequestId) return { required: true };

  try {
    const docs = (await db.execute(
      sql`SELECT d.file_url
          FROM documents d
          JOIN trip_requests tr
            ON tr.id = d.trip_request_id
           AND tr.organization_id = ${row.organizationId}::uuid
          WHERE d.trip_request_id = ${row.tripRequestId}::uuid
            AND d.organization_id = ${row.organizationId}::uuid
            AND d.document_type = 'delivery_note'
            AND d.deleted_at IS NULL
          ORDER BY d.created_at DESC
          LIMIT 1`,
    )) as unknown as { file_url: string | null }[];
    const fileUrl = docs[0]?.file_url ?? '';
    const m = AVIZ_FILE_URL_RE.exec(fileUrl);
    if (!m) return { required: true };
    const key = m[1];

    const mentioned = [...mentionedAvizKeys(row.body), ...mentionedAvizKeys(row.html)];
    if (mentioned.length > 0 && !mentioned.includes(key.toLowerCase())) {
      return { required: true };
    }

    const abs = path.join(resolveUploadsRoot(config), key);
    const content = (await fsp.readFile(abs)).toString('base64');
    const id = key.slice('avize/'.length, -'.pdf'.length).slice(0, 8);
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
