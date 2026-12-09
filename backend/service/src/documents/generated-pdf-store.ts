import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { promises as fsp } from 'node:fs';
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { resolveUploadsRoot } from '../uploads/uploads.service';

/** Generated PDFs are one or two pages; a CMR is ~100-150 KB. 5 MB is generous. */
const GENERATED_PDF_MAX_BYTES = 5 * 1024 * 1024;
const PDF_MAGIC = '%PDF-';

/** The stored description of a generated PDF — what `documents` rows keep. */
export interface StoredPdf {
  /** Signed-route URL (`/api/v1/uploads/...`), signed on egress by the interceptor. */
  url: string;
  /** Storage key relative to the uploads root. */
  key: string;
  sizeBytes: number;
}

/**
 * Where SERVER-GENERATED CMR PDFs live (F52).
 *
 * They used to be stored as `data:application/pdf;base64,...` in
 * `documents.file_url`, and `GET /documents` returned the column for up to 1000
 * rows: ~720 KB per response, ~121 MB over the audit period, and growing with
 * every CMR. Files go under `uploads/cmr/`, served by the same signed static
 * route as avize / scanned CMRs / comenzi, so the row only keeps the short path.
 *
 * Deliberately a small writer of its own rather than a method on UploadsService
 * (which belongs to another package of this remediation): a rendered PDF is a
 * `Buffer`, not an upload stream, so there is no multipart limit to enforce —
 * only the `%PDF-` magic and a sanity cap. The write is atomic (temp file in the
 * same directory + rename), so a reader — or a crash — never sees a half-written
 * PDF at its final name.
 */
@Injectable()
export class GeneratedPdfStore {
  private readonly uploadsRoot: string;

  constructor(configService: ConfigService) {
    this.uploadsRoot = resolveUploadsRoot(configService);
  }

  /**
   * @param subdir storage folder under the uploads root (`cmr`)
   * @param basename a UUID to pin the file name (so regenerating a document
   *   overwrites its own file); anything else is replaced by a random UUID.
   */
  async savePdf(buffer: Buffer, subdir: 'cmr', basename?: string): Promise<StoredPdf> {
    if (buffer.length === 0 || buffer.length > GENERATED_PDF_MAX_BYTES) {
      throw new Error(`Generated PDF has an unacceptable size (${buffer.length} bytes)`);
    }
    if (buffer.subarray(0, PDF_MAGIC.length).toString('latin1') !== PDF_MAGIC) {
      throw new Error('Generated file is not a PDF');
    }

    const dir = path.join(this.uploadsRoot, subdir);
    await fsp.mkdir(dir, { recursive: true });

    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const safeBase = basename && uuidRe.test(basename) ? basename.toLowerCase() : randomUUID();
    const key = `${subdir}/${safeBase}.pdf`;
    const absolute = path.join(this.uploadsRoot, key);
    const tmp = `${absolute}.${randomUUID()}.tmp`;

    try {
      await fsp.writeFile(tmp, buffer);
      await fsp.rename(tmp, absolute);
    } catch (err) {
      await fsp.unlink(tmp).catch(() => {
        /* already gone */
      });
      throw err;
    }

    return { url: `/api/v1/uploads/${key}`, key, sizeBytes: buffer.length };
  }
}
