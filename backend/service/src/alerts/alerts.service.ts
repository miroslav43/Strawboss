import { Injectable, NotFoundException } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { DrizzleProvider } from '../database/drizzle.provider';
import { clampInt } from '../common/clamp';
import type { AlertDraft } from '@strawboss/domain';
import { isFeatureEnabled } from '@strawboss/types';
import { FeaturesService } from '../features/features.service';

/** All alert columns aliased to camelCase so the API is consistent. */
const ALERT_COLS = sql`
  id,
  category,
  severity,
  title,
  description,
  related_table        AS "relatedTable",
  related_record_id    AS "relatedRecordId",
  trip_id              AS "tripId",
  machine_id           AS "machineId",
  data,
  is_acknowledged      AS "isAcknowledged",
  acknowledged_by      AS "acknowledgedBy",
  acknowledged_at      AS "acknowledgedAt",
  resolution_notes     AS "resolutionNotes",
  organization_id      AS "organizationId",
  created_at           AS "createdAt",
  updated_at           AS "updatedAt"
`;

/** Default / ceiling for the alert list endpoints (F111). The TopBar badge shows "99+". */
const ALERTS_DEFAULT_LIMIT = 100;
const ALERTS_MAX_LIMIT = 200;

@Injectable()
export class AlertsService {
  constructor(
    private readonly drizzleProvider: DrizzleProvider,
    private readonly features: FeaturesService,
  ) {}

  async list(
    orgId: string | null,
    filters?: {
      category?: string;
      severity?: string;
      isAcknowledged?: string;
      limit?: number;
    },
  ) {
    // Fail closed: an org-less caller must never see every tenant's alerts.
    if (!orgId) return [];
    const limit = clampInt(filters?.limit, ALERTS_DEFAULT_LIMIT, ALERTS_MAX_LIMIT, 1);
    const conditions: ReturnType<typeof sql>[] = [sql`organization_id = ${orgId}::uuid`];

    if (filters?.category) {
      conditions.push(sql`category = ${filters.category}`);
    }
    if (filters?.severity) {
      conditions.push(sql`severity = ${filters.severity}`);
    }
    if (filters?.isAcknowledged !== undefined) {
      const ack = filters.isAcknowledged === 'true';
      conditions.push(sql`is_acknowledged = ${ack}`);
    }

    const where = sql.join(conditions, sql` AND `);
    const result = await this.drizzleProvider.db.execute(
      sql`SELECT ${ALERT_COLS} FROM alerts WHERE ${where} ORDER BY created_at DESC LIMIT ${limit}`,
    );
    return result;
  }

  /**
   * Newest-first, capped (F111). The cap is deliberately the same 100 the TopBar badge
   * already saturates at ("99+"), so the admin UI is unchanged while the payload stops
   * growing with every alert nobody acknowledges.
   */
  async listUnacknowledged(orgId: string | null, limit?: number) {
    if (!orgId) return [];
    const cap = clampInt(limit, ALERTS_DEFAULT_LIMIT, ALERTS_MAX_LIMIT, 1);
    const result = await this.drizzleProvider.db.execute(
      sql`SELECT ${ALERT_COLS} FROM alerts
          WHERE is_acknowledged = false AND organization_id = ${orgId}::uuid
          ORDER BY created_at DESC LIMIT ${cap}`,
    );
    return result;
  }

  async acknowledge(id: string, userId: string, orgId: string | null) {
    const conditions: ReturnType<typeof sql>[] = [sql`id = ${id}`];
    if (orgId) {
      conditions.push(sql`organization_id = ${orgId}::uuid`);
    }
    const where = sql.join(conditions, sql` AND `);

    const existing = await this.drizzleProvider.db.execute(
      sql`SELECT id FROM alerts WHERE ${where} LIMIT 1`,
    );
    const rows = existing as unknown as Record<string, unknown>[];
    if (!rows.length) {
      throw new NotFoundException(`Alert ${id} not found`);
    }

    const updateConditions: ReturnType<typeof sql>[] = [sql`id = ${id}::uuid`];
    if (orgId !== null) updateConditions.push(sql`organization_id = ${orgId}::uuid`);
    const updateWhere = sql.join(updateConditions, sql` AND `);
    const result = await this.drizzleProvider.db.execute(sql`
      UPDATE alerts
      SET is_acknowledged = true,
          acknowledged_at = NOW(),
          acknowledged_by = ${userId}::uuid,
          updated_at = NOW()
      WHERE ${updateWhere}
      RETURNING ${ALERT_COLS}
    `);
    const updated = result as unknown as Record<string, unknown>[];
    return updated[0];
  }

  async create(orgId: string | null, dto: Record<string, unknown>) {
    const result = await this.drizzleProvider.db.execute(
      sql`INSERT INTO alerts (id, category, severity, title, description, machine_id, organization_id, created_at, updated_at)
      VALUES (
        gen_random_uuid(),
        ${dto.category},
        ${(dto.severity as string) || 'medium'},
        ${dto.title},
        ${dto.description},
        ${(dto.machineId as string) || null},
        ${orgId ? sql`${orgId}::uuid` : sql`NULL`},
        NOW(), NOW()
      )
      RETURNING ${ALERT_COLS}`,
    );
    const created = result as unknown as Record<string, unknown>[];
    return created[0];
  }

  /**
   * Plan C — factory for `truck_idle` system alerts (one per truck per idle
   * window). Caller (TruckIdleProcessor) already dedups by checking for an
   * unacknowledged alert in the last 60 min; this method just inserts.
   */
  async createTruckIdleAlert(args: {
    truckId: string;
    truckCode: string;
    idleMinutes: number;
    completedAt: string;
    orgId: string | null;
    /** 'idle_timeout' = periodic scan; 'loader_declined' = loader released it. */
    reason?: 'idle_timeout' | 'loader_declined';
  }) {
    const reason = args.reason ?? 'idle_timeout';
    const title = reason === 'loader_declined' ? 'Camion eliberat' : 'Camion inactiv';
    const description =
      reason === 'loader_declined'
        ? `Loaderul a refuzat rechemarea — camionul ${args.truckCode} e liber.`
        : `Camionul ${args.truckCode} stă inactiv de ${args.idleMinutes} min.`;
    const result = await this.drizzleProvider.db.execute(
      sql`INSERT INTO alerts (
        category, severity, title, description,
        machine_id, data, is_acknowledged, organization_id
      ) VALUES (
        'system'::alert_category, 'medium'::alert_severity,
        ${title},
        ${description},
        ${args.truckId}::uuid,
        jsonb_build_object(
          'kind', 'truck_idle',
          'reason', ${reason}::text,
          'idleMinutes', ${args.idleMinutes},
          'completedAt', ${args.completedAt}
        ),
        false,
        ${args.orgId ? sql`${args.orgId}::uuid` : sql`NULL`}
      ) RETURNING ${ALERT_COLS}`,
    );
    const created = result as unknown as Record<string, unknown>[];
    return created[0];
  }

  /**
   * Anomaly alert raised when a loader confirms a field is done but fewer bales
   * were loaded than the baler produced. Deduped per parcel: skip if an
   * unacknowledged mismatch alert for the same parcel already exists, so a
   * re-visit does not spam duplicates.
   */
  async createParcelMismatchAlert(args: {
    parcelId: string;
    parcelName?: string | null;
    produced: number;
    loaded: number;
    orgId: string;
  }) {
    const existing = await this.drizzleProvider.db.execute(
      sql`SELECT id FROM alerts
          WHERE related_table = 'parcels'
            AND related_record_id = ${args.parcelId}::uuid
            AND category = 'anomaly'
            AND is_acknowledged = false
            AND organization_id = ${args.orgId}::uuid
          LIMIT 1`,
    );
    if ((existing as unknown as Record<string, unknown>[]).length > 0) {
      return (existing as unknown as Record<string, unknown>[])[0];
    }
    const missing = Math.max(0, args.produced - args.loaded);
    const lossPct = args.produced > 0 ? (missing / args.produced) * 100 : 0;
    const severity = lossPct > 10 ? 'high' : 'medium';
    const label = args.parcelName ?? args.parcelId;
    const result = await this.drizzleProvider.db.execute(
      sql`INSERT INTO alerts (
        category, severity, title, description,
        related_table, related_record_id, data, is_acknowledged, organization_id
      ) VALUES (
        'anomaly'::alert_category, ${severity}::alert_severity,
        'Câmp neîncărcat complet',
        ${`Parcela ${label}: produși ${args.produced}, încărcați ${args.loaded}, lipsă ${missing}.`},
        'parcels', ${args.parcelId}::uuid,
        jsonb_build_object(
          'kind', 'parcel_load_mismatch',
          'parcelId', ${args.parcelId}::text,
          'produced', ${args.produced},
          'loaded', ${args.loaded},
          'missing', ${missing}
        ),
        false,
        ${args.orgId}::uuid
      ) RETURNING ${ALERT_COLS}`,
    );
    return (result as unknown as Record<string, unknown>[])[0];
  }

  /**
   * Fraud/loss alert raised when the depot operator confirms a different bale
   * count than was loaded for the trip. A shortfall (delivered < loaded) means
   * bales went missing in transit → severity 'critical'; a surplus is a likely
   * miscount → 'high'. The trip still completes (variant B); this only surfaces
   * the discrepancy in admin. Deduped per (trip, fraud) so a retry of the
   * confirmation does not spawn duplicates.
   */
  async createBaleMismatchAlert(args: {
    tripId: string;
    truckId: string | null;
    truckLabel?: string | null;
    depotName?: string | null;
    loaded: number;
    delivered: number;
    orgId: string | null;
  }) {
    /*
     * Quiet return, not a throw. The caller (confirmDepotDelivery) has already
     * COMPLETED the trip by this point and wraps this in a try/catch — a
     * mismatch deliberately does not block delivery. Throwing here would be
     * caught and logged as a failure, which is a lie: the org simply does not
     * buy fraud detection.
     */
    if (
      args.orgId &&
      !isFeatureEnabled(await this.features.getDisabledForOrg(args.orgId), 'analytics.fraud')
    ) {
      return undefined;
    }
    const existing = await this.drizzleProvider.db.execute(
      sql`SELECT id FROM alerts
          WHERE trip_id = ${args.tripId}::uuid
            AND category = 'fraud'
            AND data->>'kind' = 'delivery_bale_mismatch'
            AND is_acknowledged = false
            AND organization_id IS NOT DISTINCT FROM ${args.orgId ? sql`${args.orgId}::uuid` : sql`NULL`}
          LIMIT 1`,
    );
    if ((existing as unknown as Record<string, unknown>[]).length > 0) {
      return (existing as unknown as Record<string, unknown>[])[0];
    }
    const diff = args.delivered - args.loaded;
    const missing = Math.max(0, -diff);
    const surplus = Math.max(0, diff);
    const severity = missing > 0 ? 'critical' : 'high';
    const truck = args.truckLabel ?? 'camion';
    const depot = args.depotName ?? 'depozit';
    const description =
      missing > 0
        ? `Încărcate ${args.loaded}, confirmate la ${depot} ${args.delivered} — lipsă ${missing} baloți (${truck}).`
        : `Încărcate ${args.loaded}, confirmate la ${depot} ${args.delivered} — ${surplus} baloți în plus (${truck}).`;
    const result = await this.drizzleProvider.db.execute(
      sql`INSERT INTO alerts (
        category, severity, title, description,
        trip_id, related_table, related_record_id, machine_id,
        data, is_acknowledged, organization_id
      ) VALUES (
        'fraud'::alert_category, ${severity}::alert_severity,
        'Nepotrivire baloți la livrare',
        ${description},
        ${args.tripId}::uuid, 'trips', ${args.tripId}::uuid,
        ${args.truckId ? sql`${args.truckId}::uuid` : sql`NULL`},
        jsonb_build_object(
          'kind', 'delivery_bale_mismatch',
          'loaded', ${args.loaded},
          'delivered', ${args.delivered},
          'missing', ${missing},
          'surplus', ${surplus}
        ),
        false,
        ${args.orgId ? sql`${args.orgId}::uuid` : sql`NULL`}
      ) RETURNING ${ALERT_COLS}`,
    );
    return (result as unknown as Record<string, unknown>[])[0];
  }

  /**
   * Raised when a depot operator acted on a truck whose GPS could NOT be checked
   * against the depot perimeter — no fix in the last 15 minutes, or a fix outside
   * confirm_radius_m — and explicitly took the override.
   *
   * This is a review signal, not a block. Refusing the action outright is what it
   * replaces, and that stranded real deliveries every time a truck's phone went
   * into deep Doze at the ramp. Authorization was still enforced (the operator
   * runs that depot); only the anti-fraud location assertion was waived, so the
   * severity is 'high' rather than 'critical'.
   *
   * Deduped per (trip, fraud) so a retried confirmation does not spawn copies.
   */
  async createDepotOverrideAlert(args: {
    tripId: string;
    truckId: string | null;
    truckLabel?: string | null;
    depotName?: string | null;
    orgId: string | null;
  }) {
    // Quiet return, mirroring createBaleMismatchAlert: the caller has already
    // moved the trip and wraps this in a try/catch — throwing here would be
    // logged as a failure, which is a lie. The org simply does not buy fraud
    // detection.
    if (
      args.orgId &&
      !isFeatureEnabled(await this.features.getDisabledForOrg(args.orgId), 'analytics.fraud')
    ) {
      return undefined;
    }
    const existing = await this.drizzleProvider.db.execute(
      sql`SELECT id FROM alerts
          WHERE trip_id = ${args.tripId}::uuid
            AND category = 'fraud'
            AND data->>'kind' = 'depot_confirm_unverified'
            AND is_acknowledged = false
            AND organization_id IS NOT DISTINCT FROM ${args.orgId ? sql`${args.orgId}::uuid` : sql`NULL`}
          LIMIT 1`,
    );
    if ((existing as unknown as Record<string, unknown>[]).length > 0) {
      return (existing as unknown as Record<string, unknown>[])[0];
    }
    const truck = args.truckLabel ?? 'camion';
    const depot = args.depotName ?? 'depozit';
    const result = await this.drizzleProvider.db.execute(
      sql`INSERT INTO alerts (
        category, severity, title, description,
        trip_id, related_table, related_record_id, machine_id,
        data, is_acknowledged, organization_id
      ) VALUES (
        'fraud'::alert_category, 'high'::alert_severity,
        'Confirmare la depozit fără verificare GPS',
        ${`Operatorul a confirmat livrarea la ${depot} fără ca poziția camionului (${truck}) să poată fi verificată în perimetru.`},
        ${args.tripId}::uuid, 'trips', ${args.tripId}::uuid,
        ${args.truckId ? sql`${args.truckId}::uuid` : sql`NULL`},
        jsonb_build_object('kind', 'depot_confirm_unverified'),
        false,
        ${args.orgId ? sql`${args.orgId}::uuid` : sql`NULL`}
      ) RETURNING ${ALERT_COLS}`,
    );
    return (result as unknown as Record<string, unknown>[])[0];
  }

  async createFromDraft(draft: AlertDraft, orgId: string) {
    /*
     * The single chokepoint for every job-generated alert (alert-evaluation,
     * reconciliation, truck-idle), so gating here covers all of them at once
     * instead of patching each processor.
     *
     * Returns quietly instead of throwing: these callers run OUTSIDE any
     * request, inside BullMQ loops that iterate every org. An exception would
     * abort the whole run and starve the organizations that still want alerts.
     */
    const disabledFeatures = await this.features.getDisabledForOrg(orgId);
    if (!isFeatureEnabled(disabledFeatures, 'analytics.alerts')) {
      return [];
    }
    // Fraud is a separate purchase from alerting in general, and every
    // job-side fraud producer (timing anomaly, reconciliation) funnels through
    // here — so one line covers them all, on the lookup already made above.
    if (draft.category === 'fraud' && !isFeatureEnabled(disabledFeatures, 'analytics.fraud')) {
      return [];
    }
    // Skip insert if an unacknowledged alert with the same (trip_id, category)
    // already exists — the evaluation job runs every 15 minutes and would
    // otherwise spam duplicates for the same persistent anomaly.
    if (draft.tripId) {
      const existing = await this.drizzleProvider.db.execute(
        sql`SELECT id FROM alerts
            WHERE trip_id = ${draft.tripId}::uuid
              AND category = ${draft.category}
              AND is_acknowledged = false
              AND organization_id = ${orgId}::uuid
            LIMIT 1`,
      );
      if ((existing as unknown as Record<string, unknown>[]).length > 0) {
        return existing;
      }
    } else if (draft.data && (draft.data as Record<string, unknown>).parcelId) {
      // Trip-less drafts (e.g. the hourly bale reconciliation) carry no trip_id,
      // so dedup per parcel instead — otherwise a persistent discrepancy spawns a
      // fresh alert every cycle.
      const parcelId = String((draft.data as Record<string, unknown>).parcelId);
      const existing = await this.drizzleProvider.db.execute(
        sql`SELECT id FROM alerts
            WHERE category = ${draft.category}
              AND is_acknowledged = false
              AND organization_id = ${orgId}::uuid
              AND data->>'parcelId' = ${parcelId}
            LIMIT 1`,
      );
      if ((existing as unknown as Record<string, unknown>[]).length > 0) {
        return existing;
      }
    }
    const result = await this.drizzleProvider.db.execute(
      sql`INSERT INTO alerts (
        category, severity, title, description,
        trip_id, machine_id, data, is_acknowledged,
        organization_id
      ) VALUES (
        ${draft.category}, ${draft.severity}, ${draft.title}, ${draft.description},
        ${draft.tripId}, ${draft.machineId},
        ${JSON.stringify(draft.data)}::jsonb, false,
        ${orgId}::uuid
      ) RETURNING *`,
    );
    return result;
  }
}
