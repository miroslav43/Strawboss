/**
 * Plausibility ceilings for quantities a person (or a phone) types in (N04).
 *
 * Until now these fields only had `.positive()`. A single `132 313 L` fuel log
 * made up 93 % of every litre ever logged, and loads of `1 000` and `1 000 023`
 * bales sit in production — all KPI-wrecking typos, none rejected by anything.
 *
 * ── THE VALUES ARE PROVISIONAL ──────────────────────────────────────────────
 *
 * Chosen to be far above anything physical and far below the observed typos,
 * NOT confirmed with the customer yet:
 *
 *   * a truck's tank is 400 L and the biggest tank in the fleet is < 1 000 L, so
 *     3 000 L per fuel log can only be a bulk-tank delivery entered on purpose;
 *   * a truck carries ~24-26 bales, a 2 000-bale load is a typo by two orders of
 *     magnitude (and still catches the 1 000 / 1 000 023 outliers);
 *   * a baler session: ~60 bales/hour, so 5 000 is ~83 h non-stop. The largest
 *     legitimate entries seen are 1 000-2 000.
 *
 * To change one: edit it HERE and keep `supabase/migrations/00106_quantity_caps.sql`
 * in step (the DB CHECK constraints repeat the same numbers — deliberately a
 * second, coarser line of defence for writers that skip these schemas, e.g. the
 * mobile sync path).
 *
 * Applied to the CREATE/UPDATE (input) schemas only. The row schemas that
 * describe what is already stored stay uncapped, or reading back the existing
 * outliers would fail to parse.
 */

/** Litres in a single `fuel_logs` row. */
export const MAX_FUEL_LITERS_PER_LOG = 3000;

/** Bales in a single `bale_loads` row (one load registered on a trip). */
export const MAX_BALES_PER_LOAD = 2000;

/** Bales in a single `bale_productions` row (one baler session entry). */
export const MAX_BALES_PER_PRODUCTION = 5000;
