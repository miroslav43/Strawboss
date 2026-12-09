import { sql, type SQL } from 'drizzle-orm';
import { dateWindowClause, tsWindowClause, type DateWindow } from './season-range';
import { DELIVERED_STATUSES, TRIP_DELIVERY_INSTANT } from './depot-stock';

/**
 * THE definition of "produced", "loaded" and "delivered" for a parcel (F47).
 *
 * The same three words used to mean three different things on three screens:
 *
 *                  Reports / Dashboard                  Reconciliation
 *   loaded         bale_loads JOIN trips                bale_loads.parcel_id
 *                  ON trip.source_parcel_id             (what the operational
 *                  AND the trip is not deleted          gate reads)
 *   delivered      SUM(trips.bale_count)                SUM(COALESCE(delivered_bale_count,
 *                                                                    bale_count))
 *   delivered at   delivered_at | completed_at          delivered_at | completed_at
 *   (window)       [Reports] / + created_at [Dashboard] | created_at
 *   loss %         clamped at 0 [Reports]               not clamped [Dashboard]
 *
 * So one parcel could be "98 % delivered" in a report and carry a "loaded more
 * than produced" alert on the same data, and a bale deteriorated in transit
 * (`delivered_bale_count < bale_count`) was invisible in every report.
 *
 * The rule, now in one place:
 *
 *   * LOADED     = `bale_loads.parcel_id` — the SAME source of truth as the
 *                  operational gate (`computeRemainingBalesOnParcel` /
 *                  `registerLoad`). A load whose trip was soft-deleted, or whose
 *                  trip names a different source parcel, still physically left
 *                  THAT field, so it still counts there.
 *   * DELIVERED  = `COALESCE(delivered_bale_count, bale_count)` of trips in
 *                  delivered/completed — bales that arrived SOUND. NULL
 *                  `delivered_bale_count` (depot-confirmed trips, pre-00053
 *                  history) falls back to `bale_count`, as reconciliation always
 *                  did.
 *   * WINDOW     = loads on `loaded_at`; deliveries on `TRIP_DELIVERY_INSTANT`
 *                  (the instant depot stock already uses); productions on the
 *                  DATE `production_date`. All through the shared season-range
 *                  helpers, so a bare calendar day is a Bucharest day.
 *   * LOSS %     = clamped at 0 (`lossPercentage`) everywhere.
 *
 * Each helper is a correlated scalar subquery wrapped in COALESCE(…, 0), so it
 * drops into a SELECT list next to a parcel row, and into a one-row `SELECT`
 * when the parcel id is a bind parameter (reconciliation).
 */

/** Bales actually produced on a parcel (`bale_productions`). */
export function parcelProducedBales(parcelIdExpr: SQL, window?: DateWindow): SQL {
  return sql`COALESCE((
    SELECT SUM(bp.bale_count)::int
      FROM bale_productions bp
     WHERE bp.parcel_id = ${parcelIdExpr}
       AND bp.deleted_at IS NULL
       ${dateWindowClause(sql`bp.production_date`, window)}
  ), 0)`;
}

/** Bales loaded off a parcel (`bale_loads.parcel_id`). */
export function parcelLoadedBales(parcelIdExpr: SQL, window?: DateWindow): SQL {
  return sql`COALESCE((
    SELECT SUM(bl.bale_count)::int
      FROM bale_loads bl
     WHERE bl.parcel_id = ${parcelIdExpr}
       AND bl.deleted_at IS NULL
       ${tsWindowClause(sql`bl.loaded_at`, window)}
  ), 0)`;
}

/** Quantity a delivered trip contributes: bales that arrived sound. */
export const DELIVERED_BALES_EXPR = sql`COALESCE(t.delivered_bale_count, t.bale_count)`;

/** Bales delivered from a parcel (trips sourced from it, in delivered/completed). */
export function parcelDeliveredBales(parcelIdExpr: SQL, window?: DateWindow): SQL {
  return sql`COALESCE((
    SELECT SUM(${DELIVERED_BALES_EXPR})::int
      FROM trips t
     WHERE t.source_parcel_id = ${parcelIdExpr}
       AND t.status IN ${DELIVERED_STATUSES}
       AND t.deleted_at IS NULL
       ${tsWindowClause(TRIP_DELIVERY_INSTANT, window)}
  ), 0)`;
}

/**
 * Share of produced bales that did not arrive, clamped at 0.
 *
 * A negative figure means more arrived than was recorded as produced — a data
 * error (production not logged), not a "negative loss". Reports always clamped
 * it; the dashboard did not, so the two disagreed on the same parcel.
 */
export function lossPercentage(produced: number, delivered: number): number {
  return produced > 0 ? Math.max(0, ((produced - delivered) / produced) * 100) : 0;
}

/**
 * The calendar day (a `date`) a `timestamptz` falls on in Europe/Bucharest.
 *
 * Replaces `col::date` and `col AT TIME ZONE 'UTC'`, which bucket by the UTC day
 * and so file everything between 00:00 and 02:00/03:00 local time under the
 * previous day (F144) — while the WINDOWS those buckets are filtered by are
 * already Bucharest-anchored (season-range.ts).
 */
export function romaniaDay(col: SQL): SQL {
  return sql`((${col}) AT TIME ZONE 'Europe/Bucharest')::date`;
}
