import { Injectable, BadRequestException, ForbiddenException, Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { DrizzleProvider } from '../database/drizzle.provider';
import { todayInRomania } from '../common/date';
import { clampInt } from '../common/clamp';
import type {
  SyncMutation,
  SyncResult,
  SyncResponse,
  SyncTombstone,
  FeatureKey,
} from '@strawboss/types';
import { isFeatureEnabled } from '@strawboss/types';
import { FeaturesService } from '../features/features.service';
import { FEATURE_DISABLED_CODE } from '../features/feature-disabled.exception';
import { SeasonsService } from '../seasons/seasons.service';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_REGEX.test(value);
}

/** Tables that support sync (have a sync_version column). */
/**
 * Which feature governs each syncable table's WRITES.
 *
 * Absent = CORE and never gated. `trips`, `task_assignments` and `machines` are
 * the dispatch spine — gating any of them would strand work with no in-app way
 * out, which is exactly what a product flag must never be able to do.
 */
const SYNC_TABLE_FEATURES: Record<string, FeatureKey> = {
  bale_productions: 'bales.production',
  bale_loads: 'bales.load_register',
  fuel_logs: 'costs.fuel',
  consumable_logs: 'costs.consumables',
  parcels: 'geo.parcels',
};

/**
 * Which pushed column carries a DEVICE-chosen business date, per table.
 *
 * Only these can land in a closed season, so only these need the guard. Every
 * other season-scoped table stamps its date server-side with `NOW()`, which by
 * construction falls in a year that is still open.
 *
 * `bale_loads.loaded_at` is deliberately absent: it is written as `NOW()` in
 * both write paths, so a late push is dated when it arrives, not when the work
 * happened. That is a known limitation of the model, documented in
 * packages/types/src/season.ts — not something this guard can fix.
 */
const SYNC_TABLE_SEASON_DATE: Record<string, string> = {
  bale_productions: 'production_date',
};

/** Stable, client-recognised code for "this season no longer accepts writes". */
export const SEASON_CLOSED_CODE = 'SEASON_CLOSED';

const SYNCABLE_TABLES = new Set([
  'trips',
  'bale_loads',
  'bale_productions',
  'fuel_logs',
  'consumable_logs',
  'task_assignments',
  'machines',
  'parcels',
]);

/** Allowed column names per syncable table to prevent SQL injection via sql.raw(). */
const ALLOWED_COLUMNS: Record<string, Set<string>> = {
  trips: new Set([
    'id',
    'bale_count',
    'departure_at',
    'arrival_at',
    'delivered_at',
    'completed_at',
    'cancelled_at',
    'destination_name',
    'destination_address',
    'gross_weight_kg',
    'tare_weight_kg',
    'weight_ticket_number',
    'weight_ticket_photo_url',
    'delivery_notes',
    'receiver_name',
    'receiver_signature_url',
    'receiver_signed_at',
    'cancellation_reason',
    'gps_distance_km',
    'source_parcel_id',
    'truck_id',
    'loader_id',
    'driver_id',
    'loader_operator_id',
    'loading_started_at',
    'loading_completed_at',
    'iteration_index',
    'client_id',
    'sync_version',
  ]),
  bale_loads: new Set([
    'id',
    'trip_id',
    'parcel_id',
    'loader_id',
    'operator_id',
    'bale_count',
    'loaded_at',
    'gps_lat',
    'gps_lon',
    'notes',
    'location_unverified',
    'farmtrack_event_id',
    'client_id',
    'sync_version',
  ]),
  bale_productions: new Set([
    'id',
    'parcel_id',
    'baler_id',
    'operator_id',
    'production_date',
    'bale_count',
    'avg_bale_weight_kg',
    'start_time',
    'end_time',
    'farmtrack_session_id',
    'updated_at',
    'sync_version',
  ]),
  fuel_logs: new Set([
    'id',
    'machine_id',
    'operator_id',
    'parcel_id',
    'logged_at',
    'fuel_type',
    'quantity_liters',
    'unit_price',
    'total_cost',
    'hourmeter_hrs',
    'is_full_tank',
    'receipt_photo_url',
    'notes',
    'client_id',
    'sync_version',
  ]),
  consumable_logs: new Set([
    'id',
    'machine_id',
    'operator_id',
    'parcel_id',
    'consumable_type',
    'description',
    'quantity',
    'unit',
    'unit_price',
    'total_cost',
    'logged_at',
    'receipt_photo_url',
    'updated_at',
    'client_id',
    'sync_version',
  ]),
  task_assignments: new Set([
    'id',
    'assignment_date',
    'machine_id',
    'parcel_id',
    'assigned_user_id',
    'priority',
    'sequence_order',
    'status',
    'parent_assignment_id',
    'destination_id',
    'estimated_start',
    'estimated_end',
    'actual_start',
    'actual_end',
    'notes',
    'updated_at',
    'sync_version',
  ]),
  machines: new Set([
    'id',
    'machine_type',
    'registration_plate',
    'internal_code',
    'make',
    'model',
    'year',
    'fuel_type',
    'tank_capacity_liters',
    'current_hourmeter_hrs',
    'max_payload_kg',
    'max_bale_count',
    'tare_weight_kg',
    'bales_per_hour_avg',
    'bale_weight_avg_kg',
    'reach_meters',
    'farmtrack_device_id',
    'sync_version',
  ]),
  parcels: new Set([
    'id',
    'code',
    'name',
    'owner_name',
    'owner_contact',
    'area_hectares',
    'boundary',
    'centroid',
    'address',
    'municipality',
    'notes',
    'harvest_status',
    'crop_type',
    'farmtrack_geofence_id',
    'farm_id',
    'sync_version',
  ]),
};

// NOTE: 'organization_id' is intentionally absent from ALLOWED_COLUMNS.
// It is injected server-side after column validation to prevent mobile
// clients from overriding or spoofing their organization scope.

/**
 * Column(s) recording which user "owns" a row, per syncable table. Used by
 * applyMutation to ensure only the owning operator (or an elevated role) can
 * UPDATE/DELETE a record, and that INSERT payloads cannot attribute a row to
 * a different user. A row is considered owned by the caller if ANY listed
 * column matches (e.g. a trip is owned by either its driver or its loader
 * operator). Tables absent from this map (machines, parcels) carry no
 * per-user ownership concept — org membership (already enforced by the org
 * guard on every write) is the only scope that applies.
 */
const OWNER_COLUMNS: Record<string, string[]> = {
  trips: ['driver_id', 'loader_operator_id'],
  bale_loads: ['operator_id'],
  bale_productions: ['operator_id'],
  fuel_logs: ['operator_id'],
  consumable_logs: ['operator_id'],
  task_assignments: ['assigned_user_id'],
};

/** Roles that may write/mutate any org member's rows (dispatch/ops staff). */
const ELEVATED_SYNC_ROLES = new Set(['admin', 'dispatcher', 'depot_manager']);

/**
 * F13: roles that work in the field. On the GENERIC push path they may only
 * INSERT into the tables below. Everything else a phone does has a dedicated,
 * validated REST endpoint (trip transitions, register-load, parcel/depot
 * creation, ...): the generic path writes columns straight into the row with no
 * state-machine check, so letting a driver `update` trips there meant writing
 * weights, bale counts and timestamps behind the machine's back — and `machines`
 * / `parcels` / `task_assignments` / `bale_loads` were fully writable and
 * deletable org-wide because they have no owner column to check. Dispatch staff
 * (admin, dispatcher) and super_admin are unaffected.
 */
const FIELD_SYNC_ROLES = new Set(['driver', 'loader_operator', 'baler_operator', 'depot_manager']);
const FIELD_ROLE_INSERT_TABLES = new Set(['bale_productions', 'fuel_logs', 'consumable_logs']);

/** Stable prefix for a mutation refused by the role allowlist above. */
export const SYNC_FORBIDDEN_CODE = 'SYNC_FORBIDDEN_FOR_ROLE';

/**
 * Stable marker for a mutation the DATABASE refused on its content — a value that
 * can never be accepted however often it is retried: a CHECK constraint (23514, e.g.
 * the quantity caps of migration 00106) or a number that overflows its NUMERIC
 * column (22003). Same text as mobile's `TERMINAL_REJECTION_ERROR`, which its
 * `requeueTransientFailed` already excludes, so the phone parks the row as failed
 * instead of re-sending it forever.
 */
export const SYNC_TERMINAL_REJECTION_CODE = 'TERMINAL_REJECTION';
const TERMINAL_PG_CODES: Record<string, string> = {
  '23514': 'check_violation',
  '22003': 'numeric_value_out_of_range',
};

/** The Postgres SQLSTATE of a driver error (postgres.js `code`), if any. */
function pgErrorInfo(err: unknown): { code?: string; constraint?: string } {
  const e = err as { code?: unknown; constraint_name?: unknown; cause?: unknown } | null;
  const src =
    e && typeof e.code === 'string'
      ? e
      : (e?.cause as { code?: unknown; constraint_name?: unknown } | undefined);
  return {
    code: typeof src?.code === 'string' ? src.code : undefined,
    constraint: typeof src?.constraint_name === 'string' ? src.constraint_name : undefined,
  };
}

/**
 * Mutations accepted per push. The phone sends at most 100 (`dequeue(100)`); the
 * body schema had no `.max()`, so one request could queue unbounded sequential
 * work (each mutation is several round trips) on a replica with 8 connections.
 */
const MAX_PUSH_MUTATIONS = 100;

/**
 * Pull safety window (F137/F142): re-send rows whose `sync_version` is up to this
 * many versions BELOW the device's cursor.
 *
 * `sync_version` comes from one global sequence stamped in a BEFORE trigger, but
 * rows become visible in COMMIT order, so a lower-versioned row can commit after
 * a higher-versioned one the phone already pulled — and a pure `> cursor` delta
 * then skips it forever (a bale load that never reaches its loader's phone). The
 * trips/task_assignments/parcels arms solve that with force-includes; the tables
 * that have no such arm (bale_*, fuel/consumable logs, machines) get this window
 * instead. Re-delivered rows are harmless: the phone upserts by id and its cursor
 * only ever moves forward (MAX). 0 disables. Tunable without a redeploy.
 */
const SYNC_SKEW_WINDOW = clampInt(
  // Empty = not set (Number('') would be 0 = window disabled).
  process.env.STRAWBOSS_SYNC_SKEW_WINDOW?.trim()
    ? Number(process.env.STRAWBOSS_SYNC_SKEW_WINDOW)
    : undefined,
  200,
  5000,
  0,
);

/**
 * Foreign-key columns whose value must belong to the caller's organization.
 * Enforced before INSERT so a mobile client cannot stitch references across
 * tenants (e.g. a bale_load whose parcel_id lives in another org).
 *
 * Keys not listed here are treated as opaque (e.g. `client_id` is the local
 * UUID identifier, not a database foreign key).
 */
const FK_ORG_CHECKS: Record<string, Record<string, string>> = {
  trips: {
    source_parcel_id: 'parcels',
    truck_id: 'machines',
    loader_id: 'machines',
    driver_id: 'users',
    loader_operator_id: 'users',
  },
  bale_loads: {
    trip_id: 'trips',
    parcel_id: 'parcels',
    loader_id: 'machines',
    operator_id: 'users',
  },
  bale_productions: {
    parcel_id: 'parcels',
    baler_id: 'machines',
    operator_id: 'users',
  },
  fuel_logs: {
    machine_id: 'machines',
    operator_id: 'users',
    parcel_id: 'parcels',
  },
  consumable_logs: {
    machine_id: 'machines',
    operator_id: 'users',
    parcel_id: 'parcels',
  },
  task_assignments: {
    machine_id: 'machines',
    parcel_id: 'parcels',
    assigned_user_id: 'users',
    parent_assignment_id: 'task_assignments',
    destination_id: 'delivery_destinations',
  },
  parcels: {
    farm_id: 'farms',
  },
  machines: {},
};

/**
 * Explicit column projection for delta pull, per table.
 *
 * The mobile SQLite schema is a subset of the server schema. `SELECT *` would
 * return server-only columns (organization_id, geometry, fraud_flags, ...) that
 * the local `trips` table lacks, and TripsRepo.upsert builds its INSERT from
 * Object.keys(row) — so an unknown column crashes the upsert. Projecting to
 * exactly the columns the mobile schema knows keeps pull safe. `id` and
 * `sync_version` are always required (record id + delta cursor).
 */
const PULL_COLUMNS: Record<string, string[]> = {
  trips: [
    'id',
    'trip_number',
    'status',
    'source_parcel_id',
    'destination_id',
    'destination_name',
    'destination_address',
    'truck_id',
    'driver_id',
    'loader_id',
    'loader_operator_id',
    'bale_count',
    'gross_weight_kg',
    'tare_weight_kg',
    'receiver_name',
    'loading_started_at',
    'loading_completed_at',
    'departure_at',
    'arrival_at',
    'delivered_at',
    'completed_at',
    'depot_operator_id',
    'depot_confirmed_at',
    'depot_operator_signature_url',
    // The driver's "se descarcă acum" state lives on this column — without it in
    // the pull his phone can only ever show "waiting" then "done".
    'depot_unload_started_at',
    'scale_broken',
    'parent_trip_id',
    'iteration_index',
    'created_at',
    'updated_at',
    'sync_version',
  ],
  bale_loads: [
    'id',
    'trip_id',
    'parcel_id',
    'loader_id',
    'operator_id',
    'bale_count',
    'loaded_at',
    'gps_lat',
    'gps_lon',
    'notes',
    'location_unverified',
    'created_at',
    'updated_at',
    'sync_version',
  ],
  bale_productions: [
    'id',
    'parcel_id',
    'baler_id',
    'operator_id',
    'production_date',
    'bale_count',
    'avg_bale_weight_kg',
    'start_time',
    'end_time',
    'created_at',
    'updated_at',
    'sync_version',
  ],
  fuel_logs: [
    'id',
    'machine_id',
    'operator_id',
    'parcel_id',
    'logged_at',
    'fuel_type',
    'quantity_liters',
    'hourmeter_hrs',
    'is_full_tank',
    'receipt_photo_url',
    'notes',
    'created_at',
    'updated_at',
    'sync_version',
  ],
  consumable_logs: [
    'id',
    'machine_id',
    'operator_id',
    'parcel_id',
    'consumable_type',
    'quantity',
    'unit',
    'logged_at',
    'receipt_photo_url',
    'created_at',
    'updated_at',
    'sync_version',
  ],
  task_assignments: [
    'id',
    'assignment_date',
    'machine_id',
    'parcel_id',
    'assigned_user_id',
    'priority',
    'sequence_order',
    'estimated_start',
    'estimated_end',
    'actual_start',
    'actual_end',
    'notes',
    'created_at',
    'updated_at',
    'sync_version',
  ],
  // `boundary` and `centroid` (PostGIS geometry) are intentionally excluded —
  // raw projection would surface WKB hex that the mobile layer cannot parse.
  // Geometry continues to be served through the REST parcels endpoint
  // (useCachedParcels), which serialises via ST_AsGeoJSON.
  parcels: [
    'id',
    'code',
    'name',
    'area_hectares',
    'municipality',
    'harvest_status',
    'crop_type',
    // Denormalized owning-farm name (00065) — lets the mobile field card show the
    // farm offline. A farm rename re-stamps the parcel's sync_version so it pulls.
    'farm_name',
    'created_at',
    'updated_at',
    'sync_version',
  ],
};

function validateColumnName(table: string, column: string): void {
  const allowed = ALLOWED_COLUMNS[table];
  if (!allowed || !allowed.has(column)) {
    throw new BadRequestException(`Column '${column}' is not allowed for sync on table '${table}'`);
  }
}

/**
 * Columns a push result (`data`, also cached in `sync_idempotency.result_data`)
 * carries: the same projection the phone gets on pull, plus the owner columns the
 * replay check reads. Never `*` — that would hand back server-only columns (a
 * trip's `public_sign_token`, fraud flags, geometry) to whoever pushed. Built
 * from hard-coded constants only, so it is safe to splice with `sql.raw`.
 */
function pushResultColumnsSql(table: string): ReturnType<typeof sql.raw> {
  const cols = new Set<string>(PULL_COLUMNS[table] ?? ['id', 'sync_version']);
  for (const c of OWNER_COLUMNS[table] ?? []) cols.add(c);
  return sql.raw([...cols].map((c) => `"${c}"`).join(', '));
}

@Injectable()
export class SyncService {
  private readonly logger = new Logger(SyncService.name);

  constructor(
    private readonly drizzleProvider: DrizzleProvider,
    private readonly features: FeaturesService,
    private readonly seasons: SeasonsService,
  ) {}

  /**
   * For every FK column declared in FK_ORG_CHECKS for `table` that is present
   * in `data` with a non-null UUID value, verify the referenced row lives in
   * the caller's organization. Throws BadRequestException on first mismatch.
   */
  private async validateForeignKeyOrgs(
    table: string,
    data: Record<string, unknown>,
    orgId: string,
  ): Promise<void> {
    const fkMap = FK_ORG_CHECKS[table];
    if (!fkMap) return;

    for (const [column, referencedTable] of Object.entries(fkMap)) {
      const value = data[column];
      if (value === null || value === undefined) continue;
      if (!isUuid(value)) continue;

      const result = await this.drizzleProvider.db.execute(
        sql`SELECT 1 FROM ${sql.raw(`"${referencedTable}"`)}
            WHERE id = ${value}::uuid
              AND organization_id = ${orgId}::uuid
              AND deleted_at IS NULL
            LIMIT 1`,
      );
      const rows = result as unknown as unknown[];
      if (rows.length === 0) {
        throw new BadRequestException(
          `Foreign key '${column}' references ${referencedTable}/${value} outside caller's organization`,
        );
      }
    }
  }

  private isElevatedSyncRole(callerRole?: string): boolean {
    return !!callerRole && ELEVATED_SYNC_ROLES.has(callerRole);
  }

  /**
   * For UPDATE/DELETE: fetch the existing row's owner column(s) and reject
   * unless the caller is the owner (equals ANY listed owner column) or holds
   * an elevated role. A row whose owner column(s) are all NULL (e.g. an
   * unassigned truck task_assignment, where the real owner lives on
   * trips.driver_id instead) has no per-user ownership to verify — the org
   * guard folded into the write's WHERE clause is the only scope that
   * applies. Missing/foreign-org rows are left for the write itself (and its
   * own org guard) to reject, so the error message stays consistent.
   */
  private async assertOwnership(
    table: string,
    recordId: string,
    orgId: string | null,
    callerId: string,
    callerRole: string | undefined,
  ): Promise<void> {
    const ownerColumns = OWNER_COLUMNS[table];
    if (!ownerColumns || ownerColumns.length === 0) return;
    if (this.isElevatedSyncRole(callerRole)) return;

    const colsSql = sql.raw(ownerColumns.map((c) => `"${c}"`).join(', '));
    const orgGuard = orgId !== null ? sql` AND organization_id = ${orgId}::uuid` : sql``;
    const result = await this.drizzleProvider.db.execute(
      sql`SELECT ${colsSql} FROM ${sql.raw(`"${table}"`)}
          WHERE id = ${recordId}${orgGuard}
          LIMIT 1`,
    );
    const rows = result as unknown as Record<string, unknown>[];
    const row = rows[0];
    if (!row) return;

    const ownerValues = ownerColumns
      .map((c) => row[c])
      .filter((v): v is string => v !== null && v !== undefined);
    if (ownerValues.length === 0) return;

    if (!ownerValues.includes(callerId)) {
      throw new BadRequestException(
        `Record ${recordId} in table '${table}' is not owned by the caller`,
      );
    }
  }

  /**
   * For an INSERT that hit an existing id (a replay whose first apply was lost,
   * or two replicas racing): report success ONLY when the existing row is the one
   * this insert would have written for this caller — an owner column equal to the
   * caller (or, for an elevated role, to the owner the payload itself named). A
   * row whose owner columns are all NULL, or owned by someone else, is NOT the
   * caller's: adopting it would confirm (and return) a row the caller never wrote.
   * Tables without an owner column rely on the org guard alone (only dispatch
   * staff may insert into them — F13). Pure — no query, so it is safe to call
   * inside the apply transaction.
   */
  private assertReplayRowOwnedBy(
    table: string,
    row: Record<string, unknown>,
    insertData: Record<string, unknown>,
    callerId: string,
    callerRole: string | undefined,
  ): void {
    const ownerColumns = OWNER_COLUMNS[table];
    if (!ownerColumns || ownerColumns.length === 0) return;
    const accepted = new Set<string>([callerId]);
    if (this.isElevatedSyncRole(callerRole)) {
      for (const c of ownerColumns) {
        const v = insertData[c];
        if (typeof v === 'string' && v.length > 0) accepted.add(v);
      }
    }
    const owned = ownerColumns.some((c) => {
      const v = row[c];
      return typeof v === 'string' && accepted.has(v);
    });
    if (!owned) {
      throw new BadRequestException(
        `Record ${String(row.id)} in table '${table}' already exists and is not owned by the caller`,
      );
    }
  }

  /**
   * For INSERT: reject a payload that attributes a row's owner column to a
   * user other than the caller, unless the caller holds an elevated role.
   */
  private assertInsertOwnership(
    table: string,
    data: Record<string, unknown>,
    callerId: string,
    callerRole: string | undefined,
  ): void {
    const ownerColumns = OWNER_COLUMNS[table];
    if (!ownerColumns || ownerColumns.length === 0) return;
    if (this.isElevatedSyncRole(callerRole)) return;

    for (const column of ownerColumns) {
      const value = data[column];
      if (value !== null && value !== undefined && value !== callerId) {
        throw new BadRequestException(
          `Cannot set '${column}' to another user on insert into '${table}'`,
        );
      }
    }
  }

  /**
   * Process a batch of offline mutations with idempotency.
   *
   * Each mutation is processed in isolation: a failure in one mutation
   * does NOT abort the batch. Instead, we return `status: 'failed'` with
   * an `error` message so the mobile client can mark that specific queue
   * entry as failed while letting the rest of the batch succeed.
   */
  async push(
    mutations: SyncMutation[],
    callerId: string,
    orgId: string | null = null,
    callerRole?: string,
  ): Promise<SyncResult[]> {
    // The "no org filter" branch below is reachable ONLY for an explicit
    // super_admin caller. A missing/null orgId for anyone else — including
    // elevated org roles (admin/dispatcher/depot_manager), or a forged/stale
    // identity that slipped past the guards — is rejected outright rather
    // than silently falling through to "no filter" (i.e. every org).
    if (callerRole !== 'super_admin' && !orgId) {
      throw new ForbiddenException('Missing organization context');
    }

    if (mutations.length > MAX_PUSH_MUTATIONS) {
      throw new BadRequestException(
        `Too many mutations in one push (max ${MAX_PUSH_MUTATIONS}, got ${mutations.length})`,
      );
    }

    const results: SyncResult[] = [];

    for (const mutation of mutations) {
      try {
        results.push(await this.applyMutation(mutation, orgId, callerId, callerRole));
      } catch (err: unknown) {
        const raw = err instanceof Error ? err.message : String(err);
        const pg = pgErrorInfo(err);
        const terminal = pg.code ? TERMINAL_PG_CODES[pg.code] : undefined;
        const message = terminal
          ? `${SYNC_TERMINAL_REJECTION_CODE}: ${terminal}${pg.constraint ? ` (${pg.constraint})` : ''}`
          : raw;
        this.logger.warn(
          `push mutation failed: table=${mutation.table} record=${mutation.recordId} ${terminal ? `${message} — ${raw}` : message}`,
        );
        results.push({
          table: mutation.table,
          recordId: mutation.recordId,
          status: 'failed',
          serverVersion: 0,
          data: null,
          error: message,
        });
      }
    }

    return results;
  }

  private async applyMutation(
    mutation: SyncMutation,
    orgId: string | null,
    callerId: string,
    callerRole: string | undefined,
  ): Promise<SyncResult> {
    if (!SYNCABLE_TABLES.has(mutation.table)) {
      throw new BadRequestException(`Table '${mutation.table}' is not syncable`);
    }

    // F13: field roles get insert-only access to three tables (see
    // FIELD_SYNC_ROLES). Returned, not thrown, so the refusal keeps its exact
    // text, stays out of the warn log, and the batch order is preserved.
    if (
      callerRole &&
      FIELD_SYNC_ROLES.has(callerRole) &&
      !(mutation.action === 'insert' && FIELD_ROLE_INSERT_TABLES.has(mutation.table))
    ) {
      return {
        table: mutation.table,
        recordId: mutation.recordId,
        status: 'failed',
        serverVersion: 0,
        data: null,
        error: `${SYNC_FORBIDDEN_CODE}: ${mutation.action} on ${mutation.table}`,
      };
    }

    // The server schema uses `uuid` primary keys; reject early with a clear
    // message so the client can stop retrying invalid rows generated by old
    // builds of the mobile app.
    if (!isUuid(mutation.recordId)) {
      throw new BadRequestException(`recordId '${mutation.recordId}' is not a valid UUID`);
    }

    /*
     * Per-mutation feature gate.
     *
     * A blanket `@RequireFeature` on the controller cannot work: one push
     * carries many mutation types, and rejecting the whole batch because one
     * row belongs to a disabled module would strand every unrelated record in
     * it.
     *
     * RETURN a failed result rather than throwing. The caller does catch and
     * convert throws, but returning keeps the error text exact so the phone can
     * recognise it — and it keeps this out of the warn log, since a disabled
     * feature is a configuration decision, not a fault.
     *
     * Nothing is lost: the row parks at `failed` in the device's queue (already
     * terminal — `dequeue()` selects only 'pending'), stays visible with a human
     * explanation, keeps its payload, and re-sends intact if the flag comes
     * back. `trips`, `task_assignments` and `machines` are deliberately absent
     * from the map — they are CORE.
     */
    const gated = SYNC_TABLE_FEATURES[mutation.table];
    if (gated && orgId && !isFeatureEnabled(await this.features.getDisabledForOrg(orgId), gated)) {
      return {
        table: mutation.table,
        recordId: mutation.recordId,
        status: 'failed',
        serverVersion: 0,
        data: null,
        error: `${FEATURE_DISABLED_CODE}: ${gated}`,
      };
    }

    /*
     * Closed-season guard.
     *
     * `bale_productions.production_date` is the ONLY business date in the whole
     * system chosen by the device rather than stamped with the server's NOW(),
     * so it is the only value that can land in an already-closed year. Guarding
     * only the REST controller was not enough: a baler operator never touches
     * `POST /bale-productions` — that route serves admin-web. The phone enqueues
     * `bale_productions` and it arrives HERE, on the generic table path, which
     * is the flow that actually carries field work.
     *
     * The error code matters as much as the check. `season_closed` is stable and
     * recognised by mobile's terminal-rejection list, so the entry fails ONCE,
     * visibly, and stops. Returning an unrecognised failure instead would put it
     * into quadratic backoff, where `purgeStale` destroys it after seven days —
     * turning a data-integrity bug into silent loss of the operator's work.
     */
    const seasonDateColumn = SYNC_TABLE_SEASON_DATE[mutation.table];
    if (seasonDateColumn && orgId) {
      const businessDate = (mutation.data as Record<string, unknown> | undefined)?.[
        seasonDateColumn
      ];
      if (typeof businessDate === 'string' && businessDate.length > 0) {
        try {
          await this.seasons.assertSeasonWritable(orgId, businessDate);
        } catch {
          return {
            table: mutation.table,
            recordId: mutation.recordId,
            status: 'failed',
            serverVersion: 0,
            data: null,
            error: SEASON_CLOSED_CODE,
          };
        }
      }
    }

    // 1. Idempotency check — org-scoped so a client cannot replay another
    // org's (client_id, table_name, record_id, client_version) tuple to read
    // back its cached result_data.
    const idempotencyOrgFilter =
      orgId !== null
        ? sql` AND organization_id = ${orgId}::uuid`
        : sql` AND organization_id IS NULL`;
    const existing = await this.drizzleProvider.db.execute(
      sql`SELECT server_version, result_data FROM sync_idempotency
          WHERE client_id = ${mutation.clientId}
            AND table_name = ${mutation.table}
            AND record_id = ${mutation.recordId}
            AND client_version = ${mutation.clientVersion}
            ${idempotencyOrgFilter}
          LIMIT 1`,
    );
    const existingRows = existing as unknown as Record<string, unknown>[];

    if (existingRows.length > 0) {
      return {
        table: mutation.table,
        recordId: mutation.recordId,
        status: 'skipped',
        serverVersion: existingRows[0].server_version as number,
        data: existingRows[0].result_data as Record<string, unknown> | null,
      };
    }

    // 2. Validate — read-only, and deliberately BEFORE the transaction below.
    // These helpers use the shared pool; holding a pooled connection inside an
    // open transaction while asking for a second one is how an 8-connection pool
    // deadlocks itself under a handful of concurrent pushes.
    const orgGuard = orgId !== null ? sql` AND organization_id = ${orgId}::uuid` : sql``;
    let insertData: Record<string, unknown> = {};
    const setClauses: ReturnType<typeof sql>[] = [sql`updated_at = NOW()`];

    if (mutation.action === 'insert') {
      // Build validated data first (column allowlist check).
      // sync_version is assigned by the set_sync_version() DB trigger.
      insertData = { ...mutation.data };
      delete insertData.sync_version;
      // The row's id IS the mutation's recordId: idempotency, the ON CONFLICT
      // replay check and the result all key on recordId, so a payload naming a
      // different id would conflict on one row and be checked against another.
      const dataId = insertData.id;
      if (
        dataId !== undefined &&
        dataId !== null &&
        String(dataId).toLowerCase() !== mutation.recordId.toLowerCase()
      ) {
        throw new BadRequestException(
          `data.id does not match recordId '${mutation.recordId}' on insert into '${mutation.table}'`,
        );
      }
      delete insertData.id;
      for (const col of Object.keys(insertData)) {
        validateColumnName(mutation.table, col);
      }

      // Ownership guard: a mobile client cannot attribute a new row to a
      // different user's owner column (e.g. insert a bale_load with someone
      // else's operator_id) unless the caller holds an elevated role.
      this.assertInsertOwnership(mutation.table, insertData, callerId, callerRole);

      // Cross-org FK guard: every foreign-key value referenced by this row
      // must point at a row in the same organization as the caller. Without
      // this, a mobile client could create rows that stitch tenants together.
      if (orgId !== null) {
        await this.validateForeignKeyOrgs(mutation.table, insertData, orgId);
      }

      // Inject organization_id server-side AFTER validation so mobile clients
      // cannot spoof it, and it never passes through the column allowlist check.
      if (orgId !== null && SYNCABLE_TABLES.has(mutation.table)) {
        insertData.organization_id = orgId;
      }
      // Always the recordId (validated as a UUID above), never a DB default —
      // otherwise ON CONFLICT (id) could never catch a replay.
      insertData.id = mutation.recordId;
    } else if (mutation.action === 'update') {
      // Ownership guard: only the owning operator (or an elevated role) may
      // update this record — prevents e.g. driver A editing driver B's trip.
      await this.assertOwnership(mutation.table, mutation.recordId, orgId, callerId, callerRole);

      // sync_version is bumped by the set_sync_version() DB trigger.
      if (orgId !== null) {
        await this.validateForeignKeyOrgs(mutation.table, mutation.data, orgId);
      }
      for (const [key, value] of Object.entries(mutation.data)) {
        if (key !== 'id' && key !== 'sync_version' && key !== 'updated_at') {
          validateColumnName(mutation.table, key);
          if (typeof value === 'object' && value !== null) {
            setClauses.push(sql`${sql.raw(`"${key}"`)} = ${JSON.stringify(value)}::jsonb`);
          } else {
            setClauses.push(sql`${sql.raw(`"${key}"`)} = ${value}`);
          }
        }
      }
    } else if (mutation.action === 'delete') {
      // Ownership guard: only the owning operator (or an elevated role) may
      // soft-delete this record.
      await this.assertOwnership(mutation.table, mutation.recordId, orgId, callerId, callerRole);
    }

    // 3. Apply + record idempotency in ONE transaction (F136/F141).
    //
    // They used to be three independent statements (the write, the trip's
    // bale_count recompute, the idempotency INSERT). A crash or a lost
    // connection between them left a row applied with NO idempotency record: the
    // phone's retry re-INSERTed the same id, hit the primary key, and got a
    // permanent "duplicate key" failure for work that had in fact succeeded. Now
    // the three commit together, and an INSERT of an id that already exists is a
    // no-op that reports `skipped` instead of an error.
    const outcome = await this.drizzleProvider.db.transaction(
      async (
        tx,
      ): Promise<{
        resultData: Record<string, unknown> | null;
        serverVersion: number;
        status: 'applied' | 'skipped';
      }> => {
        let resultData: Record<string, unknown> | null = null;
        let serverVersion = 0;
        let status: 'applied' | 'skipped' = 'applied';

        if (mutation.action === 'insert') {
          const finalColumns = Object.keys(insertData);
          const values = Object.values(insertData);

          const colsSql = sql.raw(finalColumns.map((c) => `"${c}"`).join(', '));
          const placeholders = values.map((v) =>
            typeof v === 'object' && v !== null ? sql`${JSON.stringify(v)}::jsonb` : sql`${v}`,
          );
          const valsSql = sql.join(placeholders, sql`, `);
          const resultColsSql = pushResultColumnsSql(mutation.table);

          const insertResult = await tx.execute(
            sql`INSERT INTO ${sql.raw(`"${mutation.table}"`)} (${colsSql})
                VALUES (${valsSql})
                ON CONFLICT (id) DO NOTHING
                RETURNING ${resultColsSql}`,
          );
          const rows = insertResult as unknown as Record<string, unknown>[];
          if (rows.length > 0) {
            resultData = rows[0];
          } else {
            // The id already exists: a previous attempt applied it but its
            // idempotency record never landed, or two replicas raced on the
            // same row. Success IF it is the caller's own row in the caller's
            // org — never reveal or adopt someone else's.
            const existingRow = (await tx.execute(
              sql`SELECT ${resultColsSql} FROM ${sql.raw(`"${mutation.table}"`)}
                  WHERE id = ${mutation.recordId}${orgGuard}
                  LIMIT 1`,
            )) as unknown as Record<string, unknown>[];
            if (existingRow.length === 0) {
              throw new BadRequestException(
                `Record ${mutation.recordId} already exists outside caller's organization`,
              );
            }
            this.assertReplayRowOwnedBy(
              mutation.table,
              existingRow[0],
              insertData,
              callerId,
              callerRole,
            );
            resultData = existingRow[0];
            status = 'skipped';
          }
          serverVersion = Number(resultData?.sync_version ?? 0);

          // Side-effect: when a bale_load lands via sync, keep the parent trip's
          // bale_count aggregate in sync with the loads (mirrors the behaviour of
          // BaleLoadsService.create when posted via the REST endpoint). Also run
          // for a duplicate: it heals a trip whose recompute was lost with the
          // old non-transactional flow.
          if (mutation.table === 'bale_loads') {
            const tripId = resultData?.trip_id as string | null | undefined;
            if (tripId) {
              const tripOrgFilter =
                orgId !== null ? sql`AND organization_id = ${orgId}::uuid` : sql``;
              await tx.execute(
                sql`UPDATE trips SET
                      bale_count = (
                        SELECT COALESCE(SUM(bale_count), 0)::int
                        FROM bale_loads
                        WHERE trip_id = ${tripId} AND deleted_at IS NULL
                      ),
                      updated_at = NOW()
                    WHERE id = ${tripId} ${tripOrgFilter}`,
              );
            }
          }
        } else if (mutation.action === 'update') {
          const setClause = sql.join(setClauses, sql`, `);
          // Org filter is folded into WHERE so the check is atomic with the write
          // (no TOCTOU window between guard SELECT and UPDATE).
          const updateResult = await tx.execute(
            sql`UPDATE ${sql.raw(`"${mutation.table}"`)}
                SET ${setClause}
                WHERE id = ${mutation.recordId}${orgGuard}
                RETURNING ${pushResultColumnsSql(mutation.table)}`,
          );
          const rows = updateResult as unknown as Record<string, unknown>[];
          if (rows.length === 0 && orgId !== null) {
            throw new BadRequestException(
              `Record ${mutation.recordId} does not belong to caller's organization`,
            );
          }
          resultData = rows[0] ?? null;
          serverVersion = Number(resultData?.sync_version ?? 0);
        } else if (mutation.action === 'delete') {
          // sync_version is bumped by the set_sync_version() DB trigger.
          const deleteResult = await tx.execute(
            sql`UPDATE ${sql.raw(`"${mutation.table}"`)}
                SET deleted_at = NOW(), updated_at = NOW()
                WHERE id = ${mutation.recordId}${orgGuard}
                RETURNING sync_version`,
          );
          const deleteRows = deleteResult as unknown as Record<string, unknown>[];
          if (deleteRows.length === 0 && orgId !== null) {
            throw new BadRequestException(
              `Record ${mutation.recordId} does not belong to caller's organization`,
            );
          }
          serverVersion = Number(deleteRows[0]?.sync_version ?? 0);
        }

        // Record in the idempotency table so future retries are fast no-ops.
        // organization_id is stored so the lookup above can be org-scoped.
        // ON CONFLICT: two replicas may have raced the same (client, table,
        // record, version); the loser must not turn a success into an error.
        await tx.execute(
          sql`INSERT INTO sync_idempotency (
            client_id, table_name, record_id, client_version,
            server_version, result_data, organization_id
          ) VALUES (
            ${mutation.clientId}, ${mutation.table}, ${mutation.recordId},
            ${mutation.clientVersion}, ${serverVersion},
            ${resultData ? JSON.stringify(resultData) : null}::jsonb,
            ${orgId !== null ? sql`${orgId}::uuid` : sql`NULL`}
          )
          ON CONFLICT DO NOTHING`,
        );

        return { resultData, serverVersion, status };
      },
    );

    return {
      table: mutation.table,
      recordId: mutation.recordId,
      status: outcome.status,
      serverVersion: outcome.serverVersion,
      data: outcome.resultData,
    };
  }

  /**
   * Delta sync: for each table, return records with sync_version > requested
   * version, as a flat `SyncResult[]` the mobile client applies row-by-row.
   *
   * sync_version is a globally monotonic value (set_sync_version() trigger), so
   * `> sinceVersion` reliably yields every change the device has not yet seen.
   */
  async pull(
    tables: Record<string, number>,
    _callerId?: string,
    orgId: string | null = null,
    supportsTombstones = false,
    callerRole?: string,
    activeSeasonYear?: number | null,
  ): Promise<SyncResponse> {
    // Resolved once per pull, not per table — see the note on extraSelect below.
    const mannedConfirmEnabled = orgId
      ? isFeatureEnabled(await this.features.getDisabledForOrg(orgId), 'depot.manned_confirm')
      : true;
    // The "no org filter" branch below is reachable ONLY for an explicit
    // super_admin caller. A missing/null orgId for anyone else — including a
    // forged or stale identity that slipped past the guards — is rejected
    // outright rather than silently falling through to "no filter" (i.e.
    // every org's data dumped to the caller).
    if (callerRole !== 'super_admin' && !orgId) {
      throw new ForbiddenException('Missing organization context');
    }

    const results: SyncResult[] = [];
    const deletions: SyncTombstone[] = [];

    // Feature-flag the tombstone branch so we can revert to today's legacy
    // behaviour instantly without redeploy if anything misbehaves in prod.
    const tombstonesEnabled =
      supportsTombstones && process.env.STRAWBOSS_SYNC_TOMBSTONES_ENABLED !== 'false';

    const orgFilter = orgId !== null ? sql` AND organization_id = ${orgId}::uuid` : sql``;

    // Tables that carry a deleted_at column and must be filtered.
    const TABLES_WITH_SOFT_DELETE = new Set([
      'trips',
      'bale_loads',
      'bale_productions',
      'fuel_logs',
      'consumable_logs',
      'task_assignments',
      'parcels',
      'machines',
    ]);

    for (const [table, sinceVersion] of Object.entries(tables)) {
      if (!SYNCABLE_TABLES.has(table)) {
        continue;
      }
      const pullColumns = PULL_COLUMNS[table];
      if (!pullColumns) {
        continue;
      }

      // Add user-scoped WHERE clause for tables with ownership
      let ownerFilter = sql``;
      if (_callerId && table === 'trips') {
        if (callerRole === 'depot_manager') {
          const userOrgFilter = orgId !== null ? sql` AND organization_id = ${orgId}::uuid` : sql``;
          ownerFilter = sql` AND destination_id = (
            SELECT assigned_delivery_destination_id FROM users
            WHERE id = ${_callerId}::uuid AND deleted_at IS NULL${userOrgFilter}
          )`;
        } else {
          ownerFilter = sql` AND (driver_id = ${_callerId}::uuid OR loader_operator_id = ${_callerId}::uuid)`;
        }
      } else if (
        _callerId &&
        (table === 'bale_loads' ||
          table === 'bale_productions' ||
          table === 'fuel_logs' ||
          table === 'consumable_logs')
      ) {
        ownerFilter = sql` AND operator_id = ${_callerId}::uuid`;
      }

      const isSoftDeleteTable = TABLES_WITH_SOFT_DELETE.has(table);
      // Legacy clients keep getting the original filter (no deleted rows ever).
      // New clients (capability header) see soft-deleted rows so we can emit
      // them as tombstones below.
      const softDeleteFilter =
        isSoftDeleteTable && !tombstonesEnabled ? sql` AND deleted_at IS NULL` : sql``;

      // Build the column projection. When emitting tombstones we additionally
      // need `deleted_at` so we can partition live rows vs deletions.
      const projectedColumns =
        isSoftDeleteTable && tombstonesEnabled ? [...pullColumns, 'deleted_at'] : pullColumns;
      // projectedColumns is built from hard-coded constants — safe to sql.raw.
      const colsSql = sql.raw(projectedColumns.map((c) => `"${c}"`).join(', '));
      // trips carry a computed read-model flag: does the destination depot have a
      // depot_manager assigned? Drives the driver app's read-only delivery view.
      // It is NOT a stored column, so it is appended as an expression here rather
      // than listed in PULL_COLUMNS (the mobile trips schema mirrors it).
      // ANDed with the feature flag for the same liveness reason as
      // TripsService.findById: the driver's app hides its own confirm button
      // when this is true, so a disabled `depot.manned_confirm` must hand the
      // button back on the very next pull instead of stranding the trip.
      //
      // The same subquery also yields the operator's name and phone: a driver
      // parked at the ramp with nothing but an hourglass has no way to chase the
      // person who is supposed to unload him. Correlated scalar subqueries rather
      // than a LATERAL because this expression is spliced into a projection whose
      // FROM clause is built elsewhere.
      const depotOperatorFilter = sql`
        du.assigned_delivery_destination_id = "trips".destination_id
          AND du.organization_id = "trips".organization_id
          AND du.role = 'depot_manager'::user_role
          AND du.deleted_at IS NULL`;
      const extraSelect =
        table === 'trips'
          ? sql`, (EXISTS(
              SELECT 1 FROM users du WHERE ${depotOperatorFilter}
            ) AND ${mannedConfirmEnabled}) AS destination_has_operator,
            (SELECT du.full_name FROM users du WHERE ${depotOperatorFilter}
              ORDER BY du.created_at ASC LIMIT 1) AS destination_operator_name,
            (SELECT du.phone FROM users du WHERE ${depotOperatorFilter}
              ORDER BY du.created_at ASC LIMIT 1) AS destination_operator_phone`
          : sql``;
      // Delta by version, EXCEPT for tables where an out-of-order commit can
      // strand a row behind the cursor forever: sync_version is stamped by a
      // global sequence in a BEFORE-UPDATE trigger, so two rows updated in the
      // same instant can commit out of order — a lower-versioned row committing
      // after a higher-versioned one the device already pulled. With a pure
      // `> cursor` delta that lower-versioned row is skipped forever (observed:
      // an in_transit trip at v21890 stranded behind a completed trip at
      // v21891). Force-including the operationally-relevant slice of these
      // tables every pull (a handful of rows) makes that impossible; history
      // (completed/cancelled trips, past-day assignments) stays delta-only.
      //
      // The trips arm above fixes that production incident directly and must
      // stay exactly as-is — do not add ownership/org narrowing to it.
      let versionFilter: ReturnType<typeof sql>;
      // Cursor minus the skew window (never below 0) — see SYNC_SKEW_WINDOW.
      const skewedSince = Math.max(0, sinceVersion - SYNC_SKEW_WINDOW);
      if (table === 'trips') {
        // F38: the force-include arm is for LIVE work. A soft-deleted trip that
        // still carries a non-terminal status (a deleted `planned` plan — every
        // un-planned aux transport, every deleted own-fleet plan) matched
        // `status NOT IN (...)` forever, so its tombstone was re-sent on every
        // pull to every driver/loader, for ever. Its tombstone still reaches the
        // phone exactly once through the version arm (the delete bumps
        // sync_version), and the skew window covers an out-of-order commit.
        versionFilter = sql`(sync_version > ${skewedSince} OR (status NOT IN ('completed', 'cancelled') AND deleted_at IS NULL))`;
      } else if (table === 'task_assignments') {
        // Legacy arm: force-include every one of *today's* org assignments on
        // every pull, regardless of who they belong to. That is 12-40 KB of
        // JSON downloaded by every phone, on every pull, for assignments that
        // are not theirs. Narrow the force-include arm (never the
        // sync_version arm, which still lets real edits flow through) to the
        // caller's own slice for non-elevated roles; admin/dispatcher/
        // depot_manager keep the org-wide arm they rely on for planning
        // views (isElevatedSyncRole).
        //
        // Truck task_assignments have a NULL assigned_user_id — the actual
        // owner hangs off trips.driver_id / trips.loader_operator_id instead
        // (see the OWNER_COLUMNS/FK_ORG_CHECKS comments) — hence the
        // machine_id (driver's assigned truck) and trip_id (linked trip,
        // added in migration 00029) arms below, not just assigned_user_id.
        //
        // Kill-switch: STRAWBOSS_SYNC_TA_OWNER_SCOPE=false reverts to the
        // org-wide arm instantly, no redeploy. No tombstone/deletion is
        // emitted by this narrowing, so a phone that already holds a wider
        // set of rows locally simply stops receiving further updates for the
        // ones outside its scope going forward — safe for already-synced
        // clients and for old app builds alike.
        const ownerScopeEnabled =
          process.env.STRAWBOSS_SYNC_TA_OWNER_SCOPE !== 'false' &&
          !this.isElevatedSyncRole(callerRole);
        if (_callerId && ownerScopeEnabled) {
          versionFilter = sql`(sync_version > ${sinceVersion} OR (assignment_date = ${todayInRomania()}::date AND (
              assigned_user_id = ${_callerId}::uuid
              OR machine_id = (SELECT assigned_machine_id FROM users WHERE id = ${_callerId}::uuid AND deleted_at IS NULL)
              OR trip_id IN (
                SELECT t.id FROM trips t
                WHERE (t.driver_id = ${_callerId}::uuid OR t.loader_operator_id = ${_callerId}::uuid)
                  AND t.deleted_at IS NULL
                  AND t.status NOT IN ('completed', 'cancelled')
              )
            )))`;
        } else {
          versionFilter = sql`(sync_version > ${sinceVersion} OR assignment_date = ${todayInRomania()}::date)`;
        }
      } else if (table === 'parcels') {
        // sync_version alone cannot carry *visibility* changes: a parcel can
        // become relevant to a phone (it is assigned in today's task, or it
        // is the source parcel of an active trip) without the parcel row
        // itself ever changing. Force-include the ids currently referenced
        // by the caller's org so those flow even though their own
        // sync_version predates the cursor. Legacy mobile builds send
        // since=0, so `sync_version > 0` already matches every org parcel —
        // this arm is then a no-op and behaviour is unchanged for them.
        const taOrgFilter = orgId !== null ? sql` AND ta.organization_id = ${orgId}::uuid` : sql``;
        const tripOrgFilter = orgId !== null ? sql` AND t.organization_id = ${orgId}::uuid` : sql``;
        versionFilter = sql`(sync_version > ${sinceVersion} OR id IN (
            SELECT ta.parcel_id FROM task_assignments ta
            WHERE ta.assignment_date = ${todayInRomania()}::date AND ta.parcel_id IS NOT NULL AND ta.deleted_at IS NULL${taOrgFilter}
            UNION
            SELECT t.source_parcel_id FROM trips t
            WHERE t.status NOT IN ('completed', 'cancelled') AND t.source_parcel_id IS NOT NULL AND t.deleted_at IS NULL${tripOrgFilter}
          ))`;
      } else {
        versionFilter = sql`sync_version > ${skewedSince}`;
      }
      const result = await this.drizzleProvider.db.execute(
        sql`SELECT ${colsSql}${extraSelect} FROM ${sql.raw(`"${table}"`)}
            WHERE ${versionFilter} ${ownerFilter}${softDeleteFilter}${orgFilter}
            ORDER BY sync_version ASC
            LIMIT 1000`,
      );
      const rows = result as unknown as Record<string, unknown>[];

      let liveCount = 0;
      let tombstoneCount = 0;

      for (const row of rows) {
        const deletedAt = row.deleted_at;
        const serverVersion = Number(row.sync_version ?? 0);

        // Tombstone path: only for clients that advertised the capability AND
        // tables that actually carry `deleted_at`. Older clients never reach
        // this branch because soft-deleted rows are filtered out above.
        if (isSoftDeleteTable && tombstonesEnabled && deletedAt != null) {
          deletions.push({
            table,
            recordId: row.id as string,
            serverVersion,
            deletedAt: deletedAt instanceof Date ? deletedAt.toISOString() : (deletedAt as string),
          });
          tombstoneCount++;
          continue;
        }

        // Live row path (unchanged). `sync_version` is surfaced via
        // `serverVersion` and `deleted_at` must NOT leak into `data` — the
        // mobile SQLite schema is a subset and would crash the upsert.
        const data = { ...row };
        delete data.sync_version;
        delete data.deleted_at;
        results.push({
          table,
          recordId: row.id as string,
          status: 'applied',
          serverVersion,
          data,
        });
        liveCount++;
      }

      if (rows.length > 0) {
        this.logger.log(
          `sync pull: table=${table} since=${sinceVersion} returned=${liveCount} tombstones=${tombstoneCount}`,
        );
      }
    }

    return {
      results,
      serverTime: new Date().toISOString(),
      // Omit `deletions` entirely for legacy clients so the wire shape stays
      // byte-identical to today's response.
      ...(tombstonesEnabled ? { deletions } : {}),
      // Likewise omitted when the org has never closed a season: absent means
      // "seasons are not in play here", which is what an untouched tenant is.
      // NOTE: this is informational. The pull itself is deliberately NOT
      // season-filtered — see the force-include arm above, which exists because
      // an out-of-order sync_version once stranded an in_transit trip forever.
      // Hiding rows here would recreate that class of bug, and the monotonic
      // client cursor would give no signal that it had happened.
      ...(activeSeasonYear != null ? { activeSeasonYear } : {}),
    };
  }

  /**
   * Return last processed version per table for a given client.
   */
  async status(clientId: string) {
    const result = await this.drizzleProvider.db.execute(
      sql`SELECT table_name, MAX(server_version) as last_version
          FROM sync_idempotency
          WHERE client_id = ${clientId}
          GROUP BY table_name`,
    );
    const rows = result as unknown as {
      table_name: string;
      last_version: number;
    }[];

    const status: Record<string, number> = {};
    for (const row of rows) {
      status[row.table_name] = row.last_version;
    }

    return { clientId, tables: status };
  }
}
