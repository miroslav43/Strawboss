import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { DrizzleProvider } from '../database/drizzle.provider';

/**
 * Either the pooled connection or an open transaction — both expose `execute`.
 * Passing a `tx` in lets a caller run softDeleteByTripRequest + create inside a
 * single transaction (see CmrScansService), so the retire-then-insert is atomic
 * rather than two independent statements that can interleave.
 */
export type SqlExecutor = Pick<PostgresJsDatabase, 'execute'>;

// Project columns to camelCase — the API contract (@strawboss/types Document)
// and the admin UI expect camelCase; a raw SELECT * returns snake_case, which
// leaves fileUrl/documentType/etc. undefined on the client.
const DOCUMENT_COLUMNS = sql`
  id,
  trip_id          AS "tripId",
  trip_request_id  AS "tripRequestId",
  document_type    AS "documentType",
  status,
  title,
  file_url         AS "fileUrl",
  file_size_bytes  AS "fileSizeBytes",
  mime_type        AS "mimeType",
  metadata,
  generated_at     AS "generatedAt",
  sent_at          AS "sentAt",
  sent_to          AS "sentTo",
  created_at       AS "createdAt",
  updated_at       AS "updatedAt",
  deleted_at       AS "deletedAt",
  organization_id  AS "organizationId"
`;

/**
 * The LIST projection: identical to DOCUMENT_COLUMNS except that an inline
 * `data:` file is NOT returned (F52). Until the one-off migration
 * (scripts/remediation/2026-12-09/migrate-cmr-to-files.mjs) has run, ~90 CMR rows
 * still hold their whole PDF as a base64 data URL in `file_url`; returning it for
 * up to 1000 rows made `GET /documents` ~720 KB per response. Such a row comes
 * back with `fileUrl: null` here and is fetched by id (`GET /documents/:id`,
 * which still returns it) when someone actually opens it.
 *
 * DEPLOY ORDER: run the migration script `--apply` right after this backend is
 * up. The live admin-web (TripDetail) takes a trip's CMR from this list, so until
 * the legacy rows are moved to files its "Download CMR" button has no href for
 * those ~90 trips.
 */
const DOCUMENT_LIST_COLUMNS = sql`
  id,
  trip_id          AS "tripId",
  trip_request_id  AS "tripRequestId",
  document_type    AS "documentType",
  status,
  title,
  CASE WHEN file_url LIKE 'data:%' THEN NULL ELSE file_url END AS "fileUrl",
  file_size_bytes  AS "fileSizeBytes",
  mime_type        AS "mimeType",
  metadata,
  generated_at     AS "generatedAt",
  sent_at          AS "sentAt",
  sent_to          AS "sentTo",
  created_at       AS "createdAt",
  updated_at       AS "updatedAt",
  deleted_at       AS "deletedAt",
  organization_id  AS "organizationId"
`;

@Injectable()
export class DocumentsService {
  constructor(private readonly drizzleProvider: DrizzleProvider) {}

  async list(
    orgId: string | null,
    callerRole: string,
    filters?: { tripId?: string; tripRequestId?: string; documentType?: string },
  ) {
    const conditions: ReturnType<typeof sql>[] = [sql`deleted_at IS NULL`];

    // The unfiltered (cross-org) branch is gated on an explicit super_admin
    // role, never on `orgId` being null — an unauthenticated/anon identity
    // also produces a null orgId and must never see every org's documents.
    // A non-super_admin with no organization is refused outright (F27) rather
    // than silently matching `organization_id = NULL`.
    if (callerRole !== 'super_admin') {
      if (!orgId) throw new ForbiddenException('No organization');
      conditions.push(sql`organization_id = ${orgId}::uuid`);
    }
    if (filters?.tripId) {
      conditions.push(sql`trip_id = ${filters.tripId}`);
    }
    if (filters?.tripRequestId) {
      conditions.push(sql`trip_request_id = ${filters.tripRequestId}::uuid`);
    }
    if (filters?.documentType) {
      conditions.push(sql`document_type = ${filters.documentType}`);
    }

    const where = sql.join(conditions, sql` AND `);
    const result = await this.drizzleProvider.db.execute(
      sql`SELECT ${DOCUMENT_LIST_COLUMNS} FROM documents WHERE ${where} ORDER BY created_at DESC LIMIT 1000`,
    );
    return result;
  }

  async findById(id: string, orgId: string | null, callerRole: string) {
    const conditions: ReturnType<typeof sql>[] = [sql`id = ${id}`, sql`deleted_at IS NULL`];

    // Same rule as list(): only an explicit super_admin caller may skip the
    // org filter, and nobody else may arrive without one.
    if (callerRole !== 'super_admin') {
      if (!orgId) throw new ForbiddenException('No organization');
      conditions.push(sql`organization_id = ${orgId}::uuid`);
    }

    const where = sql.join(conditions, sql` AND `);
    const result = await this.drizzleProvider.db.execute(
      sql`SELECT ${DOCUMENT_COLUMNS} FROM documents WHERE ${where} LIMIT 1`,
    );
    const rows = result as unknown as Record<string, unknown>[];
    if (!rows.length) {
      throw new NotFoundException(`Document ${id} not found`);
    }
    return rows[0];
  }

  async create(
    orgId: string | null,
    data: {
      tripId?: string | null;
      tripRequestId?: string | null;
      documentType: string;
      title: string;
      status: string;
      fileUrl?: string | null;
      fileSizeBytes?: number | null;
      mimeType?: string | null;
      metadata?: Record<string, unknown> | null;
    },
    executor: SqlExecutor = this.drizzleProvider.db,
  ) {
    // RETURNING the camelCase projection (not `*`) so a caller can hand the row
    // straight back to the client without a re-read — the API contract and the
    // UploadUrlSigningInterceptor both key on the camelCase `fileUrl`.
    const result = await executor.execute(
      sql`INSERT INTO documents (
        trip_id, trip_request_id, document_type, title, status,
        file_url, file_size_bytes, mime_type, metadata, organization_id
      ) VALUES (
        ${data.tripId ?? null}, ${data.tripRequestId ?? null}, ${data.documentType}, ${data.title}, ${data.status},
        ${data.fileUrl ?? null}, ${data.fileSizeBytes ?? null}, ${data.mimeType ?? null},
        ${data.metadata ? JSON.stringify(data.metadata) : null}::jsonb,
        ${orgId ? sql`${orgId}::uuid` : sql`NULL`}
      ) RETURNING ${DOCUMENT_COLUMNS}`,
    );
    return result;
  }

  /**
   * Soft-delete every active document of a given type for a trip request.
   * Used to enforce "one aviz per request" — the previous aviz is retired
   * before a replacement is inserted, so listAvize() returns a single row.
   */
  async softDeleteByTripRequest(
    orgId: string | null,
    tripRequestId: string,
    documentType: string,
    executor: SqlExecutor = this.drizzleProvider.db,
  ) {
    const conditions: ReturnType<typeof sql>[] = [
      sql`trip_request_id = ${tripRequestId}::uuid`,
      sql`document_type = ${documentType}`,
      sql`deleted_at IS NULL`,
    ];
    if (orgId) {
      conditions.push(sql`organization_id = ${orgId}::uuid`);
    }
    const where = sql.join(conditions, sql` AND `);
    await executor.execute(
      sql`UPDATE documents SET deleted_at = NOW(), updated_at = NOW() WHERE ${where}`,
    );
  }

  /**
   * Replace THE active document of `documentType` on a trip request, atomically
   * (F153): retire the current one and insert the new one in ONE transaction,
   * serialized per (request, type) by an advisory lock.
   *
   * Two statements on the pool were two independent transactions, so a double
   * click (two concurrent regenerations) could leave TWO active rows, and a
   * failure between them left ZERO. Same pattern as CmrScansService.attachScan.
   * `executor` lets a caller that already owns a transaction join it (the advisory
   * lock is transaction-scoped either way).
   */
  async replaceForTripRequest(
    orgId: string,
    tripRequestId: string,
    documentType: string,
    data: Parameters<DocumentsService['create']>[1],
    executor?: SqlExecutor,
  ) {
    const run = async (tx: SqlExecutor) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext(${`documents:${tripRequestId}:${documentType}`}))`,
      );
      await this.softDeleteByTripRequest(orgId, tripRequestId, documentType, tx);
      return this.create(orgId, data, tx);
    };
    if (executor) return run(executor);
    return this.drizzleProvider.db.transaction(async (tx) => run(tx));
  }

  /** Record the stored size of a generated file (the list shows it as "KB"). */
  async setFileSize(id: string, orgId: string | null, sizeBytes: number) {
    const whereConditions: ReturnType<typeof sql>[] = [sql`id = ${id}`];
    if (orgId !== null) whereConditions.push(sql`organization_id = ${orgId}::uuid`);
    const where = sql.join(whereConditions, sql` AND `);
    await this.drizzleProvider.db.execute(
      sql`UPDATE documents SET file_size_bytes = ${sizeBytes} WHERE ${where}`,
    );
  }

  async updateStatus(id: string, orgId: string | null, status: string, fileUrl?: string | null) {
    const setClauses: ReturnType<typeof sql>[] = [sql`status = ${status}`, sql`updated_at = NOW()`];

    if (status === 'generated' || status === 'sent') {
      setClauses.push(sql`generated_at = NOW()`);
    }
    if (fileUrl !== undefined) {
      setClauses.push(sql`file_url = ${fileUrl}`);
    }

    const setClause = sql.join(setClauses, sql`, `);

    const whereConditions: ReturnType<typeof sql>[] = [sql`id = ${id}`];
    if (orgId !== null) whereConditions.push(sql`organization_id = ${orgId}::uuid`);
    const where = sql.join(whereConditions, sql` AND `);

    const result = await this.drizzleProvider.db.execute(
      sql`UPDATE documents SET ${setClause} WHERE ${where} RETURNING *`,
    );
    return result;
  }
}
