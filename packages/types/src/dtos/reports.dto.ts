/** Detailed admin reports — production per farm/field, depot stock, timeline. */

/** Production for a single field (parcel) within a farm. */
export interface FieldReport {
  parcelId: string;
  parcelName: string;
  parcelCode: string;
  produced: number;
  loaded: number;
  delivered: number;
  lossPercentage: number;
}

/** Production aggregated per farm, with a breakdown of its fields. */
export interface FarmReport {
  /** `null` for the synthetic "no farm" bucket. */
  farmId: string | null;
  farmName: string;
  fieldCount: number;
  produced: number;
  loaded: number;
  delivered: number;
  lossPercentage: number;
  fields: FieldReport[];
}

/** Stock and movement for a delivery destination (depot). */
export interface DepotReport {
  depotId: string;
  depotName: string;
  depotCode: string;
  /**
   * Stock BALANCE at the end of the report window (opening + inbound - outbound).
   * Not clamped: it can be NEGATIVE when inbound and outbound disagree — see
   * `negativeStock`.
   */
  totalStock: number;
  /** Bales delivered within the selected date range. */
  receivedInPeriod: number;
  /** Bales currently in transit toward this depot (status arrived/delivering). */
  arrivingNow: number;
  /** Number of delivered/completed trips to this depot (all-time). */
  deliveryCount: number;
  /**
   * True when `totalStock` is below zero (F48). Optional: sent by the backend
   * since the remediation; absent from older responses.
   */
  negativeStock?: boolean;
}

/** One operator's bale production on a specific machine (baler). */
export interface MachineOperatorProductionRow {
  /** `null` for production rows with no recorded operator. */
  operatorId: string | null;
  operatorName: string;
  totalBales: number;
  sessionCount: number;
}

/**
 * Bales produced per baler machine, with a breakdown of the operators who
 * produced on it. Returned by GET /api/v1/bale-productions/machine-stats.
 */
export interface MachineProductionReport {
  /** `null` for the synthetic "no machine" bucket. */
  machineId: string | null;
  machineCode: string;
  totalBales: number;
  sessionCount: number;
  operatorCount: number;
  operators: MachineOperatorProductionRow[];
}

/** One day in the loaded-vs-delivered timeline series. */
export interface ReportTimelinePoint {
  date: string;
  produced: number;
  loaded: number;
  delivered: number;
}

/** Grouping bucket for the connected-hours admin report. */
export type ConnectedHoursGroupBy = 'day' | 'week' | 'month';

/** One row in the connected-hours report — per user × period. */
export interface ConnectedHoursRow {
  userId: string;
  userName: string;
  role: string;
  /** Identifier for the bucket: `YYYY-MM-DD`, `YYYY-WW` (ISO week), or `YYYY-MM`. */
  period: string;
  /** Start of the bucket as an ISO timestamp; useful for client-side sorting/grouping. */
  periodStart: string;
  /** Total connected hours within the bucket, rounded to two decimals. */
  hours: number;
}

/** Response payload for the connected-hours report endpoint. */
export interface ConnectedHoursReport {
  groupBy: ConnectedHoursGroupBy;
  from: string;
  to: string;
  rows: ConnectedHoursRow[];
}
