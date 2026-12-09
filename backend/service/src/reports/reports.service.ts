import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { DrizzleProvider } from '../database/drizzle.provider';
import type {
  FarmReport,
  FieldReport,
  DepotReport,
  ReportTimelinePoint,
  TruckDistanceRow,
  TruckDistanceSummary,
  OperatorDistanceRow,
  ConnectedHoursGroupBy,
  ConnectedHoursReport,
  ConnectedHoursRow,
  Locale,
} from '@strawboss/types';
import { DEFAULT_LOCALE, LOCALE_BCP47 } from '@strawboss/types';

/** T18 — drop GPS legs that imply > 130 km/h (noise) or > 5 km in one segment. */
import { SPEED_CAP_MS, SEGMENT_CAP_M } from '../common/gps-noise';
import { seasonWindow, tsWindowClause, type DateWindow } from '../common/season-range';
import {
  DELIVERED_STATUSES,
  TRIP_DELIVERY_INSTANT,
  depotInboundBales,
  depotOpeningBales,
  depotOutboundBales,
} from '../common/depot-stock';
import {
  DELIVERED_BALES_EXPR,
  lossPercentage,
  parcelDeliveredBales,
  parcelLoadedBales,
  parcelProducedBales,
  romaniaDay,
} from '../common/bale-flow-sql';
import { trackFixClause } from '../common/gps-fix-filter';
import { todayInRomania } from '../common/date';

interface ReportDateRange {
  dateFrom?: string;
  dateTo?: string;
}

/**
 * `DepotReport` plus the F48 flag. The flag is additive — the admin-web that is
 * live today ignores unknown fields — so the shared `DepotReport` type does not
 * have to change in lock-step with this service.
 */
type DepotReportRow = DepotReport & {
  /** True when the real balance is below zero (inbound/outbound disagree). */
  negativeStock: boolean;
};

/** Synthetic farm name for parcels not assigned to any farm. */
const FARMLESS_NAME = 'Fără fermă';

/**
 * Coerce a DB value to a finite number; null/undefined/NaN/Infinity all → 0.
 * Replaces the older `Number(x) || 0` pattern which masked legitimate `0`
 * values and silently absorbed NaN coming from unexpected DB types.
 */
function numberOrZero(v: unknown): number {
  if (v === null || v === undefined) return 0;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
}

@Injectable()
export class ReportsService {
  constructor(private readonly drizzleProvider: DrizzleProvider) {}

  /**
   * Org scope, FAIL CLOSED (F27). Every method takes a plain `string`: the
   * controller resolves it with `requireOrgId`, and nothing here can read a
   * missing organization as "all organizations" (the old form was an
   * `orgId !== null ? filter : empty` ternary). These routes are admin/dispatcher
   * only, so there is no cross-org caller that would need the unfiltered form.
   */
  private orgFilter(orgId: string, col: ReturnType<typeof sql>) {
    if (!orgId) throw new ForbiddenException('No organization');
    return sql` AND ${col} = ${orgId}::uuid`;
  }

  /**
   * Date-range filter on a `TIMESTAMPTZ` column/expression.
   *
   * This used to build `col >= dateFrom::date AND col < dateTo::date + 1`,
   * which compares a timestamptz against a UTC-anchored bound and so put every
   * boundary 2-3 hours off in Romania: a delivery at 01:00 on the 1st counted
   * as the previous month, and one at 23:30 on the last day fell out entirely.
   * The shared helper applies the `::date::timestamp AT TIME ZONE` conversion
   * that TripsService.list had already worked out and proved against the
   * database.
   */
  private timestampRangeFilter(
    range: ReportDateRange | undefined,
    colExpr: ReturnType<typeof sql>,
  ) {
    return tsWindowClause(colExpr, range);
  }

  /**
   * Production per farm, with a per-field (parcel) breakdown.
   * Parcels with no farm fall into a synthetic "Fără fermă" bucket.
   */
  async getFarmReports(
    orgId: string,
    range?: ReportDateRange,
    locale: Locale = DEFAULT_LOCALE,
  ): Promise<FarmReport[]> {
    const parcelOrg = this.orgFilter(orgId, sql`p.organization_id`);

    // produced / loaded / delivered come from the ONE shared definition
    // (common/bale-flow-sql.ts) that the dashboard and the hourly reconciliation
    // read too, so a parcel no longer carries different numbers per screen.
    const result = await this.drizzleProvider.db.execute(sql`
      SELECT
        p.id AS parcel_id,
        p.name AS parcel_name,
        p.code AS parcel_code,
        p.farm_id AS farm_id,
        f.name AS farm_name,
        ${parcelProducedBales(sql`p.id`, range)} AS produced,
        ${parcelLoadedBales(sql`p.id`, range)} AS loaded,
        ${parcelDeliveredBales(sql`p.id`, range)} AS delivered
      FROM parcels p
      LEFT JOIN farms f ON f.id = p.farm_id AND f.deleted_at IS NULL
      WHERE p.deleted_at IS NULL ${parcelOrg}
      ORDER BY p.name
      LIMIT 5000
    `);

    const rows = result as unknown as Record<string, unknown>[];
    const farmsMap = new Map<string, FarmReport>();

    for (const row of rows) {
      const farmId = (row.farm_id as string | null) ?? null;
      const key = farmId ?? '__farmless__';
      const produced = numberOrZero(row.produced);
      const loaded = numberOrZero(row.loaded);
      const delivered = numberOrZero(row.delivered);

      const field: FieldReport = {
        parcelId: row.parcel_id as string,
        parcelName: row.parcel_name as string,
        parcelCode: (row.parcel_code as string) ?? '',
        produced,
        loaded,
        delivered,
        lossPercentage: lossPercentage(produced, delivered),
      };

      let farm = farmsMap.get(key);
      if (!farm) {
        farm = {
          farmId,
          farmName: (row.farm_name as string | null) ?? FARMLESS_NAME,
          fieldCount: 0,
          produced: 0,
          loaded: 0,
          delivered: 0,
          lossPercentage: 0,
          fields: [],
        };
        farmsMap.set(key, farm);
      }

      farm.fields.push(field);
      farm.fieldCount += 1;
      farm.produced += produced;
      farm.loaded += loaded;
      farm.delivered += delivered;
    }

    const farms = [...farmsMap.values()];
    for (const farm of farms) {
      farm.lossPercentage = lossPercentage(farm.produced, farm.delivered);
    }

    // Named farms alphabetically; the synthetic "no farm" bucket last.
    //
    // Built once outside the sort (not `a.farmName.localeCompare(b.farmName)`
    // per pair) — cheaper on a large report, and gives Hungarian/Romanian
    // names correct collation (hu digraphs cs/dz/gy/ly/ny/sz/ty/zs sort as one
    // letter; ro ă/â/î/ș/ț sort by base letter) instead of the runtime's
    // default locale, which in a container is typically C/POSIX byte order.
    const collator = new Intl.Collator(LOCALE_BCP47[locale]);
    farms.sort((a, b) => {
      if (a.farmId === null) return 1;
      if (b.farmId === null) return -1;
      return collator.compare(a.farmName, b.farmName);
    });

    return farms;
  }

  /**
   * Stock per depot (delivery destination).
   *
   * `total_stock` is a BALANCE: opening + inbound - outbound, keyed on the
   * destination FK (common/depot-stock.ts), and — F48 — a balance AS AT THE END
   * OF THE REPORT WINDOW, not the sum of whatever moved inside it. A report for
   * 1–15 March used to add the opening balance to only that fortnight's
   * movements and so reported a stock that existed on no day. The balance window
   * therefore starts at the season's first day (or the beginning of time when no
   * season was ever closed) and ends at the caller's `dateTo`; the opening
   * balance is the season's, so the two never overlap.
   *
   * The figure is NOT clamped at zero any more. A negative balance means the
   * inbound and outbound terms disagree about reality (a load recorded out of a
   * depot with no matching delivery in), and hiding it as "0" is how nobody
   * noticed. It is reported as it is, with `negativeStock: true`, so the UI can
   * flag it. The season-close carry-forward is unaffected — it has its own
   * clamped expression because `season_opening_balances` CHECKs `bale_count >= 0`.
   *
   * `received_in_period`, `arriving_now` and `delivery_count` are FLOW figures,
   * so they stay inbound-only and bounded by the caller's window itself (not the
   * balance window): `arriving_now` and `delivery_count` previously ignored the
   * range entirely, which is why a report for last March showed this morning's
   * trucks.
   */
  async getDepotReports(
    orgId: string,
    range?: ReportDateRange,
    seasonYear?: number,
  ): Promise<DepotReportRow[]> {
    const tripOrg = this.orgFilter(orgId, sql`t.organization_id`);
    const depotOrg = this.orgFilter(orgId, sql`d.organization_id`);
    const receivedFilter = this.timestampRangeFilter(range, TRIP_DELIVERY_INSTANT);

    // The balance window: from the season start (opening balance's own day one)
    // to the report's last day. Without a season there is no opening term, so it
    // runs from the beginning of time.
    const balanceWindow: DateWindow = {
      dateFrom: seasonYear === undefined ? undefined : seasonWindow(seasonYear).dateFrom,
      dateTo: range?.dateTo,
    };
    const stockOpts = {
      depotIdExpr: sql`d.id`,
      depotCoordsExpr: sql`d.coords`,
      orgId,
      window: balanceWindow,
      seasonYear,
    };
    const rawBalance = sql`(
      ${depotOpeningBales(stockOpts)} + ${depotInboundBales(stockOpts)} - ${depotOutboundBales(stockOpts)}
    )::int`;

    const result = await this.drizzleProvider.db.execute(sql`
      SELECT
        d.id AS depot_id,
        d.name AS depot_name,
        d.code AS depot_code,
        ${rawBalance} AS total_stock,
        COALESCE((
          SELECT SUM(t.bale_count)::int
          FROM trips t
          WHERE t.destination_id = d.id
            AND t.status IN ${DELIVERED_STATUSES}
            AND t.deleted_at IS NULL ${tripOrg}
            ${receivedFilter}
        ), 0) AS received_in_period,
        COALESCE((
          SELECT SUM(t.bale_count)::int
          FROM trips t
          WHERE t.destination_id = d.id
            AND t.status IN ('arrived', 'delivering')
            AND t.deleted_at IS NULL ${tripOrg}
        ), 0) AS arriving_now,
        COALESCE((
          SELECT COUNT(*)::int
          FROM trips t
          WHERE t.destination_id = d.id
            AND t.status IN ${DELIVERED_STATUSES}
            AND t.deleted_at IS NULL ${tripOrg}
            ${receivedFilter}
        ), 0) AS delivery_count
      FROM delivery_destinations d
      WHERE d.deleted_at IS NULL ${depotOrg}
      ORDER BY d.name
      LIMIT 2000
    `);

    const rows = result as unknown as Record<string, unknown>[];
    return rows.map((row) => {
      const totalStock = numberOrZero(row.total_stock);
      return {
        depotId: row.depot_id as string,
        depotName: row.depot_name as string,
        depotCode: (row.depot_code as string) ?? '',
        totalStock,
        negativeStock: totalStock < 0,
        receivedInPeriod: numberOrZero(row.received_in_period),
        arrivingNow: numberOrZero(row.arriving_now),
        deliveryCount: numberOrZero(row.delivery_count),
      };
    });
  }

  /**
   * Daily produced / loaded / delivered series across the date range,
   * with gaps filled via generate_series. Optionally scoped to one farm.
   */
  async getTimeline(
    orgId: string,
    range?: ReportDateRange,
    farmId?: string,
  ): Promise<ReportTimelinePoint[]> {
    const MAX_RANGE_DAYS = 366;
    // Upper bound: explicit dateTo, else TODAY IN ROMANIA. Neither the database's
    // CURRENT_DATE (the session's zone, UTC) nor the process clock in UTC is the
    // operational day: between 00:00 and 02:00/03:00 local time both still say
    // "yesterday" (F144).
    const effectiveTo = range?.dateTo ?? todayInRomania();
    if (range?.dateFrom) {
      const spanDays = (Date.parse(effectiveTo) - Date.parse(range.dateFrom)) / 86_400_000;
      if (spanDays < 0) {
        throw new BadRequestException('"dateFrom" must be ≤ "dateTo"');
      }
      if (spanDays > MAX_RANGE_DAYS) {
        throw new BadRequestException(`Date range exceeds ${MAX_RANGE_DAYS} days`);
      }
    }

    const toExpr = sql`${effectiveTo}::date`;
    const fromExpr = range?.dateFrom ? sql`${range.dateFrom}::date` : sql`(${toExpr} - 29)`;

    const bpOrg = this.orgFilter(orgId, sql`bp.organization_id`);
    const parcelOrg = this.orgFilter(orgId, sql`p.organization_id`);
    const tripOrg = this.orgFilter(orgId, sql`t.organization_id`);
    const farmFilter = farmId ? sql` AND p.farm_id = ${farmId}::uuid` : sql``;

    // "loaded" and "delivered" are the SAME definitions as the farm report and
    // the dashboard (common/bale-flow-sql.ts): a load belongs to the parcel on
    // bale_loads.parcel_id, a delivery is the sound count at its delivery
    // instant. The day each falls on is its day in Europe/Bucharest.
    const result = await this.drizzleProvider.db.execute(sql`
      WITH dates AS (
        SELECT generate_series(${fromExpr}, ${toExpr}, '1 day')::date AS d
      )
      SELECT
        to_char(dates.d, 'YYYY-MM-DD') AS "date",
        COALESCE((
          SELECT SUM(bp.bale_count)::int
          FROM bale_productions bp
          JOIN parcels p ON p.id = bp.parcel_id AND p.deleted_at IS NULL
          WHERE bp.production_date = dates.d AND bp.deleted_at IS NULL
            ${bpOrg} ${farmFilter}
        ), 0) AS produced,
        COALESCE((
          SELECT SUM(bl.bale_count)::int
          FROM bale_loads bl
          JOIN parcels p ON p.id = bl.parcel_id AND p.deleted_at IS NULL
          WHERE ${romaniaDay(sql`bl.loaded_at`)} = dates.d AND bl.deleted_at IS NULL
            ${parcelOrg} ${farmFilter}
        ), 0) AS loaded,
        COALESCE((
          SELECT SUM(${DELIVERED_BALES_EXPR})::int
          FROM trips t
          JOIN parcels p ON p.id = t.source_parcel_id AND p.deleted_at IS NULL
          WHERE ${romaniaDay(TRIP_DELIVERY_INSTANT)} = dates.d
            AND t.status IN ${DELIVERED_STATUSES}
            AND t.deleted_at IS NULL
            ${tripOrg} ${farmFilter}
        ), 0) AS delivered
      FROM dates
      ORDER BY dates.d ASC
      LIMIT ${MAX_RANGE_DAYS + 1}
    `);

    const rows = result as unknown as Record<string, unknown>[];
    return rows.map((row) => ({
      date: row.date as string,
      produced: numberOrZero(row.produced),
      loaded: numberOrZero(row.loaded),
      delivered: numberOrZero(row.delivered),
    }));
  }

  /**
   * T18 — bulk per-truck-per-day distance, derived from machine_location_events.
   *
   * Sums pairwise `ST_DistanceSphere` legs between consecutive GPS samples
   * per (machine, Bucharest day). GPS noise is suppressed by dropping any leg that
   * (a) covers > 5 km in a single segment, or (b) implies a speed > 130 km/h
   * for the inter-sample dt. Presence-alarm fixes count only when GNSS-grade
   * (`trackFixClause`, F40). Scoped by `machines.organization_id` since
   * `machine_location_events` has no org column. Range capped at 90 days.
   */
  async getTruckDistance(
    orgId: string,
    params: { from: string; to: string; machineId?: string },
  ): Promise<TruckDistanceRow[]> {
    const fromDate = new Date(params.from);
    const toDate = new Date(params.to);
    if (Number.isNaN(fromDate.getTime())) {
      throw new BadRequestException('Invalid "from" parameter');
    }
    if (Number.isNaN(toDate.getTime())) {
      throw new BadRequestException('Invalid "to" parameter');
    }
    if (fromDate > toDate) {
      throw new BadRequestException('"from" must be ≤ "to"');
    }
    const diffDays = Math.ceil((toDate.getTime() - fromDate.getTime()) / 86_400_000);
    if (diffDays > 90) {
      throw new BadRequestException('Range cannot exceed 90 days');
    }

    const orgFilter = this.orgFilter(orgId, sql`m.organization_id`);
    const machineFilter = params.machineId ? sql`AND m.id = ${params.machineId}::uuid` : sql``;
    // Bucharest-anchored bounds (`from 00:00` .. `to + 1 day 00:00` local time),
    // the same convention as every other window in the backend.
    const window = tsWindowClause(sql`mle.recorded_at`, { dateFrom: params.from, dateTo: params.to });

    const result = (await this.drizzleProvider.db.execute(sql`
      WITH pts AS (
        SELECT
          mle.machine_id,
          mle.operator_id,
          ${romaniaDay(sql`mle.recorded_at`)} AS day,
          mle.recorded_at,
          ST_SetSRID(ST_MakePoint(mle.lon, mle.lat), 4326) AS geom
        FROM machine_location_events mle
        JOIN machines m ON m.id = mle.machine_id
        WHERE m.deleted_at IS NULL
          AND m.machine_type = 'truck'
          ${orgFilter}
          ${machineFilter}
          ${window}
          ${trackFixClause(sql`mle.source`, sql`mle.accuracy_m`)}
      ),
      pairwise AS (
        SELECT
          machine_id, day,
          ST_DistanceSphere(LAG(geom) OVER w, geom) AS leg_m,
          EXTRACT(EPOCH FROM (recorded_at - LAG(recorded_at) OVER w)) AS dt_s
        FROM pts
        WINDOW w AS (PARTITION BY machine_id, day ORDER BY recorded_at)
      ),
      clean AS (
        SELECT machine_id, day,
          CASE
            WHEN leg_m IS NULL OR dt_s IS NULL OR dt_s = 0 THEN 0
            WHEN leg_m > ${SEGMENT_CAP_M} THEN 0
            WHEN (leg_m / dt_s) > ${SPEED_CAP_MS} THEN 0
            ELSE leg_m
          END AS leg_m
        FROM pairwise
      ),
      -- The operator who reported most fixes for each (truck, day), computed ONCE
      -- per pair. This used to be a scalar subquery correlated on every output
      -- row, re-reading the whole pts CTE for each (truck, day) (F145).
      op_counts AS (
        SELECT p2.machine_id, p2.day, u.full_name, COUNT(*) AS n
        FROM pts p2
        LEFT JOIN users u ON u.id = p2.operator_id
        WHERE p2.operator_id IS NOT NULL
        GROUP BY p2.machine_id, p2.day, u.full_name
      ),
      op_top AS (
        SELECT DISTINCT ON (machine_id, day) machine_id, day, full_name
        FROM op_counts
        ORDER BY machine_id, day, n DESC, full_name
      )
      SELECT
        c.machine_id AS "machineId",
        COALESCE(m.internal_code, m.registration_plate) AS "machineCode",
        m.registration_plate AS "registrationPlate",
        c.day::text AS "date",
        ROUND((SUM(c.leg_m) / 1000.0)::numeric, 2)::float AS "distanceKm",
        COUNT(*)::int AS "pointCount",
        ot.full_name AS "operatorName"
      FROM clean c
      JOIN machines m ON m.id = c.machine_id
      LEFT JOIN op_top ot ON ot.machine_id = c.machine_id AND ot.day = c.day
      GROUP BY c.machine_id, m.internal_code, m.registration_plate, c.day, ot.full_name
      ORDER BY c.day, "machineCode"
      LIMIT 20000
    `)) as unknown as TruckDistanceRow[];

    return result.map((r) => ({
      machineId: r.machineId,
      machineCode: r.machineCode ?? null,
      registrationPlate: r.registrationPlate ?? null,
      date: r.date,
      distanceKm: numberOrZero(r.distanceKm),
      pointCount: numberOrZero(r.pointCount),
      operatorName: r.operatorName ?? null,
    }));
  }

  /**
   * Per-operator-per-day distance, derived from machine_location_events the same
   * way as getTruckDistance but attributed to the driver (operator_id) instead
   * of the truck. Trucks only; same noise suppression; range capped at 90 days.
   */
  async getOperatorDistance(
    orgId: string,
    params: { from: string; to: string; operatorId?: string },
  ): Promise<OperatorDistanceRow[]> {
    const fromDate = new Date(params.from);
    const toDate = new Date(params.to);
    if (Number.isNaN(fromDate.getTime())) {
      throw new BadRequestException('Invalid "from" parameter');
    }
    if (Number.isNaN(toDate.getTime())) {
      throw new BadRequestException('Invalid "to" parameter');
    }
    if (fromDate > toDate) {
      throw new BadRequestException('"from" must be ≤ "to"');
    }
    const diffDays = Math.ceil((toDate.getTime() - fromDate.getTime()) / 86_400_000);
    if (diffDays > 90) {
      throw new BadRequestException('Range cannot exceed 90 days');
    }

    const orgFilter = this.orgFilter(orgId, sql`m.organization_id`);
    const operatorFilter = params.operatorId
      ? sql`AND mle.operator_id = ${params.operatorId}::uuid`
      : sql``;
    const window = tsWindowClause(sql`mle.recorded_at`, { dateFrom: params.from, dateTo: params.to });

    const result = (await this.drizzleProvider.db.execute(sql`
      WITH pts AS (
        SELECT
          mle.operator_id,
          ${romaniaDay(sql`mle.recorded_at`)} AS day,
          mle.recorded_at,
          ST_SetSRID(ST_MakePoint(mle.lon, mle.lat), 4326) AS geom
        FROM machine_location_events mle
        JOIN machines m ON m.id = mle.machine_id
        WHERE m.deleted_at IS NULL
          AND m.machine_type = 'truck'
          AND mle.operator_id IS NOT NULL
          ${orgFilter}
          ${operatorFilter}
          ${window}
          ${trackFixClause(sql`mle.source`, sql`mle.accuracy_m`)}
      ),
      pairwise AS (
        SELECT
          operator_id, day,
          ST_DistanceSphere(LAG(geom) OVER w, geom) AS leg_m,
          EXTRACT(EPOCH FROM (recorded_at - LAG(recorded_at) OVER w)) AS dt_s
        FROM pts
        WINDOW w AS (PARTITION BY operator_id, day ORDER BY recorded_at)
      ),
      clean AS (
        SELECT operator_id, day,
          CASE
            WHEN leg_m IS NULL OR dt_s IS NULL OR dt_s = 0 THEN 0
            WHEN leg_m > ${SEGMENT_CAP_M} THEN 0
            WHEN (leg_m / dt_s) > ${SPEED_CAP_MS} THEN 0
            ELSE leg_m
          END AS leg_m
        FROM pairwise
      )
      SELECT
        c.operator_id AS "operatorId",
        u.full_name AS "operatorName",
        c.day::text AS "date",
        ROUND((SUM(c.leg_m) / 1000.0)::numeric, 2)::float AS "distanceKm",
        COUNT(*)::int AS "pointCount"
      FROM clean c
      LEFT JOIN users u ON u.id = c.operator_id
      GROUP BY c.operator_id, u.full_name, c.day
      ORDER BY c.day, "operatorName"
      LIMIT 20000
    `)) as unknown as OperatorDistanceRow[];

    return result.map((r) => ({
      operatorId: r.operatorId,
      operatorName: r.operatorName ?? null,
      date: r.date,
      distanceKm: numberOrZero(r.distanceKm),
      pointCount: numberOrZero(r.pointCount),
    }));
  }

  /**
   * T18 — "today / this week" km summary per truck. One row per truck in the
   * org with both totals (the week starts on Monday, "today" is today in
   * Romania — F144). Used by the Machines admin page for at-a-glance columns.
   */
  async getTruckDistanceSummary(orgId: string): Promise<TruckDistanceSummary[]> {
    const orgFilter = this.orgFilter(orgId, sql`m.organization_id`);
    const today = todayInRomania();

    const result = (await this.drizzleProvider.db.execute(sql`
      WITH bounds AS (
        SELECT
          date_trunc('week', ${today}::date::timestamp)::date AS week_start,
          ${today}::date AS today
      ),
      pts AS (
        SELECT
          mle.machine_id,
          ${romaniaDay(sql`mle.recorded_at`)} AS day,
          mle.recorded_at,
          ST_SetSRID(ST_MakePoint(mle.lon, mle.lat), 4326) AS geom
        FROM machine_location_events mle
        JOIN machines m ON m.id = mle.machine_id, bounds b
        WHERE m.deleted_at IS NULL
          AND m.machine_type = 'truck'
          ${orgFilter}
          AND mle.recorded_at >= (b.week_start::timestamp AT TIME ZONE 'Europe/Bucharest')
          AND mle.recorded_at <  ((b.today + 1)::timestamp AT TIME ZONE 'Europe/Bucharest')
          ${trackFixClause(sql`mle.source`, sql`mle.accuracy_m`)}
      ),
      pairwise AS (
        SELECT
          machine_id, day,
          ST_DistanceSphere(LAG(geom) OVER w, geom) AS leg_m,
          EXTRACT(EPOCH FROM (recorded_at - LAG(recorded_at) OVER w)) AS dt_s
        FROM pts
        WINDOW w AS (PARTITION BY machine_id, day ORDER BY recorded_at)
      ),
      clean AS (
        SELECT machine_id, day,
          CASE
            WHEN leg_m IS NULL OR dt_s IS NULL OR dt_s = 0 THEN 0
            WHEN leg_m > ${SEGMENT_CAP_M} THEN 0
            WHEN (leg_m / dt_s) > ${SPEED_CAP_MS} THEN 0
            ELSE leg_m
          END AS leg_m
        FROM pairwise
      ),
      per_truck AS (
        SELECT
          machine_id,
          ROUND((SUM(CASE WHEN day = ${today}::date THEN leg_m ELSE 0 END) / 1000.0)::numeric, 2)::float AS km_today,
          ROUND((SUM(leg_m) / 1000.0)::numeric, 2)::float AS km_this_week
        FROM clean
        GROUP BY machine_id
      )
      SELECT
        m.id AS "machineId",
        COALESCE(p.km_today, 0)::float AS "kmToday",
        COALESCE(p.km_this_week, 0)::float AS "kmThisWeek"
      FROM machines m
      LEFT JOIN per_truck p ON p.machine_id = m.id
      WHERE m.deleted_at IS NULL
        AND m.machine_type = 'truck'
        ${orgFilter}
      LIMIT 5000
    `)) as unknown as TruckDistanceSummary[];

    return result.map((r) => ({
      machineId: r.machineId,
      kmToday: numberOrZero(r.kmToday),
      kmThisWeek: numberOrZero(r.kmThisWeek),
    }));
  }

  /**
   * Plan A T4 — total connected hours per user per period.
   *
   * Splits each `user_sessions` row across the buckets it overlaps using
   * `GREATEST(started_at, period_start)` / `LEAST(ended_at, period_end)`, so a
   * session crossing midnight contributes the correct amount to each day.
   *
   * `groupBy` is one of 'day' | 'week' | 'month' (validated at the controller).
   * Range is capped at 366 days to keep the periods CTE bounded.
   */
  async getConnectedHours(
    orgId: string,
    params: { from: string; to: string; groupBy: ConnectedHoursGroupBy },
  ): Promise<ConnectedHoursReport> {
    const fromDate = new Date(params.from);
    const toDate = new Date(params.to);
    if (Number.isNaN(fromDate.getTime())) {
      throw new BadRequestException('Invalid "from" parameter');
    }
    if (Number.isNaN(toDate.getTime())) {
      throw new BadRequestException('Invalid "to" parameter');
    }
    if (fromDate > toDate) {
      throw new BadRequestException('"from" must be ≤ "to"');
    }
    const diffDays = Math.ceil((toDate.getTime() - fromDate.getTime()) / 86_400_000);
    if (diffDays > 366) {
      throw new BadRequestException('Range cannot exceed 366 days');
    }

    const orgFilter = this.orgFilter(orgId, sql`s.organization_id`);

    // Hard-coded SQL fragments per groupBy value (defense-in-depth: removes
    // any interpolation of user-controlled strings into date_trunc / interval
    // expressions, even though Zod already restricts to 'day'|'week'|'month').
    // Trunc at UTC makes the period boundaries DST-independent so a week
    // crossing a DST switch is always exactly 168 hours.
    const truncUnit = (
      {
        day: sql`'day'`,
        week: sql`'week'`,
        month: sql`'month'`,
      } as const
    )[params.groupBy];
    const intervalExpr = (
      {
        day: sql`INTERVAL '1 day'`,
        week: sql`INTERVAL '1 week'`,
        month: sql`INTERVAL '1 month'`,
      } as const
    )[params.groupBy];
    const periodFormat = (
      {
        day: sql`to_char(period_start AT TIME ZONE 'UTC', 'YYYY-MM-DD')`,
        week: sql`to_char(period_start AT TIME ZONE 'UTC', 'IYYY-"W"IW')`,
        month: sql`to_char(period_start AT TIME ZONE 'UTC', 'YYYY-MM')`,
      } as const
    )[params.groupBy];

    const result = (await this.drizzleProvider.db.execute(sql`
      WITH periods AS (
        SELECT period_start,
               (period_start + ${intervalExpr}) AS period_end
          FROM generate_series(
                 date_trunc(${truncUnit}, ${params.from}::date::timestamptz, 'UTC'),
                 date_trunc(${truncUnit}, ${params.to}::date::timestamptz, 'UTC'),
                 ${intervalExpr}
               ) AS period_start
      ),
      session_overlaps AS (
        SELECT s.user_id,
               p.period_start,
               GREATEST(s.started_at, p.period_start) AS lo,
               LEAST(s.ended_at, p.period_end)        AS hi
          FROM user_sessions s
          JOIN periods p
            ON s.started_at < p.period_end
           AND s.ended_at   > p.period_start
         WHERE 1=1 ${orgFilter}
      )
      SELECT
        u.id                              AS "userId",
        u.full_name                       AS "userName",
        u.role::text                      AS "role",
        ${periodFormat}                   AS "period",
        to_char(o.period_start AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS "periodStart",
        ROUND((SUM(EXTRACT(EPOCH FROM (o.hi - o.lo))) / 3600.0)::numeric, 2)::float AS "hours"
      FROM session_overlaps o
      JOIN users u ON u.id = o.user_id AND u.deleted_at IS NULL
      GROUP BY u.id, u.full_name, u.role, o.period_start
      HAVING SUM(EXTRACT(EPOCH FROM (o.hi - o.lo))) > 0
      ORDER BY u.full_name, o.period_start
      LIMIT 50000
    `)) as unknown as ConnectedHoursRow[];

    return {
      groupBy: params.groupBy,
      from: params.from,
      to: params.to,
      rows: result.map((r) => ({
        userId: r.userId,
        userName: r.userName,
        role: r.role,
        period: r.period,
        periodStart: r.periodStart,
        hours: numberOrZero(r.hours),
      })),
    };
  }
}
