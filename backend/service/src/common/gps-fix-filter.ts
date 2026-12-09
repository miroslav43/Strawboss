import { sql, type SQL } from 'drizzle-orm';

/**
 * THE rule for which `machine_location_events` rows count as TRACK / KILOMETRE
 * data. One definition, used by every query that draws a track or sums a
 * distance (F40 + F49).
 *
 * Before this file the rule was pasted as `(source IS NULL OR source <> 'checkin')`
 * into five queries (`getRouteHistory`, `getKmByDay`, three in ReportsService)
 * and was MISSING from the two that compute a trip's own distance
 * (`TripsService.arrive()` and the hourly `recomputeRecentTripDistances()`), so a
 * trip's km and the km report disagreed about the same ride.
 *
 * ── THE RULE ────────────────────────────────────────────────────────────────
 *
 *   a fix is a track/km point  <=>
 *       source IS NULL                      (vc55 and older: never tagged)
 *    OR source <> 'checkin'                 ('task' = the foreground-service stream)
 *    OR (source = 'checkin' AND accuracy_m < CHECKIN_TRACK_MAX_ACCURACY_M)
 *
 * The third arm is new. 'checkin' is the 60 s presence alarm's best-effort fix.
 * Until vc58 that fix was a cell-tower/Wi-Fi guess (the suspiciously round
 * 100 / 300 / 800 / 1000 m accuracies) that hopped between towers kilometres
 * apart, so it was excluded wholesale. From vc58 the alarm takes a real GNSS fix
 * whenever the foreground service has stopped delivering (location.ts on mobile),
 * and excluding THOSE would make a truck vanish from the map and from the km
 * report exactly when its foreground service dies. A GNSS fix reports a
 * sub-100 m accuracy; a network fix reports >= 100 — hence the strict `<`.
 *
 * Rows with `source` NULL (vc55) stay included exactly as before, and a
 * 'checkin' row with an UNKNOWN accuracy (NULL) is excluded: an unknown value is
 * not evidence of a good fix.
 *
 * NEVER gate a drawn track on accuracy in general (tried and reverted twice —
 * see gps-noise.ts). This is a membership rule for ONE source tag, not an
 * accuracy cap on the stream.
 */
export const CHECKIN_TRACK_MAX_ACCURACY_M = 100;

/**
 * Boolean SQL expression: "this row belongs in a track / distance sum".
 *
 * `source`/`accuracy` are the column expressions, so callers keep their own
 * table alias (`mle.source`, `mle.accuracy_m`); with no arguments the columns
 * are unqualified, which is what the single-table queries want.
 */
export function trackFixFilter(source: SQL = sql`source`, accuracy: SQL = sql`accuracy_m`): SQL {
  return sql`(${source} IS DISTINCT FROM 'checkin' OR COALESCE(${accuracy} < ${CHECKIN_TRACK_MAX_ACCURACY_M}, FALSE))`;
}

/** `trackFixFilter` as an ` AND ...` fragment, for appending to a WHERE. */
export function trackFixClause(source?: SQL, accuracy?: SQL): SQL {
  return sql` AND ${trackFixFilter(source, accuracy)}`;
}

/**
 * The complement for the stats counter: check-in rows the rule above leaves OUT
 * of the track (network-quality presence fixes). Used by `countRoutePoints` so
 * `droppedPresence` keeps meaning "hidden because they are presence data".
 */
export function excludedCheckinFix(
  source: SQL = sql`source`,
  accuracy: SQL = sql`accuracy_m`,
): SQL {
  return sql`(${source} = 'checkin' AND NOT COALESCE(${accuracy} < ${CHECKIN_TRACK_MAX_ACCURACY_M}, FALSE))`;
}
