import { Injectable, ForbiddenException } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { DrizzleProvider } from '../database/drizzle.provider';
import { ParcelsService } from '../parcels/parcels.service';

@Injectable()
export class ParcelDailyStatusService {
  constructor(
    private readonly drizzleProvider: DrizzleProvider,
    private readonly parcelsService: ParcelsService,
  ) {}

  async listByDate(date: string, orgId: string | null) {
    // `orgId` is null ONLY for a super_admin (the controller resolves it with
    // scopeOrgId, which refuses every other caller without an organization).
    const conditions: ReturnType<typeof sql>[] = [
      sql`pds.status_date = ${date}::date`,
      // Retired rows (see removeForDate) are not part of the plan any more.
      sql`pds.deleted_at IS NULL`,
    ];
    if (orgId !== null) conditions.push(sql`p.organization_id = ${orgId}::uuid`);
    const where = sql.join(conditions, sql` AND `);

    const result = await this.drizzleProvider.db.execute(
      sql`SELECT
        pds.id,
        pds.parcel_id as "parcelId",
        pds.status_date as "statusDate",
        pds.is_done as "isDone",
        pds.notes,
        pds.created_at as "createdAt",
        pds.updated_at as "updatedAt"
      FROM parcel_daily_status pds
      JOIN parcels p ON p.id = pds.parcel_id AND p.deleted_at IS NULL
      WHERE ${where}
      ORDER BY pds.parcel_id
      LIMIT 5000`,
    );
    return result;
  }

  async upsert(
    orgId: string,
    dto: {
      parcelId: string;
      statusDate: string;
      isDone: boolean;
      notes?: string | null;
    },
  ) {
    // Verify parcel org ownership (always — `orgId` is a plain string here).
    const parcelCheck = (await this.drizzleProvider.db.execute(sql`
      SELECT id FROM parcels
      WHERE id = ${dto.parcelId}::uuid
        AND organization_id = ${orgId}::uuid
        AND deleted_at IS NULL
      LIMIT 1
    `)) as unknown as { id: string }[];
    if (!parcelCheck.length) {
      throw new ForbiddenException('Parcel not found in your organization');
    }

    const result = await this.drizzleProvider.db.execute(
      sql`INSERT INTO parcel_daily_status (parcel_id, status_date, is_done, notes)
          VALUES (${dto.parcelId}, ${dto.statusDate}, ${dto.isDone}, ${dto.notes ?? null})
          ON CONFLICT (parcel_id, status_date)
          DO UPDATE SET
            is_done = ${dto.isDone},
            notes = ${dto.notes ?? null},
            -- A row retired by removeForDate comes back to life when the day is
            -- planned again (the unique key still holds the tombstone).
            deleted_at = NULL,
            updated_at = NOW()
          RETURNING
            id,
            parcel_id as "parcelId",
            status_date as "statusDate",
            is_done as "isDone",
            notes,
            created_at as "createdAt",
            updated_at as "updatedAt"`,
    );

    await this.parcelsService.applyHarvestStatusFromDailyPlan(
      dto.parcelId,
      dto.isDone,
      orgId,
    );

    return result;
  }

  /**
   * Remove the planning row for a parcel on a date (clears empty "stuck" parcel
   * shells).
   *
   * Soft delete (F146): the row is retired, not erased — `deleted_at` is stamped
   * and `is_done` is reset to false, so a "done" flag on a retired row can never
   * be read as the latest state by the carry-forward lookup in
   * TaskAssignmentsService. A later `upsert` for the same day revives it.
   * Idempotent: retiring an already-retired (or absent) row is a no-op.
   */
  async removeForDate(parcelId: string, statusDate: string, orgId: string) {
    const parcelCheck = (await this.drizzleProvider.db.execute(sql`
      SELECT id FROM parcels
      WHERE id = ${parcelId}::uuid
        AND organization_id = ${orgId}::uuid
        AND deleted_at IS NULL
      LIMIT 1
    `)) as unknown as { id: string }[];
    if (!parcelCheck.length) {
      throw new ForbiddenException('Parcel not found in your organization');
    }
    await this.drizzleProvider.db.execute(
      sql`UPDATE parcel_daily_status
             SET deleted_at = NOW(), is_done = false, updated_at = NOW()
           WHERE parcel_id = ${parcelId}::uuid
             AND status_date = ${statusDate}::date
             AND deleted_at IS NULL`,
    );
  }
}
