import { Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { DrizzleProvider } from '../database/drizzle.provider';
import { seasonWindow } from '../common/season-range';
import {
  parcelDeliveredBales,
  parcelLoadedBales,
  parcelProducedBales,
} from '../common/bale-flow-sql';
import { tripGpsDistanceKmExpr } from '../common/trip-distance-sql';
import { reconcileBales, reconcileFuel } from '@strawboss/domain';
import type { BaleReconciliationResult, FuelReconciliationResult } from '@strawboss/domain';

/**
 * Seed/demo machines (`supabase/seed.sql`: `c0000000-0000-0000-0000-00000000000N`)
 * exist in the production organization and produced an hourly fuel "anomaly"
 * flow line for a truck that has never driven (F147). They are not fleet.
 */
export const SEED_MACHINE_ID_PATTERN = 'c0000000-0000-0000-0000-0000000000%';

/** ` AND <col> is not a seed machine` — `col` is a `uuid` column expression. */
export function notSeedMachine(col: ReturnType<typeof sql>) {
  return sql` AND ${col}::text NOT LIKE ${SEED_MACHINE_ID_PATTERN}`;
}

@Injectable()
export class ReconciliationService {
  constructor(private readonly drizzleProvider: DrizzleProvider) {}

  /**
   * Reconcile bale counts for a parcel: produced vs loaded vs delivered.
   *
   * The three figures are the SAME definitions the reports and the dashboard use
   * (common/bale-flow-sql.ts, F47): loaded = `bale_loads.parcel_id` (the source
   * of truth of the operational gate), delivered = the sound count
   * (`COALESCE(delivered_bale_count, bale_count)`) at the delivery instant.
   * Reconciliation always read them this way; it is the screens that moved.
   *
   * @param seasonYear scope the three sums to one season. Omitted means all
   *   time. This runs hourly over every active parcel and raises an alert when
   *   more bales left a field than grew on it, so without a window a single
   *   closed season's discrepancy would re-alert every hour, forever.
   */
  async reconcileBalesForParcel(
    parcelId: string,
    seasonYear?: number,
  ): Promise<BaleReconciliationResult> {
    const window = seasonYear === undefined ? undefined : seasonWindow(seasonYear);
    const parcel = sql`${parcelId}::uuid`;

    const rows = (await this.drizzleProvider.db.execute(
      sql`SELECT
            ${parcelProducedBales(parcel, window)}  AS produced,
            ${parcelLoadedBales(parcel, window)}    AS loaded,
            ${parcelDeliveredBales(parcel, window)} AS delivered`,
    )) as unknown as { produced: number; loaded: number; delivered: number }[];

    return reconcileBales({
      parcelId,
      produced: Number(rows[0]?.produced ?? 0),
      loaded: Number(rows[0]?.loaded ?? 0),
      delivered: Number(rows[0]?.delivered ?? 0),
    });
  }

  /**
   * Reconcile fuel usage for a machine: actual vs expected consumption.
   */
  async reconcileFuelForMachine(machineId: string): Promise<FuelReconciliationResult> {
    // Total distance from completed trips using this machine as truck.
    // Distance is the GPS-derived route length (gps_distance_km), populated at
    // arrive and recomputed by recomputeRecentTripDistances() below. Also grab
    // the window (first departure → last delivery) these trips span, so the
    // fuel sum below can be scoped to the same trips instead of the machine's
    // entire fuel_logs history (which would include fuel logged for trips
    // still in progress, or from before/after this completed-trip window).
    const distanceResult = await this.drizzleProvider.db.execute(
      sql`SELECT
            COALESCE(SUM(gps_distance_km), 0)::numeric AS total_km,
            MIN(COALESCE(departure_at, loading_started_at, created_at)) AS window_start,
            MAX(COALESCE(delivered_at, completed_at, arrival_at, created_at)) AS window_end
          FROM trips
          WHERE truck_id = ${machineId}
            AND status IN ('delivered', 'completed')
            AND deleted_at IS NULL`,
    );
    const distanceRows = distanceResult as unknown as {
      total_km: number;
      window_start: string | null;
      window_end: string | null;
    }[];
    const distanceKm = Number(distanceRows[0]?.total_km ?? 0);
    const windowStart = distanceRows[0]?.window_start ?? null;
    const windowEnd = distanceRows[0]?.window_end ?? null;

    // Total fuel consumed from fuel_logs for this machine, scoped to the same
    // completed/delivered trip window as the distance sum above. Outside that
    // window there is no distance to reconcile the fuel against. No qualifying
    // trips → nothing to reconcile fuel against, so skip the query.
    let fuelUsedLiters = 0;
    if (windowStart && windowEnd) {
      const fuelResult = await this.drizzleProvider.db.execute(
        sql`SELECT COALESCE(SUM(quantity_liters), 0)::numeric AS total_liters
            FROM fuel_logs
            WHERE machine_id = ${machineId}
              AND deleted_at IS NULL
              AND logged_at >= ${windowStart}
              AND logged_at <= ${windowEnd}`,
      );
      const fuelRows = fuelResult as unknown as { total_liters: number }[];
      fuelUsedLiters = Number(fuelRows[0]?.total_liters ?? 0);
    }

    // Expected consumption: there is no per-machine consumption column in the
    // schema (machines never had `fuel_consumption_l_per_km` — selecting it threw
    // and aborted the whole reconciliation), so use the truck default directly.
    const expectedConsumptionLPerKm = 0.35;

    return reconcileFuel({
      machineId,
      distanceKm,
      fuelUsedLiters,
      expectedConsumptionLPerKm,
      tolerancePercent: 20,
    });
  }

  /**
   * Recompute gps_distance_km for trips that arrived recently, so the route
   * length picks up GPS pings that synced late from the driver's phone after
   * the arrive transition. Uses the SAME expression as TripsService.arrive()
   * (common/trip-distance-sql.ts: same noise caps, same check-in fix rule — F49).
   *
   * A row is only written when the recomputed value actually DIFFERS from what
   * is stored. The hourly run used to rewrite (and `updated_at`-bump) every trip
   * that had arrived in the last 2 hours whether or not a single new ping had
   * arrived, and each bump gave the row a new `sync_version`, re-sending it to
   * every phone on the next pull — pure churn.
   *
   * Returns the number of trips updated.
   */
  async recomputeRecentTripDistances(): Promise<number> {
    const result = await this.drizzleProvider.db.execute(
      sql`UPDATE trips AS t SET
            gps_distance_km = c.km,
            updated_at = NOW()
          FROM (
            SELECT t.id, ${tripGpsDistanceKmExpr({ endAt: 'arrival' })} AS km
              FROM trips t
             WHERE t.arrival_at >= NOW() - INTERVAL '2 hours'
               AND t.departure_at IS NOT NULL
               AND t.truck_id IS NOT NULL
               AND t.deleted_at IS NULL
          ) c
          WHERE t.id = c.id
            AND t.gps_distance_km IS DISTINCT FROM c.km
          RETURNING t.id`,
    );
    return (result as unknown as unknown[]).length;
  }
}
