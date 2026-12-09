import { ForbiddenException, Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { DrizzleProvider } from '../database/drizzle.provider';
import { tsWindowClause } from '../common/season-range';
import { todayInRomania } from '../common/date';
import {
  lossPercentage,
  parcelDeliveredBales,
  parcelLoadedBales,
  parcelProducedBales,
  romaniaDay,
} from '../common/bale-flow-sql';
import type {
  DashboardOverview,
  ProductionReport,
  CostReport,
  AntiFraudReport,
} from '@strawboss/types';

interface DashboardDateRange {
  dateFrom?: string;
  dateTo?: string;
}

@Injectable()
export class DashboardService {
  constructor(private readonly drizzleProvider: DrizzleProvider) {}

  /**
   * Filter logged_at on fuel_logs / consumable_logs.
   *
   * This used to append a literal `T00:00:00.000Z` / `T23:59:59.999Z` to the
   * bare day, i.e. anchor a Romanian operational day to UTC — so a refuel at
   * 01:00 on the 1st was billed to the previous month and one at 23:30 on the
   * last day vanished from both. The shared helper converts through
   * Europe/Bucharest and follows DST.
   */
  private loggedAtFilter(range: DashboardDateRange | undefined, alias: 'fl' | 'cl') {
    return tsWindowClause(sql`${sql.raw(alias)}.logged_at`, range);
  }

  /**
   * The unfiltered (cross-org) branch is gated on an explicit super_admin
   * role, never on `orgId` being null — an unauthenticated/anon identity
   * also produces a null orgId and must never see every org's analytics.
   *
   * A non-super_admin with NO organization is an error (F27), not an empty
   * result: `organization_id = NULL::uuid` happened to match nothing, which is
   * correct only by accident and turns a mis-provisioned account into a silent
   * blank dashboard instead of a visible refusal.
   */
  private orgFilter(orgId: string | null, callerRole: string) {
    if (callerRole === 'super_admin') return sql``;
    if (!orgId) throw new ForbiddenException('No organization');
    return sql` AND organization_id = ${orgId}::uuid`;
  }

  /**
   * @param range the season window. ONLY `pending_alerts` takes it — an
   *   unacknowledged flag from a closed season would otherwise ring the bell
   *   forever, and `alerts` is the one transactional table with no `deleted_at`
   *   to clear it.
   *
   *   Everything else here is deliberately unwindowed. `active_trips` counts
   *   what is moving right now, and a trip that crossed the New Year is still
   *   moving — filtering it on `created_at` would hide a truck in transit just
   *   because it set off in the previous season. The four "today" counters are
   *   bounded to today by definition.
   */
  async getOverview(
    orgId: string | null,
    callerRole: string,
    range?: DashboardDateRange,
  ): Promise<DashboardOverview> {
    const orgFilter = this.orgFilter(orgId, callerRole);
    const alertsWin = tsWindowClause(sql`created_at`, range);
    // "Today" is today IN ROMANIA, from midnight Bucharest time. `CURRENT_DATE`
    // is the database session's day (UTC), so for the first 2-3 hours of every
    // local day every "today" counter on this card was still counting yesterday
    // (F144). The window helper anchors the bare day through Europe/Bucharest.
    const today = { dateFrom: todayInRomania() };
    const createdToday = tsWindowClause(sql`created_at`, today);
    const completedToday = tsWindowClause(sql`completed_at`, today);

    const result = await this.drizzleProvider.db.execute(sql`
      SELECT
        (SELECT COUNT(*)::int FROM trips
         WHERE status IN ('loading', 'loaded', 'in_transit', 'arrived', 'delivering')
           AND deleted_at IS NULL ${orgFilter}
        ) AS active_trips,
        (SELECT COALESCE(SUM(bale_count), 0)::int FROM bale_productions
         WHERE deleted_at IS NULL ${createdToday} ${orgFilter}
        ) AS bales_today,
        (SELECT COUNT(*)::int FROM machines
         WHERE is_active = true AND deleted_at IS NULL ${orgFilter}
        ) AS active_machines,
        (SELECT COUNT(*)::int FROM alerts
         WHERE is_acknowledged = false ${orgFilter}${alertsWin}
        ) AS pending_alerts,
        (SELECT COUNT(*)::int FROM trips
         WHERE deleted_at IS NULL ${createdToday} ${orgFilter}
        ) AS trips_today,
        (SELECT COUNT(*)::int FROM trips
         WHERE status = 'completed'
           AND deleted_at IS NULL ${completedToday} ${orgFilter}
        ) AS trips_completed
    `);

    const rows = result as unknown as Record<string, unknown>[];
    const row = rows[0] ?? {};

    return {
      activeTrips: (row.active_trips as number) ?? 0,
      balesToday: (row.bales_today as number) ?? 0,
      activeMachines: (row.active_machines as number) ?? 0,
      pendingAlerts: (row.pending_alerts as number) ?? 0,
      tripsToday: (row.trips_today as number) ?? 0,
      tripsCompleted: (row.trips_completed as number) ?? 0,
    };
  }

  async getProduction(
    orgId: string | null,
    callerRole: string,
    range?: DashboardDateRange,
  ): Promise<ProductionReport[]> {
    // produced / loaded / delivered are the ONE shared definition (F47,
    // common/bale-flow-sql.ts) that the farm report and the hourly reconciliation
    // read too: loaded = bale_loads.parcel_id, delivered = the sound count at the
    // delivery instant, and ALL THREE bounded by the same window. (The range used
    // to be applied to `produced` ONLY, so every loss percentage shown for a
    // bounded range was a windowed numerator over a lifetime denominator —
    // routinely a negative loss, i.e. more bales loaded than grown.)
    const orgFilter = this.orgFilter(orgId, callerRole);

    const result = await this.drizzleProvider.db.execute(sql`
      SELECT
        p.id AS parcel_id,
        p.name AS parcel_name,
        ${parcelProducedBales(sql`p.id`, range)} AS produced,
        ${parcelLoadedBales(sql`p.id`, range)} AS loaded,
        ${parcelDeliveredBales(sql`p.id`, range)} AS delivered
      FROM parcels p
      WHERE p.deleted_at IS NULL ${orgFilter}
      ORDER BY p.name
      LIMIT 5000
    `);

    const rows = result as unknown as Record<string, unknown>[];
    return rows.map((row) => {
      const produced = (row.produced as number) ?? 0;
      const delivered = (row.delivered as number) ?? 0;

      return {
        parcelId: row.parcel_id as string,
        parcelName: row.parcel_name as string,
        produced,
        loaded: (row.loaded as number) ?? 0,
        delivered,
        lossPercentage: lossPercentage(produced, delivered),
      };
    });
  }

  async getCosts(
    orgId: string | null,
    callerRole: string,
    range?: DashboardDateRange,
  ): Promise<CostReport[]> {
    const fuelMachineDates = this.loggedAtFilter(range, 'fl');
    const consMachineDates = this.loggedAtFilter(range, 'cl');
    const fuelParcelDates = this.loggedAtFilter(range, 'fl');
    const consParcelDates = this.loggedAtFilter(range, 'cl');
    const orgFilter = this.orgFilter(orgId, callerRole);

    // Costs by machine (machines has no 'name' column — build display name from available fields)
    const machineResult = await this.drizzleProvider.db.execute(sql`
      SELECT
        m.id AS entity_id,
        COALESCE(m.internal_code, m.registration_plate, m.make || ' ' || m.model, 'Machine') AS entity_name,
        'machine' AS entity_type,
        COALESCE((
          SELECT SUM(
            COALESCE(
              fl.total_cost,
              fl.quantity_liters * COALESCE(fl.unit_price, 0),
              0
            )
          )::numeric
          FROM fuel_logs fl
          WHERE fl.machine_id = m.id AND fl.deleted_at IS NULL
            ${fuelMachineDates}
        ), 0) AS fuel_cost,
        COALESCE((
          SELECT SUM(
            COALESCE(
              cl.total_cost,
              cl.quantity * COALESCE(cl.unit_price, 0),
              0
            )
          )::numeric
          FROM consumable_logs cl
          WHERE cl.machine_id = m.id AND cl.deleted_at IS NULL
            ${consMachineDates}
        ), 0) AS consumable_cost
      FROM machines m
      WHERE m.deleted_at IS NULL ${orgFilter}
      ORDER BY entity_name
      LIMIT 5000
    `);

    const machineRows = machineResult as unknown as Record<string, unknown>[];

    // Costs by parcel (F46).
    //
    // Each fuel / consumable log is attributed to AT MOST ONE parcel: the source
    // parcel of the trip the truck was on at the moment it was logged (the trip
    // that started loading/departing most recently before `logged_at` and had not
    // yet ended). This used to be `fuel_logs fl JOIN trips t ON t.truck_id =
    // fl.machine_id WHERE t.source_parcel_id = p.id`, a cartesian product: a log
    // of 100 for a truck that made 12 trips from one parcel was summed 12 times,
    // and the "by parcel" rows contradicted the "by machine" rows of the same
    // report. A log made while no trip was running belongs to no parcel and is
    // simply not part of this breakdown (it still counts in the machine rows).
    //
    // The attribution is computed ONCE per log in a CTE, then summed per parcel.
    const attributedParcel = (machineCol: ReturnType<typeof sql>, atCol: ReturnType<typeof sql>) =>
      sql`(
        SELECT t.source_parcel_id
          FROM trips t
         WHERE t.truck_id = ${machineCol}
           AND t.deleted_at IS NULL
           AND t.source_parcel_id IS NOT NULL
           AND COALESCE(t.loading_started_at, t.departure_at) IS NOT NULL
           AND COALESCE(t.loading_started_at, t.departure_at) <= ${atCol}
           AND ${atCol} <= COALESCE(t.completed_at, t.delivered_at, t.arrival_at, NOW())
         ORDER BY COALESCE(t.loading_started_at, t.departure_at) DESC
         LIMIT 1
      )`;
    // Only logs of this org's machines are attributed at all (bounds the CTE).
    const machineScope = (machineCol: ReturnType<typeof sql>) =>
      sql`${machineCol} IN (SELECT m.id FROM machines m WHERE m.deleted_at IS NULL ${orgFilter})`;

    const parcelResult = await this.drizzleProvider.db.execute(sql`
      WITH fuel_attr AS (
        SELECT ${attributedParcel(sql`fl.machine_id`, sql`fl.logged_at`)} AS parcel_id,
               COALESCE(fl.total_cost, fl.quantity_liters * COALESCE(fl.unit_price, 0), 0)::numeric AS cost
          FROM fuel_logs fl
         WHERE fl.deleted_at IS NULL
           AND ${machineScope(sql`fl.machine_id`)}
           ${fuelParcelDates}
      ),
      cons_attr AS (
        SELECT ${attributedParcel(sql`cl.machine_id`, sql`cl.logged_at`)} AS parcel_id,
               COALESCE(cl.total_cost, cl.quantity * COALESCE(cl.unit_price, 0), 0)::numeric AS cost
          FROM consumable_logs cl
         WHERE cl.deleted_at IS NULL
           AND ${machineScope(sql`cl.machine_id`)}
           ${consParcelDates}
      )
      SELECT
        p.id AS entity_id,
        p.name AS entity_name,
        'parcel' AS entity_type,
        COALESCE((SELECT SUM(f.cost) FROM fuel_attr f WHERE f.parcel_id = p.id), 0) AS fuel_cost,
        COALESCE((SELECT SUM(c.cost) FROM cons_attr c WHERE c.parcel_id = p.id), 0) AS consumable_cost
      FROM parcels p
      WHERE p.deleted_at IS NULL ${orgFilter}
      ORDER BY p.name
      LIMIT 5000
    `);

    const parcelRows = parcelResult as unknown as Record<string, unknown>[];

    const allRows = [...machineRows, ...parcelRows];
    return allRows.map((row) => {
      const fuelCost = Number(row.fuel_cost) || 0;
      const consumableCost = Number(row.consumable_cost) || 0;
      return {
        entityId: row.entity_id as string,
        entityName: row.entity_name as string,
        entityType: row.entity_type as 'parcel' | 'machine',
        fuelCost,
        consumableCost,
        totalCost: fuelCost + consumableCost,
      };
    });
  }

  async getTrending(orgId: string | null, callerRole: string) {
    const orgFilter = this.orgFilter(orgId, callerRole);
    // The seven days ending TODAY IN ROMANIA, and each completion filed under
    // its day in Bucharest (F144) — `CURRENT_DATE` / `completed_at::date` are the
    // session's (UTC) days.
    const today = todayInRomania();

    const result = await this.drizzleProvider.db.execute(sql`
      WITH dates AS (
        SELECT generate_series(
          ${today}::date - 6,
          ${today}::date,
          '1 day'
        )::date AS d
      )
      SELECT
        dates.d AS "date",
        COALESCE(SUM(bp.bale_count), 0)::int AS "bales",
        COALESCE((
          SELECT COUNT(*)::int FROM trips t
          WHERE ${romaniaDay(sql`t.completed_at`)} = dates.d
            AND t.status IN ('delivered', 'completed')
            AND t.deleted_at IS NULL ${orgFilter}
        ), 0) AS "tripsCompleted"
      FROM dates
      LEFT JOIN bale_productions bp
        ON bp.production_date = dates.d AND bp.deleted_at IS NULL ${orgFilter}
      GROUP BY dates.d
      ORDER BY dates.d ASC
    `);
    return result;
  }

  async getAntiFraud(
    orgId: string | null,
    callerRole: string,
    range?: DashboardDateRange,
  ): Promise<AntiFraudReport> {
    const orgFilter = this.orgFilter(orgId, callerRole);
    // `alerts` is the one transactional table with no `deleted_at`, and these
    // counts were unbounded, so a fraud flag raised in 2026 stayed on the 2027
    // dashboard forever. Windowed on when the alert was raised.
    const win = tsWindowClause(sql`created_at`, range);

    const result = await this.drizzleProvider.db.execute(sql`
      SELECT
        (SELECT COUNT(*)::int FROM alerts
         WHERE category = 'fraud' ${orgFilter}${win}
        ) AS flagged_trips,
        (SELECT COUNT(*)::int FROM alerts
         WHERE title LIKE '%Fuel%' ${orgFilter}${win}
        ) AS fuel_anomalies,
        (SELECT COUNT(*)::int FROM alerts
         WHERE title LIKE '%timing%' ${orgFilter}${win}
        ) AS timing_anomalies
    `);

    const rows = result as unknown as Record<string, unknown>[];
    const row = rows[0] ?? {};

    // Fetch recent alerts
    const alertsResult = await this.drizzleProvider.db.execute(
      sql`SELECT * FROM alerts
          WHERE category IN ('fraud', 'anomaly') ${orgFilter}${win}
          ORDER BY created_at DESC
          LIMIT 20`,
    );
    const recentAlerts = alertsResult as unknown as Record<string, unknown>[];

    return {
      flaggedTrips: (row.flagged_trips as number) ?? 0,
      fuelAnomalies: (row.fuel_anomalies as number) ?? 0,
      timingAnomalies: (row.timing_anomalies as number) ?? 0,
      recentAlerts: recentAlerts as unknown as AntiFraudReport['recentAlerts'],
    };
  }
}
