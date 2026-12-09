#!/usr/bin/env node
// migrate-cmr-to-files.mjs  (F52)  — DRY-RUN BY DEFAULT.
//
// Before this remediation, every server-generated CMR was stored inline in
// `documents.file_url` as a `data:application/pdf;base64,...` URL (~100 KB each,
// ~90 rows). New CMRs are written as files under `<UPLOADS_ROOT>/cmr/` and the
// row keeps only `/api/v1/uploads/cmr/<id>.pdf` (documents/generated-pdf-store.ts).
// This script moves the EXISTING inline ones to the same layout, so the data
// URLs can stop travelling through GET /documents / GET /documents/:id.
//
// WHAT IT DOES, per row (document_type = 'cmr', file_url LIKE 'data:%'):
//   1. decodes the base64 payload and checks the `%PDF-` magic;
//   2. writes it atomically (temp file + rename) to <UPLOADS_ROOT>/cmr/<document id>.pdf
//      — the document id is the file name, so a re-run overwrites the SAME file
//      instead of orphaning a new one;
//   3. re-reads the file and checks size + magic;
//   4. only then UPDATEs the row (file_url, file_size_bytes), guarded by
//      `AND file_url LIKE 'data:%'` so it can never overwrite a row someone else
//      already migrated, or a regeneration that landed meanwhile.
//
// SAFE TO RE-RUN: rows already migrated no longer match the SELECT. Batched
// (--batch rows at a time, keyset on id) so it never holds the whole table in
// memory — a data URL row is ~140 KB of text. Nothing is deleted: the decoded PDF
// is byte-identical to the old data URL, so the old value is recoverable from the
// file if ever needed.
//
// RUN IT — right AFTER the backend carrying F52 is deployed (until then the old
// code would keep writing data URLs), and in the SAME maintenance window: from
// the moment the new backend is up, GET /documents answers `fileUrl: null` for
// every row this script has not moved yet, and the live admin-web's trip page
// (TripDetail, which takes the CMR from that list) then shows a "Download CMR"
// button with no href for those ~90 trips. Run it from the backend container (it has `postgres`,
// DATABASE_URL and the uploads volume; this scripts/ folder is not in the image):
//
//   docker cp scripts/remediation/2026-12-09/migrate-cmr-to-files.mjs <container>:/tmp/
//   docker exec -it <container> node /tmp/migrate-cmr-to-files.mjs            # dry-run
//   docker exec -it <container> node /tmp/migrate-cmr-to-files.mjs --apply    # for real
//
// Flags:  --apply        actually write files + update rows (default: dry-run)
//         --batch N      rows per round trip (default 10, max 50)
//         --limit N      stop after N rows (default: all)
//
// Env:    DATABASE_URL   (required)   UPLOADS_ROOT (default ./uploads)
//
// Run from the container's WORKDIR (/app/backend/service) so `postgres` resolves.
// NOT EXECUTED by the remediation agent.

import { createRequire } from 'node:module';
import { promises as fsp } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

const require = createRequire(path.join(process.cwd(), 'noop.js'));
const postgres = require('postgres');

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const opt = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? Number(argv[i + 1]) : fallback;
};

const APPLY = flag('--apply');
const BATCH = Math.min(Math.max(opt('--batch', 10), 1), 50);
const LIMIT = opt('--limit', Infinity);
const MAX_PDF_BYTES = 5 * 1024 * 1024; // same ceiling as generated-pdf-store.ts
const DATA_PREFIX = 'data:application/pdf;base64,';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is required');
  process.exit(2);
}
const uploadsRoot = process.env.UPLOADS_ROOT?.trim()
  ? process.env.UPLOADS_ROOT
  : path.resolve(process.cwd(), 'uploads');
const cmrDir = path.join(uploadsRoot, 'cmr');

const sql = postgres(process.env.DATABASE_URL, { max: 1, prepare: false });

const stats = { seen: 0, migrated: 0, skipped: 0, failed: 0, bytes: 0 };

async function migrateOne(row) {
  const id = String(row.id);
  if (!UUID_RE.test(id)) throw new Error('document id is not a UUID');
  if (!row.file_url.startsWith(DATA_PREFIX)) throw new Error('not a base64 PDF data URL');

  const buffer = Buffer.from(row.file_url.slice(DATA_PREFIX.length), 'base64');
  if (buffer.length === 0 || buffer.length > MAX_PDF_BYTES) {
    throw new Error(`unacceptable decoded size (${buffer.length} bytes)`);
  }
  if (buffer.subarray(0, 5).toString('latin1') !== '%PDF-') throw new Error('payload is not a PDF');

  const key = `cmr/${id.toLowerCase()}.pdf`;
  const absolute = path.join(uploadsRoot, key);

  if (!APPLY) return { key, size: buffer.length };

  await fsp.mkdir(cmrDir, { recursive: true });
  const tmp = `${absolute}.${randomUUID()}.tmp`;
  try {
    await fsp.writeFile(tmp, buffer);
    await fsp.rename(tmp, absolute);
  } catch (err) {
    await fsp.unlink(tmp).catch(() => {});
    throw err;
  }

  // Read it back BEFORE touching the row: a row must never point at a file that
  // is not there or not the same size.
  const back = await fsp.readFile(absolute);
  if (back.length !== buffer.length || back.subarray(0, 5).toString('latin1') !== '%PDF-') {
    throw new Error('file verification after write failed');
  }

  const updated = await sql`
    UPDATE documents
       SET file_url = ${`/api/v1/uploads/${key}`},
           file_size_bytes = ${buffer.length},
           updated_at = NOW()
     WHERE id = ${id}::uuid
       AND file_url LIKE 'data:%'
    RETURNING id`;
  if (updated.length === 0) {
    // Changed under us (migrated by a previous run, or regenerated). The file we
    // wrote is the same bytes under the same name, so leaving it is harmless.
    return { key, size: buffer.length, skippedRow: true };
  }
  return { key, size: buffer.length };
}

async function main() {
  console.log(
    `[migrate-cmr-to-files] ${APPLY ? 'APPLY' : 'DRY-RUN'}  uploads=${uploadsRoot}  batch=${BATCH}  limit=${LIMIT}`,
  );

  let cursor = '00000000-0000-0000-0000-000000000000';
  for (;;) {
    if (stats.seen >= LIMIT) break;
    const take = Math.min(BATCH, LIMIT - stats.seen);
    const rows = await sql`
      SELECT id, file_url
        FROM documents
       WHERE document_type = 'cmr'
         AND file_url LIKE 'data:%'
         AND id > ${cursor}::uuid
       ORDER BY id
       LIMIT ${take}`;
    if (rows.length === 0) break;

    for (const row of rows) {
      cursor = String(row.id);
      stats.seen += 1;
      try {
        const r = await migrateOne(row);
        if (r.skippedRow) {
          stats.skipped += 1;
          console.log(`  skip   ${row.id}  (row changed meanwhile; file ${r.key} left in place)`);
        } else {
          stats.migrated += 1;
          stats.bytes += r.size;
          console.log(`  ${APPLY ? 'moved ' : 'would '} ${row.id}  ->  ${r.key}  (${r.size} B)`);
        }
      } catch (err) {
        stats.failed += 1;
        console.error(`  FAILED ${row.id}: ${err instanceof Error ? err.message : err}`);
      }
    }
  }

  console.log(
    `[migrate-cmr-to-files] done: seen=${stats.seen} ${APPLY ? 'migrated' : 'would-migrate'}=${stats.migrated} ` +
      `skipped=${stats.skipped} failed=${stats.failed} bytes=${stats.bytes}`,
  );
  if (!APPLY) console.log('Dry-run only. Re-run with --apply to write files and update rows.');
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => sql.end({ timeout: 5 }));
