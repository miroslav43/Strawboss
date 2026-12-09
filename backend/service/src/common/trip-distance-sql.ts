import { sql, type SQL } from 'drizzle-orm';
import { SEGMENT_CAP_M, SPEED_CAP_MS } from './gps-noise';
import { trackFixFilter } from './gps-fix-filter';

/**
 * A trip's route length from the truck's GPS track — ONE expression shared by
 * `TripsService.arrive()` (and the two depot-operator paths that stamp arrival
 * on the driver's behalf) and by the hourly
 * `ReconciliationService.recomputeRecentTripDistances()`.
 *
 * The two used to be separate copies. The reconciliation one hardcoded `5000`
 * and `36` instead of the shared gps-noise caps, and neither excluded the
 * presence-alarm fixes the reports exclude (F49), so a trip's `gps_distance_km`
 * could disagree with the km report for the very same ride. Same rows, same
 * noise caps, same source rule now (`trackFixFilter`, see gps-fix-filter.ts).
 *
 * Correlated on the `t` alias, so it only composes inside a statement where
 * `trips` is aliased `t` (`UPDATE trips AS t ...` or `SELECT ... FROM trips t`).
 * NULL/zero-ping cases COALESCE to 0.
 *
 * @param endAt where the track stops. `'now'` (default) is `arrive()`'s own
 *   contract — the arrival is being stamped in the same statement, so the old
 *   `t.arrival_at` is still NULL there. `'arrival'` is the recompute's: stop at
 *   the arrival that is already recorded, so a late-synced ping from the NEXT
 *   leg is not counted into this one.
 */
export function tripGpsDistanceKmExpr(opts: { endAt?: 'now' | 'arrival' } = {}): SQL {
  const end = opts.endAt === 'arrival' ? sql`COALESCE(t.arrival_at, NOW())` : sql`NOW()`;
  return sql`(
    SELECT ROUND((COALESCE(SUM(
      -- Drop GPS noise using the shared gps-noise caps — hardcoding them in a
      -- second place is how this and the reports end up disagreeing.
      CASE
        WHEN leg_m IS NULL OR dt_s IS NULL OR dt_s = 0 THEN 0
        WHEN leg_m > ${SEGMENT_CAP_M} THEN 0
        WHEN (leg_m / dt_s) > ${SPEED_CAP_MS} THEN 0
        ELSE leg_m
      END
    ), 0) / 1000.0)::numeric, 2)
    FROM (
      SELECT
        ST_DistanceSphere(LAG(geom) OVER w, geom) AS leg_m,
        EXTRACT(EPOCH FROM (recorded_at - LAG(recorded_at) OVER w)) AS dt_s
      FROM (
        SELECT mle.recorded_at,
               ST_SetSRID(ST_MakePoint(mle.lon, mle.lat), 4326) AS geom
        FROM machine_location_events mle
        WHERE mle.machine_id = t.truck_id
          AND mle.recorded_at >= t.departure_at
          AND mle.recorded_at <= ${end}
          AND ${trackFixFilter(sql`mle.source`, sql`mle.accuracy_m`)}
      ) pts
      WINDOW w AS (ORDER BY recorded_at)
    ) pairwise
  )`;
}
