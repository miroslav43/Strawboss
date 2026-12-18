import {
  Injectable,
  Inject,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  ConflictException,
  UnauthorizedException,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { Readable } from 'node:stream';
import { sql, type SQL } from 'drizzle-orm';
import type { Logger } from 'winston';
import { WINSTON_MODULE_PROVIDER } from 'nest-winston';
import { DrizzleProvider } from '../database/drizzle.provider';
import { clampInt } from '../common/clamp';
import { AlertsService } from '../alerts/alerts.service';
import { BeneficiariesService } from '../beneficiaries/beneficiaries.service';
import { UploadsService } from '../uploads/uploads.service';
import { DocumentsService } from '../documents/documents.service';
import { PinThrottleService } from './pin-throttle.service';
import { FeaturesService } from '../features/features.service';
import { SeasonsService } from '../seasons/seasons.service';
import { TaskAssignmentsService } from '../task-assignments/task-assignments.service';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import {
  QUEUE_MESSAGE_SEND,
  QUEUE_COMANDA_GENERATION,
  RETRYING_JOB_OPTIONS,
} from '../jobs/queues';
import { MESSAGING_SERVICE, type IMessagingService } from '../messaging/messaging.tokens';
import { messageTemplates } from '../messaging/message-templates';
import { MessageKind, RequestStatus, TripStatus, normalizeLocale } from '@strawboss/types';
import {
  composeAuxStage,
  canDeleteAuxStage,
  canEditAuxStage,
  auxTripDestinationName,
} from '@strawboss/domain';
import type {
  TripRequest,
  PortalInfo,
  CreateTripRequestDto,
  PublicBeneficiaryInfo,
  CropType,
} from '@strawboss/types';
import type {
  CreateBeneficiaryRequestInput,
  CreateTransporterRequestInput,
  UpdateTripRequestInput,
} from '@strawboss/validation';
import type { OrgBeneficiaryRow } from '../beneficiaries/beneficiaries.service';
import type { Beneficiary } from '@strawboss/types';

/** The request fields shared by the PIN portal and the authenticated transporter
 *  form — everything except the PIN (portal) / beneficiaryId (transporter). */
type BeneficiaryRequestFields = Omit<CreateBeneficiaryRequestInput, 'pin'>;

/**
 * All trip_requests columns aliased to camelCase; coords → {lat,lon}.
 *
 * Every column is qualified with `trip_requests.` so this fragment stays valid
 * both in a SELECT that joins the live trip (see TR_TRIP_JOIN — `status` and
 * `id` would otherwise be ambiguous against the joined trip) and in the two
 * `UPDATE trip_requests … RETURNING` clauses, which cannot see a LATERAL join
 * at all. Anything derived from the trip therefore lives in TR_TRIP_COLS, not
 * here.
 *
 * Casts, not cosmetics: postgres.js only number-parses OIDs 21/23/26/700/701.
 * A NUMERIC (1700) arrives as the string "12.00" and a DATE (1082) arrives as a
 * JS Date that serializes to "2026-07-15T00:00:00.000Z" — while the TypeScript
 * type declares `number` and `string`. `::float8` and `to_char` make the wire
 * shape match the declared type, and also match what create() already returns.
 */
const TR_COLS = sql`
  trip_requests.id,
  trip_requests.organization_id          AS "organizationId",
  trip_requests.status,
  trip_requests.requester_name           AS "requesterName",
  trip_requests.requester_phone          AS "requesterPhone",
  trip_requests.requester_email          AS "requesterEmail",
  trip_requests.company_name             AS "companyName",
  trip_requests.company_address          AS "companyAddress",
  trip_requests.company_cui              AS "companyCui",
  trip_requests.truck_registration_plate AS "truckRegistrationPlate",
  trip_requests.truck_make               AS "truckMake",
  trip_requests.truck_model              AS "truckModel",
  trip_requests.truck_capacity_tons::float8 AS "truckCapacityTons",
  trip_requests.driver_name              AS "driverName",
  trip_requests.driver_phone             AS "driverPhone",
  trip_requests.driver_email             AS "driverEmail",
  trip_requests.crop_type                AS "cropType",
  trip_requests.quality                  AS "quality",
  to_char(trip_requests.needed_date, 'YYYY-MM-DD') AS "neededDate",
  to_char(trip_requests.unloading_date, 'YYYY-MM-DD') AS "unloadingDate",
  trip_requests.comanda_order_no         AS "comandaOrderNo",
  trip_requests.tons_requested::float8   AS "tonsRequested",
  trip_requests.destination_address      AS "destinationAddress",
  trip_requests.destination_locality     AS "destinationLocality",
  CASE WHEN trip_requests.destination_coords IS NULL THEN NULL
       ELSE json_build_object('lat', ST_Y(trip_requests.destination_coords),
                              'lon', ST_X(trip_requests.destination_coords))
  END                      AS "destinationCoords",
  trip_requests.notes,
  trip_requests.machine_id               AS "machineId",
  trip_requests.trip_id                  AS "tripId",
  trip_requests.confirmed_by             AS "confirmedBy",
  trip_requests.confirmed_at             AS "confirmedAt",
  trip_requests.cancelled_at             AS "cancelledAt",
  trip_requests.cancellation_reason      AS "cancellationReason",
  trip_requests.beneficiary_id               AS "beneficiaryId",
  trip_requests.trailer_registration_plate   AS "trailerRegistrationPlate",
  trip_requests.transporter_cui              AS "transporterCui",
  trip_requests.transporter_name             AS "transporterName",
  trip_requests.transporter_address          AS "transporterAddress",
  trip_requests.contact_id                   AS "contactId",
  trip_requests.truck_id                     AS "truckId",
  trip_requests.driver_id                    AS "driverId",
  trip_requests.created_by_user_id           AS "createdByUserId",
  trip_requests.notify_recipients            AS "notifyRecipients",
  trip_requests.source_depot_id              AS "sourceDepotId",
  trip_requests.source_parcel_id             AS "sourceParcelId",
  trip_requests.created_at               AS "createdAt",
  trip_requests.updated_at               AS "updatedAt",
  trip_requests.deleted_at               AS "deletedAt",
  (SELECT m.make               FROM machines m WHERE m.id = trip_requests.machine_id) AS "machineMake",
  (SELECT m.model              FROM machines m WHERE m.id = trip_requests.machine_id) AS "machineModel",
  (SELECT m.registration_plate FROM machines m WHERE m.id = trip_requests.machine_id) AS "machinePlate",
  (SELECT dd.name       FROM delivery_destinations dd WHERE dd.id = trip_requests.source_depot_id) AS "sourceDepotName",
  (SELECT p.code || COALESCE(', ' || p.farm_name, '')
                        FROM parcels p                WHERE p.id = trip_requests.source_parcel_id) AS "sourceParcelName",
  (SELECT u.full_name   FROM users u                  WHERE u.id = trip_requests.confirmed_by)     AS "confirmedByName",
  (SELECT u.full_name   FROM users u                  WHERE u.id = trip_requests.created_by_user_id) AS "createdByName",
  EXISTS(SELECT 1 FROM documents d
         WHERE d.trip_request_id = trip_requests.id
           AND d.document_type = 'delivery_note' AND d.deleted_at IS NULL) AS "hasAviz",
  -- The scanned paper CMR (departure). Note this can only match a 'cmr_scan'
  -- document, never the Puppeteer-generated 'cmr' — that one is trip-scoped
  -- (trip_request_id NULL).
  EXISTS(SELECT 1 FROM documents d
         WHERE d.trip_request_id = trip_requests.id
           AND d.document_type = 'cmr_scan' AND d.deleted_at IS NULL) AS "hasCmrScan",
  -- The arrival CMR — uploaded by the external driver via the public link (or
  -- overridden by an admin/transporter). Its presence is also what completes
  -- the trip (see TripsService.completeAuxiliaryOnArrivalCmr).
  EXISTS(SELECT 1 FROM documents d
         WHERE d.trip_request_id = trip_requests.id
           AND d.document_type = 'cmr_scan_delivery' AND d.deleted_at IS NULL) AS "hasCmrArrival",
  -- The generated transport-order (comandă) PDF, if one exists for this request.
  EXISTS(SELECT 1 FROM documents d
         WHERE d.trip_request_id = trip_requests.id
           AND d.document_type = 'comanda' AND d.deleted_at IS NULL) AS "hasComanda"
`;

/**
 * The live trip attached to a request, as a FROM fragment.
 *
 * Joined on `trips.trip_request_id` — the STABLE direction. The reverse pointer
 * `trip_requests.trip_id` is last-write-wins and is never cleared when a trip is
 * soft-deleted, so the old `(SELECT trip_number FROM trips WHERE id =
 * trip_requests.trip_id)` had no `deleted_at` guard and would happily render the
 * number of a deleted trip. The soft-delete predicate lives INSIDE the lateral,
 * so a deleted trip yields no row rather than filtering the request away.
 *
 * WHICH trip, when there is more than one: a NON-CANCELLED one wins, and only then
 * the newest. Ordering by `created_at DESC` alone was wrong — a cancelled trip is
 * still a row, so re-assigning the aux truck (cancel, plan again) leaves debris, and
 * the newest row can easily BE the cancelled one. In production that meant a request
 * displaying a cancelled trip while its real, live, planned trip sat hidden behind
 * it. Cancelled trips are the graveyard, not the state of the transport.
 */
const TR_TRIP_JOIN = sql`
  LEFT JOIN LATERAL (
    SELECT t.id, t.trip_number, t.status, t.bale_count,
           t.loading_completed_at, t.completed_at, t.public_sign_token_used_at,
           t.source_parcel_id, t.source_depot_id
      FROM trips t
     WHERE t.trip_request_id = trip_requests.id
       AND t.deleted_at IS NULL
     ORDER BY (t.status = 'cancelled'::trip_status), t.created_at DESC
     LIMIT 1
  ) lt ON TRUE
  LEFT JOIN parcels               lp  ON lp.id  = lt.source_parcel_id
  LEFT JOIN delivery_destinations lsd ON lsd.id = lt.source_depot_id
`;

/**
 * Flat, camelCase read-model of that trip. Flat — not a nested `trip` object —
 * because the admin table sorts via `row[sortKey]`, and a nested object would
 * compare as an object and sort as garbage.
 */
const TR_TRIP_COLS = sql`
  lt.id                        AS "tripLiveId",
  lt.trip_number               AS "tripNumber",
  lt.status                    AS "tripStatus",
  lt.bale_count                AS "tripBaleCount",
  lt.loading_completed_at      AS "tripLoadingCompletedAt",
  lt.completed_at              AS "tripCompletedAt",
  lt.public_sign_token_used_at AS "tripSignedAt",
  lp.name                      AS "tripSourceParcelName",
  lsd.name                     AS "tripSourceDepotName",
  -- ACTIVE trips only. Counting cancelled ones made the red "more than one trip"
  -- badge fire on ordinary debris: cancelling a trip does not remove it, so
  -- re-planning the aux truck (cancel -> assign again) legitimately leaves old
  -- cancelled rows behind. 3 of the 4 badges in production were exactly that — noise.
  -- A warning that cries wolf on normal work is worse than no warning, because the
  -- one request that IS genuinely double-booked drowns in it.
  (SELECT count(*)::int FROM trips t2
    WHERE t2.trip_request_id = trip_requests.id
      AND t2.deleted_at IS NULL
      AND t2.status <> 'cancelled'::trip_status) AS "tripCount"
`;

/** A bare calendar day, as the admin date inputs send it. */
const CALENDAR_DAY = /^\d{4}-\d{2}-\d{2}$/;

const DEFAULT_LIST_LIMIT = 200;
const MAX_LIST_LIMIT = 1000;
const MAX_LIST_OFFSET = 100_000;

interface OrgPortalRow {
  id: string;
  name: string;
  request_access_code: string | null;
  allowed_crop_types: string[] | null;
}

/** Constant-time PIN comparison — matches the codebase's timingSafeEqual standard. */
export function pinEquals(a: string, b: string): boolean {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

/** A daily PIN is rejected once it is older than this (cron rotates it at 02:00). */
export const PIN_MAX_AGE_MS = 48 * 60 * 60 * 1000;

@Injectable()
export class TripRequestsService {
  constructor(
    private readonly drizzleProvider: DrizzleProvider,
    private readonly alertsService: AlertsService,
    private readonly beneficiariesService: BeneficiariesService,
    private readonly uploads: UploadsService,
    private readonly documents: DocumentsService,
    private readonly pinThrottle: PinThrottleService,
    private readonly featuresService: FeaturesService,
    private readonly seasonsService: SeasonsService,
    private readonly taskAssignmentsService: TaskAssignmentsService,
    @Inject(MESSAGING_SERVICE) private readonly messaging: IMessagingService,
    @InjectQueue(QUEUE_MESSAGE_SEND) private readonly messageQueue: Queue,
    @InjectQueue(QUEUE_COMANDA_GENERATION) private readonly comandaQueue: Queue,
    @Inject(WINSTON_MODULE_PROVIDER) private readonly winston: Logger,
  ) {}

  // ── Authed (admin/dispatcher) ────────────────────────────────────────────

  /**
   * Cheap change fingerprint for the admin's 30 s poll (replaces the Supabase Realtime
   * channel, whose WAL decoding cost ~16% of all DB time on the small host and of whose
   * nine subscriptions only trip_requests was ever published). Moves on any insert (row
   * count, soft-deleted rows included), any edit or soft delete of a request (every
   * writer sets updated_at — there is no trigger on trip_requests), and any change to an
   * aux trip (trips has the set_updated_at trigger). One indexed round-trip per org.
   */
  async changesVersion(orgId: string): Promise<string> {
    const rows = (await this.drizzleProvider.db.execute(sql`
      SELECT
        (SELECT count(*) FROM trip_requests WHERE organization_id = ${orgId}::uuid)::text AS n,
        (SELECT max(updated_at) FROM trip_requests WHERE organization_id = ${orgId}::uuid)::text AS tr,
        (SELECT max(updated_at) FROM trips
          WHERE organization_id = ${orgId}::uuid AND is_auxiliary)::text AS aux
    `)) as unknown as { n: string | null; tr: string | null; aux: string | null }[];
    const r = rows[0];
    return [r?.n ?? '', r?.tr ?? '', r?.aux ?? ''].join(':');
  }

  async list(
    orgId: string | null,
    filters?: {
      status?: string;
      /** Free-text over requester / company / truck plate / external driver. */
      search?: string;
      /** Inclusive calendar-day bounds on created_at, in Romania's timezone. */
      dateFrom?: string;
      dateTo?: string;
      /**
       * Scope to requests SUBMITTED by this user (the transporter's own ledger).
       * Fail-closed: the transporter controller always passes its own user id, so
       * a transporter can never widen this to another creator's requests.
       */
      createdByUserId?: string;
      limit?: number;
      offset?: number;
    },
  ): Promise<TripRequest[]> {
    const conditions = [sql`trip_requests.deleted_at IS NULL`];
    if (orgId) conditions.push(sql`trip_requests.organization_id = ${orgId}::uuid`);
    if (filters?.status) {
      conditions.push(sql`trip_requests.status = ${filters.status}::request_status`);
    }
    if (filters?.createdByUserId) {
      conditions.push(sql`trip_requests.created_by_user_id = ${filters.createdByUserId}::uuid`);
    }
    if (filters?.search) {
      const like = `%${filters.search}%`;
      // `lt.trip_number` is the live trip from TR_TRIP_JOIN. Legal here — the
      // lateral is in the FROM of this SELECT, so it is in scope in the WHERE.
      // Without it a dispatcher who pastes an aux trip number off the table (or
      // off a printed CMR) gets two empty ledgers: the fleet one is filtered to
      // is_auxiliary=false, and this one would not know the number exists.
      conditions.push(sql`(
        trip_requests.requester_name           ILIKE ${like} OR
        trip_requests.company_name             ILIKE ${like} OR
        trip_requests.truck_registration_plate ILIKE ${like} OR
        trip_requests.driver_name              ILIKE ${like} OR
        trip_requests.destination_locality     ILIKE ${like} OR
        lt.trip_number                         ILIKE ${like}
      )`);
    }
    // The admin sends a bare YYYY-MM-DD. created_at is an instant, so anchor the
    // day boundaries to Europe/Bucharest — a plain `created_at <= '2026-07-13'`
    // coerces to midnight and silently drops everything created that day.
    //
    // The `::timestamp` cast before AT TIME ZONE is load-bearing: AT TIME ZONE
    // picks its direction from the operand's type, and a bare `date` prefers the
    // implicit cast to timestamptz, which flips the conversion the wrong way and
    // lands the bound 2-3h off. See the longer note in TripsService.list().
    if (filters?.dateFrom && CALENDAR_DAY.test(filters.dateFrom)) {
      conditions.push(
        sql`trip_requests.created_at >= (${filters.dateFrom}::date::timestamp AT TIME ZONE 'Europe/Bucharest')`,
      );
    }
    if (filters?.dateTo && CALENDAR_DAY.test(filters.dateTo)) {
      conditions.push(
        sql`trip_requests.created_at < ((${filters.dateTo}::date + INTERVAL '1 day')::timestamp AT TIME ZONE 'Europe/Bucharest')`,
      );
    }
    const where = sql.join(conditions, sql` AND `);
    // Bounded by default: this table is written by the PUBLIC portal, so an
    // unbounded list is a third party's throughput problem, not just ours.
    const limit = clampInt(filters?.limit, DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT);
    const offset = clampInt(filters?.offset, 0, MAX_LIST_OFFSET);
    const rows = await this.drizzleProvider.db.execute(
      sql`SELECT ${TR_COLS}, ${TR_TRIP_COLS}
            FROM trip_requests
            ${TR_TRIP_JOIN}
           WHERE ${where}
           -- id DESC is not cosmetic: the UI now PAGES this endpoint with
           -- LIMIT/OFFSET (packages/api/src/hooks/paged-ledger.ts), and OFFSET
           -- over a non-unique ORDER BY can duplicate a row on one page and skip
           -- it on the next whenever two requests share a created_at — portal
           -- submissions land in bursts that do exactly that.
           ORDER BY trip_requests.created_at DESC, trip_requests.id DESC
           LIMIT ${limit} OFFSET ${offset}`,
    );
    return rows as unknown as TripRequest[];
  }

  async findById(orgId: string | null, id: string): Promise<TripRequest> {
    const rows = (await this.drizzleProvider.db.execute(
      sql`SELECT ${TR_COLS}, ${TR_TRIP_COLS}
            FROM trip_requests
            ${TR_TRIP_JOIN}
          WHERE trip_requests.id = ${id}::uuid AND trip_requests.deleted_at IS NULL
          ${orgId ? sql`AND trip_requests.organization_id = ${orgId}::uuid` : sql``}
          LIMIT 1`,
    )) as unknown as TripRequest[];
    if (!rows.length) throw new NotFoundException(`Trip request ${id} not found`);
    return rows[0];
  }

  /**
   * Confirm a pending request → mint a one-time auxiliary truck (machines row,
   * is_auxiliary=true) from the requester's truck/company data. The admin then
   * assigns a loader on the truck board, which materializes the trip
   * (autoUpsertAuxiliaryTrip).
   */
  async confirm(
    orgId: string | null,
    id: string,
    userId: string,
    depotId?: string,
    parcelId?: string,
    internalCode?: string,
  ) {
    const req = await this.findById(orgId, id);
    if (req.status !== RequestStatus.pending) {
      throw new BadRequestException('Cererea a fost deja procesată.');
    }
    if (depotId) {
      // The pickup depot must belong to the request's org.
      const depotRows = (await this.drizzleProvider.db.execute(
        sql`SELECT 1 FROM delivery_destinations
            WHERE id = ${depotId}::uuid
              AND organization_id = ${req.organizationId}::uuid
              AND deleted_at IS NULL
            LIMIT 1`,
      )) as unknown as unknown[];
      if (!depotRows.length) throw new BadRequestException('Depozit invalid.');
    } else if (parcelId) {
      // The pickup field must belong to the request's org.
      const parcelRows = (await this.drizzleProvider.db.execute(
        sql`SELECT 1 FROM parcels
            WHERE id = ${parcelId}::uuid
              AND organization_id = ${req.organizationId}::uuid
              AND deleted_at IS NULL
            LIMIT 1`,
      )) as unknown as unknown[];
      if (!parcelRows.length) throw new BadRequestException('Parcelă invalidă.');
      /*
       * Gated HERE and not on the controller: the route also confirms ordinary
       * depot pickups, which this feature has nothing to do with. And gated
       * BEFORE the machines INSERT below — rejecting afterwards would leave an
       * orphan one-time auxiliary truck behind.
       */
      await this.featuresService.assertEnabledForOrg(req.organizationId, 'aux.field_pickup');
    }

    const code = internalCode ?? `AUX-${randomUUID().slice(0, 6).toUpperCase()}`;

    // F113/F131: mint the one-time truck and flip the request in ONE transaction,
    // with the request's own `status = 'pending'` as the arbiter. Before, the
    // machine INSERT and the status UPDATE were two independent statements behind
    // a read-then-check: a double click (or two admins) passed the `pending`
    // check twice, minted TWO trucks, and the loser's truck stayed behind as an
    // orphan "available" machine on the board. Now the loser's UPDATE matches zero
    // rows once the winner commits, throws, and its machine INSERT rolls back
    // with it.
    const confirmed = await this.drizzleProvider.db.transaction(async (tx) => {
      const machineRows = (await tx.execute(
        sql`INSERT INTO machines (
              organization_id, machine_type, is_auxiliary,
              registration_plate, internal_code, make, model,
              owner_company_name, owner_company_address, owner_company_cui,
              is_active
            ) VALUES (
              ${req.organizationId}::uuid, 'truck'::machine_type, true,
              ${req.truckRegistrationPlate}, ${code}, ${req.truckMake ?? null}, ${req.truckModel ?? null},
              ${req.companyName ?? null}, ${req.companyAddress ?? null}, ${req.companyCui ?? null},
              true
            )
            RETURNING id`,
      )) as unknown as { id: string }[];
      const newMachineId = machineRows[0]?.id;
      if (!newMachineId) throw new BadRequestException('Camionul auxiliar nu a putut fi creat.');

      const rows = (await tx.execute(
        sql`UPDATE trip_requests SET
              status = ${RequestStatus.confirmed}::request_status,
              machine_id = ${newMachineId}::uuid,
              source_depot_id = ${depotId ?? null}::uuid,
              source_parcel_id = ${parcelId ?? null}::uuid,
              confirmed_by = ${userId}::uuid,
              confirmed_at = NOW(),
              updated_at = NOW()
            WHERE id = ${id}::uuid
              AND status = ${RequestStatus.pending}::request_status
              AND deleted_at IS NULL
            RETURNING ${TR_COLS}`,
      )) as unknown as TripRequest[];
      if (!rows.length) {
        // Lost the race (or the request was cancelled meanwhile). Throwing rolls
        // the machine INSERT back, so nothing is left behind.
        throw new ConflictException('Cererea a fost deja procesată.');
      }
      return { updated: rows, machineId: newMachineId };
    });
    const updated = confirmed.updated;
    const machineId: string | undefined = confirmed.machineId;

    this.winston.log('flow', `Trip request ${id} confirmed → aux truck ${machineId}`, {
      context: 'TripRequestsService',
      requestId: id,
      machineId,
    });

    // If a loader is already assigned to this pickup parcel/depot for the
    // needed date, place the truck under it right away instead of leaving
    // it to wait in "available trucks" on the truck board. Best-effort —
    // never fails confirm() itself.
    if (machineId) {
      await this.taskAssignmentsService.tryAutoAssignAuxTruck(req.organizationId, {
        machineId,
        assignmentDate: updated[0]?.neededDate ?? null,
        sourceParcelId: parcelId ?? null,
        sourceDepotId: depotId ?? null,
      });
    }

    // Dispatch the detailed transport-confirmation email (driver + requester) and
    // the driver SMS asynchronously — the route/map/distance rendering happens in
    // the processor so confirm() stays fast.
    // F64: retried with backoff (the fan-out is idempotent per recipient via
    // `dedupeSince`); retention comes from the shared DEFAULT_JOB_OPTIONS.
    await this.messageQueue.add(
      'transport-confirmation',
      { requestId: id, depotId, parcelId },
      { ...RETRYING_JOB_OPTIONS },
    );

    return updated[0];
  }

  /**
   * Cancel a request.
   *
   * A CONFIRMED request may now be cancelled too — but ONLY while nothing is in
   * motion, i.e. it has no live trip. Before this, `confirmed` was a one-way door:
   * the request could never be cancelled and, if no dispatcher ever scheduled it,
   * it sat in "Confirmată — neplanificată" forever with a one-time auxiliary truck
   * minted against it and no way to clear either. (There were 20 such rows in
   * production.)
   *
   * If a trip HAS been planned, cancelling is refused with a specific error: delete
   * the trip first (which un-plans it — see TripsService.softDelete), which returns
   * the request here. That two-step is deliberate — it means you can never wipe a
   * commitment out from under a loader who is already working on it.
   *
   * Cancelling also RETIRES the auxiliary truck. It is a one-time machine that
   * exists solely for this transport, so leaving it behind would litter the fleet
   * with phantom trucks. Same soft-delete the load path performs.
   */
  async cancel(orgId: string | null, id: string, reason?: string) {
    const req = await this.findById(orgId, id);

    if (req.status === RequestStatus.cancelled) {
      throw new BadRequestException('Solicitarea este deja anulată.');
    }

    if (req.status === RequestStatus.confirmed) {
      const liveTrips = (await this.drizzleProvider.db.execute(
        sql`SELECT 1 FROM trips
             WHERE trip_request_id = ${id}::uuid AND deleted_at IS NULL
             LIMIT 1`,
      )) as unknown as unknown[];
      if (liveTrips.length) {
        throw new BadRequestException({
          error: 'has_live_trip',
          message:
            'Solicitarea are deja o cursă planificată. Șterge întâi cursa, apoi anulează solicitarea.',
        });
      }
    }

    const updated = await this.drizzleProvider.db.transaction(async (tx) => {
      const rows = (await tx.execute(
        sql`UPDATE trip_requests SET
              status = ${RequestStatus.cancelled}::request_status,
              cancelled_at = NOW(),
              cancellation_reason = ${reason ?? null},
              updated_at = NOW()
            WHERE id = ${id}::uuid AND deleted_at IS NULL
            RETURNING ${TR_COLS}`,
      )) as unknown as TripRequest[];

      // Retire the one-time auxiliary truck minted at confirm(). It has no purpose
      // beyond this transport.
      if (req.machineId) {
        await tx.execute(
          sql`UPDATE machines SET deleted_at = NOW(), updated_at = NOW()
               WHERE id = ${req.machineId}::uuid
                 AND is_auxiliary = true
                 AND deleted_at IS NULL`,
        );
      }
      return rows;
    });

    this.winston.log('flow', `Trip request ${id} cancelled (was ${req.status})`, {
      context: 'TripRequestsService',
      requestId: id,
      previousStatus: req.status,
      retiredMachineId: req.machineId ?? null,
    });

    return updated[0];
  }

  /**
   * Correct an aux transport IN PLACE — "s-a greșit ceva, să nu trebuiască
   * șters, doar editat".
   *
   * The hard part is not the UPDATE, it is that an auxiliary request's data is
   * COPIED into two other rows and nothing re-syncs it:
   *   - `machines` at confirm()  — plate, make/model, owner company. The fleet
   *     list, the truck board, the CMR PDF and the geofence push text all read
   *     the truck THERE.
   *   - `trips` at plan time (autoUpsertAuxiliaryTrip) — external driver name /
   *     phone / email and the destination. That row is what the loader's phone
   *     holds.
   * An UPDATE that touched only `trip_requests` would look perfectly correct in
   * the admin ledger (which reads the request) while the phone, the documents
   * and the arrival SMS kept the old values — a desync invisible from exactly
   * where it was made. So all three rows move in ONE transaction.
   *
   * Two things this deliberately does NOT write, and both are load-bearing:
   *
   *   - `trips.truck_id` / a NEW machines row. `registerAuxiliaryLoad` resolves
   *     the trip by `truck_id`, the loader navigates by that machine id, and an
   *     offline `register_load` sitting in a phone's queue carries it in its
   *     payload. Re-minting the truck would strand every queued load on
   *     "Camionul auxiliar nu are o cursă activă", permanently. The plate is
   *     updated IN PLACE on the same machine id.
   *
   *   - `trips.destination_coords`. It is not just a map pin: an aux trip
   *     carries `destination_id = NULL` by construction, so `depotInboundBales`
   *     / `depotInboundNetWeight` attribute its delivery to a depot by
   *     `ST_DWithin(destination_coords, depot, 50m)`. NULLing it here would
   *     silently drop the load out of that depot's inventory once the trip
   *     completes. Only the REQUEST's own coordinate is cleared when the
   *     destination text changes — that one is paper (it draws the route in the
   *     confirmation e-mail), and a missing route link beats a wrong one.
   *
   * Gated by `canEditAuxStage` on the COMPOSED stage, recomputed server-side
   * from the same read model the ledger renders — never the client's snapshot,
   * and never `trip_requests.status`, which freezes at 'confirmed' the moment
   * confirm() runs and would happily wave through a loaded transport.
   */
  async updateAuxRequest(
    orgId: string | null,
    id: string,
    dto: UpdateTripRequestInput,
  ): Promise<TripRequest> {
    const req = await this.findById(orgId, id); // 404 + org check

    const stage = composeAuxStage({
      status: req.status,
      tripStatus: req.tripStatus,
      tripSignedAt: req.tripSignedAt,
      tripCompletedAt: req.tripCompletedAt,
    });
    if (!canEditAuxStage(stage)) {
      throw new BadRequestException({
        error: 'stage_not_editable',
        stage,
        // Romanian safety net; the locale-correct text is resolved by
        // AllExceptionsFilter from `i18nKey`, same as assertSeasonWritable.
        message: 'Această cursă a început deja sau este finalizată și nu mai poate fi modificată.',
        i18nKey: 'errors.stageNotEditable',
      });
    }

    const { resendConfirmation, ...fields } = dto;
    // Key PRESENCE, not truthiness: an explicit `null` must clear the column, an
    // absent key must not appear in the SET list at all, and '' is a legal value.
    const has = (k: keyof typeof fields) => Object.prototype.hasOwnProperty.call(fields, k);
    const changed = Object.keys(fields);

    // The post-edit truth for a mirrored column: the submitted value where one
    // was submitted, the stored value otherwise. The copies in `machines` /
    // `trips` must carry the MERGED record, not just this request's delta.
    const merged = <K extends keyof typeof fields>(k: K): unknown =>
      has(k) ? (fields[k] ?? null) : ((req as unknown as Record<string, unknown>)[k] ?? null);

    // A closed season is a write gate, not a read filter — the same one the
    // bale-production and sync paths honour. Both date columns are business
    // dates, so both must pass.
    if (has('neededDate') && fields.neededDate) {
      await this.seasonsService.assertSeasonWritable(orgId, fields.neededDate);
    }
    if (has('unloadingDate') && fields.unloadingDate) {
      await this.seasonsService.assertSeasonWritable(orgId, fields.unloadingDate);
    }

    // Pickup source: re-run confirm()'s exact validations BEFORE any write, so a
    // bad depot/parcel is a 400 rather than a half-applied edit.
    const touchesSource = has('sourceDepotId') || has('sourceParcelId');
    const nextDepotId = (fields.sourceDepotId ?? null) as string | null;
    const nextParcelId = nextDepotId ? null : ((fields.sourceParcelId ?? null) as string | null);
    if (touchesSource && nextDepotId) {
      const depotRows = (await this.drizzleProvider.db.execute(
        sql`SELECT 1 FROM delivery_destinations
            WHERE id = ${nextDepotId}::uuid
              AND organization_id = ${req.organizationId}::uuid
              AND deleted_at IS NULL
            LIMIT 1`,
      )) as unknown as unknown[];
      if (!depotRows.length) throw new BadRequestException('Depozit invalid.');
    } else if (touchesSource && nextParcelId) {
      const parcelRows = (await this.drizzleProvider.db.execute(
        sql`SELECT 1 FROM parcels
            WHERE id = ${nextParcelId}::uuid
              AND organization_id = ${req.organizationId}::uuid
              AND deleted_at IS NULL
            LIMIT 1`,
      )) as unknown as unknown[];
      if (!parcelRows.length) throw new BadRequestException('Parcelă invalidă.');
      await this.featuresService.assertEnabledForOrg(req.organizationId, 'aux.field_pickup');
    }

    // One explicit line per column — greppable, and no sql.raw anywhere near a
    // column name.
    const set: SQL[] = [];
    if (has('requesterName')) set.push(sql`requester_name = ${fields.requesterName ?? null}`);
    if (has('requesterPhone')) set.push(sql`requester_phone = ${fields.requesterPhone ?? null}`);
    if (has('requesterEmail')) set.push(sql`requester_email = ${fields.requesterEmail ?? null}`);
    if (has('companyName')) set.push(sql`company_name = ${fields.companyName ?? null}`);
    if (has('companyAddress')) set.push(sql`company_address = ${fields.companyAddress ?? null}`);
    if (has('companyCui')) set.push(sql`company_cui = ${fields.companyCui ?? null}`);
    if (has('truckRegistrationPlate'))
      set.push(sql`truck_registration_plate = ${fields.truckRegistrationPlate ?? null}`);
    if (has('truckMake')) set.push(sql`truck_make = ${fields.truckMake ?? null}`);
    if (has('truckModel')) set.push(sql`truck_model = ${fields.truckModel ?? null}`);
    if (has('truckCapacityTons'))
      set.push(sql`truck_capacity_tons = ${fields.truckCapacityTons ?? null}::numeric`);
    if (has('trailerRegistrationPlate'))
      set.push(sql`trailer_registration_plate = ${fields.trailerRegistrationPlate ?? null}`);
    if (has('transporterName')) set.push(sql`transporter_name = ${fields.transporterName ?? null}`);
    if (has('transporterCui')) set.push(sql`transporter_cui = ${fields.transporterCui ?? null}`);
    if (has('transporterAddress'))
      set.push(sql`transporter_address = ${fields.transporterAddress ?? null}`);
    if (has('driverName')) set.push(sql`driver_name = ${fields.driverName ?? null}`);
    if (has('driverPhone')) set.push(sql`driver_phone = ${fields.driverPhone ?? null}`);
    if (has('driverEmail')) set.push(sql`driver_email = ${fields.driverEmail ?? null}`);
    // crop_type and quality are PG ENUMs — cast when setting, bind a cleared
    // value as a bare NULL (a NULL parameter cannot be cast to an enum).
    if (has('cropType'))
      set.push(
        fields.cropType ? sql`crop_type = ${fields.cropType}::crop_type` : sql`crop_type = NULL`,
      );
    if (has('quality'))
      set.push(fields.quality ? sql`quality = ${fields.quality}` : sql`quality = NULL`);
    if (has('tonsRequested'))
      set.push(sql`tons_requested = ${fields.tonsRequested ?? null}::numeric`);
    // Explicit ::date — the column is DATE and an untyped text parameter is a
    // 500 waiting to happen (see insertBeneficiaryRequest, which casts).
    if (has('neededDate')) set.push(sql`needed_date = ${fields.neededDate ?? null}::date`);
    if (has('unloadingDate')) set.push(sql`unloading_date = ${fields.unloadingDate ?? null}::date`);
    if (has('destinationAddress'))
      set.push(sql`destination_address = ${fields.destinationAddress ?? null}`);
    if (has('destinationLocality'))
      set.push(sql`destination_locality = ${fields.destinationLocality ?? null}`);
    if (has('notes')) set.push(sql`notes = ${fields.notes ?? null}`);
    if (touchesSource) {
      // ONE block for the pair: Postgres rejects two assignments to the same
      // column, and the XOR has to hold in the ROW, not just in the DTO.
      set.push(sql`source_depot_id = ${nextDepotId}::uuid`);
      set.push(sql`source_parcel_id = ${nextParcelId}::uuid`);
    }

    // A destination retyped as text can no longer be described by the old point,
    // and a STALE coordinate is worse than none — it is what the confirmation
    // e-mail draws its route to. The TRIP's coordinate stays put (see the header).
    const destTouched = has('destinationAddress') || has('destinationLocality');
    if (destTouched) set.push(sql`destination_coords = NULL`);

    if (!set.length && !resendConfirmation) return req;
    // No trigger on trip_requests — every writer here sets updated_at by hand.
    set.push(sql`updated_at = NOW()`);

    const orgFilter = orgId !== null ? sql` AND organization_id = ${orgId}::uuid` : sql``;
    const touchesMachine = (
      [
        'truckRegistrationPlate',
        'truckMake',
        'truckModel',
        'companyName',
        'companyAddress',
        'companyCui',
      ] as (keyof typeof fields)[]
    ).some(has);
    const touchesTrip =
      destTouched ||
      (['driverName', 'driverPhone', 'driverEmail', 'companyName'] as (keyof typeof fields)[]).some(
        has,
      );

    let cascadedTripId: string | null = null;

    await this.drizzleProvider.db.transaction(async (tx) => {
      /*
       * Re-assert the stage INSIDE the transaction, holding the trip row.
       * `registerAuxiliaryLoad` takes the same lock path, so a loader pressing
       * "start loading" mid-edit either waits for us or makes us fail — it can
       * never interleave into a half-corrected transport.
       *
       * Same ordering TR_TRIP_JOIN uses to pick the live trip: a cancelled row
       * loses to a live one, newest first.
       */
      const live = (await tx.execute(
        sql`SELECT id, status FROM trips
             WHERE trip_request_id = ${id}::uuid
               AND organization_id = ${req.organizationId}::uuid
               AND deleted_at IS NULL
             ORDER BY (status = 'cancelled'::trip_status), created_at DESC
             LIMIT 1
             FOR UPDATE`,
      )) as unknown as { id: string; status: string }[];
      const trip = live[0];
      if (trip && trip.status !== TripStatus.planned && trip.status !== TripStatus.cancelled) {
        throw new BadRequestException({
          error: 'stage_not_editable',
          stage: composeAuxStage({ status: req.status, tripStatus: trip.status }),
          message: 'Cursa a intrat în încărcare între timp. Reîncarcă pagina.',
          i18nKey: 'errors.stageChangedMidEdit',
        });
      }

      // RETURNING + a row-count check, not a fire-and-forget UPDATE: cancel()
      // or deleteAuxRequest() can soft-delete this request between the
      // findById() above and this statement. Without the check all three writes
      // would match zero rows, the transaction would commit as a silent no-op,
      // and the caller would learn about it only from a bare 404 out of the
      // final re-read. Fail the same way the trip-status race does instead.
      const written = (await tx.execute(
        sql`UPDATE trip_requests SET ${sql.join(set, sql`, `)}
             WHERE id = ${id}::uuid AND deleted_at IS NULL${orgFilter}
             RETURNING id`,
      )) as unknown as { id: string }[];
      if (!written.length) {
        throw new BadRequestException({
          error: 'stage_not_editable',
          stage,
          message: 'Cursa a fost modificată sau ștearsă între timp. Reîncarcă pagina.',
          i18nKey: 'errors.stageChangedMidEdit',
        });
      }

      // CASCADE 1 — the one-time auxiliary truck, IN PLACE on the SAME id.
      // `deleted_at IS NULL` is the correct semantic rather than a bug: the
      // truck is retired at load/cancel/delete, so a cancelled request's dead
      // truck simply no-ops instead of being resurrected.
      if (req.machineId && touchesMachine) {
        await tx.execute(
          sql`UPDATE machines SET
                registration_plate    = ${merged('truckRegistrationPlate')},
                make                  = ${merged('truckMake')},
                model                 = ${merged('truckModel')},
                owner_company_name    = ${merged('companyName')},
                owner_company_address = ${merged('companyAddress')},
                owner_company_cui     = ${merged('companyCui')},
                updated_at = NOW()
              WHERE id = ${req.machineId}::uuid
                AND organization_id = ${req.organizationId}::uuid
                AND is_auxiliary = true
                AND deleted_at IS NULL`,
        );
      }

      // CASCADE 2 — the live trip. autoUpsertAuxiliaryTrip copies the external
      // driver + destination in at mint, and its re-plan UPDATE re-copies ONLY
      // destination_name/address — external_driver_* are absent from that SET
      // list, so no existing code path could ever repair them.
      //
      // `status = 'planned'` stays in the WHERE as well as in the check above:
      // it is the same predicate the re-plan path uses, and it costs nothing.
      if (trip && trip.status === TripStatus.planned && touchesTrip) {
        await tx.execute(
          sql`UPDATE trips SET
                external_driver_name  = ${merged('driverName')},
                external_driver_phone = ${merged('driverPhone')},
                external_driver_email = ${merged('driverEmail')},
                destination_name      = ${auxTripDestinationName({
                  destinationLocality: merged('destinationLocality') as string | null,
                  companyName: merged('companyName') as string | null,
                })},
                destination_address   = ${merged('destinationAddress')},
                updated_at = NOW()
              WHERE id = ${trip.id}::uuid
                AND organization_id = ${req.organizationId}::uuid
                AND status = ${TripStatus.planned}::trip_status
                AND deleted_at IS NULL`,
        );
        cascadedTripId = trip.id;
      }
    });

    /*
     * The comandă snapshots the request at render time, so a corrected field
     * leaves a stale PDF behind. Regeneration is idempotent: `comanda_order_no`
     * was written back at first generation, so the order keeps its number.
     * Guarded on `hasComanda` so we never generate one that never existed.
     */
    const COMANDA_FIELDS = new Set([
      'companyName',
      'companyCui',
      'transporterName',
      'requesterName',
      'requesterPhone',
      'requesterEmail',
      'driverName',
      'truckRegistrationPlate',
      'trailerRegistrationPlate',
      'destinationLocality',
      'destinationAddress',
      'neededDate',
      'unloadingDate',
    ]);
    if (req.hasComanda && req.beneficiaryId && changed.some((k) => COMANDA_FIELDS.has(k))) {
      try {
        await this.comandaQueue.add(
          'generate',
          { requestId: id, orgId: req.organizationId },
          { removeOnComplete: true, attempts: 2 },
        );
      } catch (err) {
        // A queue hiccup must never fail the edit the operator just made.
        this.winston.warn('updateAuxRequest: comandă re-enqueue failed', {
          context: 'TripRequestsService',
          requestId: id,
          err: err instanceof Error ? { message: err.message } : err,
        });
      }
    }

    // Opt-in re-notification: the confirmation e-mail + driver SMS already went
    // out with the OLD data. The processor reads the request live, so it sends
    // the corrected values.
    let resent = false;
    if (resendConfirmation && req.status === RequestStatus.confirmed) {
      try {
        await this.messageQueue.add(
          'transport-confirmation',
          {
            requestId: id,
            depotId: (touchesSource ? nextDepotId : req.sourceDepotId) ?? undefined,
            parcelId: (touchesSource ? nextParcelId : req.sourceParcelId) ?? undefined,
          },
          { ...RETRYING_JOB_OPTIONS },
        );
        resent = true;
      } catch (err) {
        this.winston.warn('updateAuxRequest: confirmation re-enqueue failed', {
          context: 'TripRequestsService',
          requestId: id,
          err: err instanceof Error ? { message: err.message } : err,
        });
      }
    }

    // Field KEYS only — the values are PII (names, phones, addresses).
    this.winston.log('flow', `Trip request ${id} edited at stage '${stage}'`, {
      context: 'TripRequestsService',
      requestId: id,
      stage,
      fields: changed,
      cascadedMachineId: touchesMachine ? (req.machineId ?? null) : null,
      cascadedTripId,
      resent,
    });

    // Re-read rather than RETURNING: `UPDATE ... RETURNING ${TR_COLS}` cannot see
    // TR_TRIP_JOIN (a LATERAL lives in a SELECT's FROM), so the caller would get
    // a row missing the whole live-trip read model the ledger renders.
    return this.findById(orgId, id);
  }

  /**
   * Delete a request outright — the transporter self-service counterpart to
   * `cancel()`. Only reachable while the transport has not yet moved: the
   * stage is recomputed server-side (never trust the client's snapshot) via
   * the SAME `composeAuxStage` the ledger renders with, and gated by
   * `canDeleteAuxStage` from `@strawboss/domain` — pending / unplanned /
   * planned / cancelled only. Loading, awaitingArrivalCmr and completed all
   * refuse: a loader may be actively working the truck, or paper/goods
   * already moved, and undoing that from under them is exactly the hazard
   * `AuxTripTable`'s original "no delete" comment warned about.
   *
   * Unlike `cancel()`, this does not hand the transport back for
   * re-planning — it soft-deletes the live trip(s) (mirroring the auxiliary
   * branch of `TripsService.softDelete`: task_assignments soft-deleted, never
   * NULLed, so a boot backfill can't resurrect them), retires the one-time
   * auxiliary truck, and finally soft-deletes the request row itself.
   *
   * Attached documents (aviz/CMR/comandă) are left untouched — the request
   * row they hang off is gone from every query already, and keeping them
   * preserves the paper trail for the audit table.
   */
  async deleteAuxRequest(orgId: string | null, id: string): Promise<void> {
    const req = await this.findById(orgId, id); // 404 + org check

    const stage = composeAuxStage({
      status: req.status,
      tripStatus: req.tripStatus,
      tripSignedAt: req.tripSignedAt,
      tripCompletedAt: req.tripCompletedAt,
    });
    if (!canDeleteAuxStage(stage)) {
      throw new BadRequestException({
        error: 'stage_not_deletable',
        stage,
        message:
          'Această cursă este deja în desfășurare sau finalizată și nu mai poate fi ștearsă.',
      });
    }

    const orgFilter = orgId !== null ? sql` AND organization_id = ${orgId}::uuid` : sql``;

    await this.drizzleProvider.db.transaction(async (tx) => {
      // F44: the stage gate above ran BEFORE this transaction, so a loader
      // finishing the load in between (planned -> loaded) would still have the
      // trip deleted from under them. Lock the request's live trips and re-check
      // their status under the lock; the UPDATE below is also status-guarded.
      const liveTrips = (await tx.execute(
        sql`SELECT id, status FROM trips
             WHERE trip_request_id = ${id}::uuid AND deleted_at IS NULL
             FOR UPDATE`,
      )) as unknown as { id: string; status: string }[];
      if (
        liveTrips.some((t) => t.status !== TripStatus.planned && t.status !== TripStatus.cancelled)
      ) {
        throw new ConflictException({
          statusCode: 409,
          error: 'stage_not_deletable',
          code: 'AUX_TRIP_NOT_UNPLANNABLE',
          message:
            'Această cursă este deja în desfășurare sau finalizată și nu mai poate fi ștearsă.',
        });
      }

      // F45: loads of the trips being deleted die with them (see
      // TripsService.softDelete) — otherwise the stock gate keeps counting bales
      // of a transport every report already excludes.
      await tx.execute(
        sql`UPDATE bale_loads SET deleted_at = NOW(), updated_at = NOW()
             WHERE trip_id IN (
                     SELECT id FROM trips
                      WHERE trip_request_id = ${id}::uuid AND deleted_at IS NULL
                   )
               AND deleted_at IS NULL`,
      );

      // Soft-delete (never NULL trip_id) any task assigned against a live trip
      // on this request, same invariant TripsService.softDelete relies on.
      await tx.execute(
        sql`UPDATE task_assignments SET deleted_at = NOW(), updated_at = NOW()
             WHERE trip_id IN (
                     SELECT id FROM trips
                      WHERE trip_request_id = ${id}::uuid AND deleted_at IS NULL
                   )
               AND deleted_at IS NULL`,
      );
      // All non-deleted trips on this request — not just the "winning" one
      // TR_TRIP_JOIN picks. A re-planned request can leave an inert cancelled
      // trip behind; deleting the request should not leave that dangling.
      await tx.execute(
        sql`UPDATE trips SET deleted_at = NOW(), updated_at = NOW()
             WHERE trip_request_id = ${id}::uuid
               AND deleted_at IS NULL
               AND status IN (${TripStatus.planned}::trip_status, ${TripStatus.cancelled}::trip_status)`,
      );
      // Retire the one-time auxiliary truck minted at confirm() — same cleanup
      // cancel() performs; it has no purpose beyond this transport.
      if (req.machineId) {
        await tx.execute(
          sql`UPDATE machines SET deleted_at = NOW(), updated_at = NOW()
               WHERE id = ${req.machineId}::uuid
                 AND is_auxiliary = true
                 AND deleted_at IS NULL`,
        );
      }
      await tx.execute(
        sql`UPDATE trip_requests SET deleted_at = NOW(), updated_at = NOW()
             WHERE id = ${id}::uuid AND deleted_at IS NULL${orgFilter}`,
      );
    });

    this.winston.log('flow', `Trip request ${id} deleted (was stage '${stage}')`, {
      context: 'TripRequestsService',
      requestId: id,
      stage,
      retiredMachineId: req.machineId ?? null,
    });
  }

  // ── Avize (delivery-note PDFs attached to a request) ─────────────────────

  /**
   * Attach an aviz PDF to a request. Enforces one aviz per request: the previous
   * one (if any) is soft-deleted before the new `documents` row is inserted.
   * The stored file is served via the signed /api/v1/uploads/ static route.
   */
  /**
   * Fail-closed ownership check for the transporter surface: the request must
   * exist in this org AND have been created by this user. Used before letting a
   * transporter read/upload the aviz/CMR of one of their own requests.
   */
  async assertCreatedBy(orgId: string, requestId: string, userId: string): Promise<void> {
    const rows = (await this.drizzleProvider.db.execute(
      sql`SELECT 1 FROM trip_requests
          WHERE id = ${requestId}::uuid
            AND organization_id = ${orgId}::uuid
            AND created_by_user_id = ${userId}::uuid
            AND deleted_at IS NULL
          LIMIT 1`,
    )) as unknown as unknown[];
    if (!rows.length) throw new ForbiddenException('Cerere inexistentă.');
  }

  async uploadAviz(
    orgId: string,
    requestId: string,
    input: { mimetype: string; filename: string; stream: Readable },
  ) {
    const req = await this.findById(orgId, requestId); // 404 + org check
    const saved = await this.uploads.saveAviz({
      mimetype: input.mimetype,
      stream: input.stream,
    });
    // F153: retire the previous aviz and file the new one in ONE transaction,
    // serialized per request (advisory lock) — two concurrent uploads used to be able
    // to leave two active avize, and a failure between the statements left none.
    await this.documents.replaceForTripRequest(orgId, requestId, 'delivery_note', {
      tripId: req.tripId ?? null,
      tripRequestId: requestId,
      documentType: 'delivery_note',
      status: 'generated',
      title: `Aviz — ${req.truckRegistrationPlate}`,
      fileUrl: saved.url,
      fileSizeBytes: saved.sizeBytes,
      mimeType: 'application/pdf',
    });
    // Notify every recipient (email w/ PDF attached + link, SMS w/ link) async.
    await this.messageQueue.add(
      'aviz-uploaded',
      { requestId, fileUrl: saved.url },
      { ...RETRYING_JOB_OPTIONS },
    );
    // Return the freshly-inserted row projected to camelCase (matches GET :id/aviz).
    // 'system' is not the super_admin sentinel, so DocumentsService.list always
    // applies the `orgId` filter here — this call is already org-scoped by the
    // findById() org check above, never a cross-org super_admin lookup.
    const rows = (await this.documents.list(orgId, 'system', {
      tripRequestId: requestId,
      documentType: 'delivery_note',
    })) as unknown as Record<string, unknown>[];
    return rows[0];
  }

  /** List the aviz document(s) attached to a request (0 or 1 with single-aviz). */
  async listAvize(orgId: string, requestId: string) {
    await this.findById(orgId, requestId); // 404 + org check
    return this.documents.list(orgId, 'system', {
      tripRequestId: requestId,
      documentType: 'delivery_note',
    });
  }

  // ── Public (no auth, code-gated) ──────────────────────────────────────────

  /** Verify the 4-digit portal code for a slug; returns portal metadata. */
  async verifyPortalCode(slug: string, code: string): Promise<PortalInfo> {
    const org = await this.resolveOrgBySlug(slug);
    if (!org.request_access_code || !pinEquals(org.request_access_code, code)) {
      // No beneficiarySlug on this route — key the per-slug lockout on the org
      // slug alone (same convention PinThrottleGuard uses: beneficiarySlug ?? '').
      await this.pinThrottle.recordFailure(slug, '');
      throw new ForbiddenException('Cod invalid.');
    }
    await this.pinThrottle.recordSuccess(slug, '');
    return {
      organizationName: org.name,
      allowedCropTypes: (org.allowed_crop_types ?? []) as PortalInfo['allowedCropTypes'],
    };
  }

  /** Public submission: re-checks the code, inserts the request, alerts admins. */
  async submitPublicRequest(
    slug: string,
    code: string,
    dto: CreateTripRequestDto,
  ): Promise<{ ok: true }> {
    const org = await this.resolveOrgBySlug(slug);
    /*
     * Feature gate for a @Public() route.
     *
     * FeaturesGuard cannot help here: AuthGuard returns before setting
     * `request.user` on public routes, so the organization is simply unknown
     * until this line. Without an explicit check, a disabled public portal
     * would keep inserting trip_requests, raising alerts and fanning out admin
     * emails through the message queue.
     *
     * Placed before the access-code check on purpose: a switched-off portal
     * should not evaluate credentials at all, and it costs no secrecy —
     * `resolveOrgBySlug` already 404s an unknown slug, so slug existence is
     * discoverable regardless, and the portal page itself renders a public
     * "indisponibil" state by design.
     */
    await this.featuresService.assertEnabledForOrg(org.id, 'portals.public_request');
    if (!org.request_access_code || !pinEquals(org.request_access_code, code)) {
      await this.pinThrottle.recordFailure(slug, '');
      throw new ForbiddenException('Cod invalid.');
    }
    await this.pinThrottle.recordSuccess(slug, '');
    const allowed = org.allowed_crop_types ?? [];
    if (dto.cropType && allowed.length && !allowed.includes(dto.cropType)) {
      throw new BadRequestException('Recoltă neacceptată.');
    }

    const coords = dto.destinationCoords ?? null;
    const inserted = (await this.drizzleProvider.db.execute(
      sql`INSERT INTO trip_requests (
            organization_id, requester_name, requester_phone, requester_email,
            company_name, company_address, company_cui,
            truck_registration_plate, truck_model, truck_capacity_tons,
            driver_name, driver_phone, driver_email,
            crop_type, needed_date, tons_requested,
            destination_address, destination_coords, notes
          ) VALUES (
            ${org.id}::uuid, ${dto.requesterName}, ${dto.requesterPhone}, ${dto.requesterEmail ?? null},
            ${dto.companyName ?? null}, ${dto.companyAddress ?? null}, ${dto.companyCui ?? null},
            ${dto.truckRegistrationPlate}, ${dto.truckModel ?? null}, ${dto.truckCapacityTons ?? null},
            ${dto.driverName}, ${dto.driverPhone}, ${dto.driverEmail ?? null},
            ${dto.cropType ? sql`${dto.cropType}::crop_type` : sql`NULL`}, ${dto.neededDate ?? null}, ${dto.tonsRequested ?? null},
            ${dto.destinationAddress ?? null},
            ${coords ? sql`ST_SetSRID(ST_MakePoint(${coords.lon}, ${coords.lat}), 4326)` : sql`NULL`},
            ${dto.notes ?? null}
          )
          RETURNING id`,
    )) as unknown as { id: string }[];
    const requestId = inserted[0]?.id;

    // In-app alert for admins/dispatchers.
    await this.alertsService.create(org.id, {
      category: 'system',
      severity: 'medium',
      title: 'Cerere nouă de transport',
      description: `${dto.requesterName}${dto.companyName ? ` (${dto.companyName})` : ''} a trimis o cerere de transport prin portal.`,
    });

    // Email each org admin (stubbed). Best-effort.
    try {
      // `u.locale` rides along so each admin gets this email in their own
      // interface language — unlike the driver/beneficiary/notify_recipients
      // contacts elsewhere in this file, these ARE `users` rows, so a real
      // per-recipient locale exists here.
      const admins = (await this.drizzleProvider.db.execute(
        sql`SELECT email, locale FROM users
            WHERE organization_id = ${org.id}::uuid
              AND role = 'admin'::user_role
              AND deleted_at IS NULL
              AND email IS NOT NULL`,
      )) as unknown as { email: string; locale: string | null }[];
      const ctx = {
        companyName: dto.companyName ?? null,
        requesterName: dto.requesterName,
        requesterPhone: dto.requesterPhone,
        cropType: dto.cropType ?? null,
        neededDate: dto.neededDate ?? null,
        tonsRequested: dto.tonsRequested ?? null,
        destinationAddress: dto.destinationAddress ?? null,
      };
      for (const a of admins) {
        const tpl = messageTemplates[MessageKind.new_request_admin][normalizeLocale(a.locale)](ctx);
        await this.messaging.sendEmail({
          to: a.email,
          subject: tpl.subject,
          body: tpl.body,
          kind: MessageKind.new_request_admin,
          metadata: { requestId, slug },
        });
      }
    } catch (err) {
      this.winston.warn('submitPublicRequest: admin notify failed', {
        context: 'TripRequestsService',
        requestId,
        err: err instanceof Error ? { message: err.message } : err,
      });
    }

    this.winston.log('flow', `New trip request ${requestId} submitted via portal '${slug}'`, {
      context: 'TripRequestsService',
      requestId,
      slug,
    });
    return { ok: true };
  }

  // ── Beneficiary portal (public, PIN-gated) ────────────────────────────────

  async getBeneficiaryInfo(
    orgSlug: string,
    beneficiarySlug: string,
  ): Promise<PublicBeneficiaryInfo> {
    const row = await this.beneficiariesService.findBySlugPublic(orgSlug, beneficiarySlug);
    if (!row) throw new NotFoundException('Beneficiary not found');
    return {
      displayName: row.beneficiary.displayName,
      companyName: row.beneficiary.companyName,
      // F148: this route is reachable with NO credential — the slugs are guessable
      // and the portal link is shared widely. The company's address and tax id
      // (CUI) are business-identifying data, so they are only handed out by
      // `verifyBeneficiaryPin`, i.e. after the daily PIN has been proven. The
      // fields stay in the shape (null) so an older web build renders "—".
      companyAddress: null,
      companyCui: null,
      organizationName: row.org.name,
      allowedCropTypes: row.org.allowedCropTypes as CropType[],
    };
  }

  async verifyBeneficiaryPin(
    orgSlug: string,
    beneficiarySlug: string,
    pin: string,
  ): Promise<{ ok: true; companyAddress: string | null; companyCui: string | null }> {
    const row = await this.beneficiariesService.findBySlugPublic(orgSlug, beneficiarySlug);
    if (!row || !pinEquals(row.beneficiary.dailyPin, pin)) {
      await this.pinThrottle.recordFailure(orgSlug, beneficiarySlug);
      throw new UnauthorizedException('Invalid PIN');
    }
    this.assertPinFresh(row.beneficiary.pinGeneratedAt);
    // Clear the counter only after the freshness check, so a correct-but-stale PIN
    // can't be used to reset the brute-force lockout.
    await this.pinThrottle.recordSuccess(orgSlug, beneficiarySlug);
    // F148: the details withheld from the pre-PIN info route. `ok` is unchanged, so
    // a client that ignores the extra fields behaves exactly as before.
    return {
      ok: true,
      companyAddress: row.beneficiary.companyAddress,
      companyCui: row.beneficiary.companyCui,
    };
  }

  async submitBeneficiaryRequest(
    orgSlug: string,
    beneficiarySlug: string,
    dto: CreateBeneficiaryRequestInput,
  ): Promise<{ ok: true }> {
    const row = await this.beneficiariesService.findBySlugPublic(orgSlug, beneficiarySlug);
    if (!row || !pinEquals(row.beneficiary.dailyPin, dto.pin)) {
      await this.pinThrottle.recordFailure(orgSlug, beneficiarySlug);
      throw new UnauthorizedException('Invalid PIN');
    }
    this.assertPinFresh(row.beneficiary.pinGeneratedAt);
    // Clear the counter only after the freshness check (see verifyBeneficiaryPin).
    await this.pinThrottle.recordSuccess(orgSlug, beneficiarySlug);
    // Same reasoning as submitPublicRequest: a @Public() route has no
    // request.user, so the gate has to live here — after the org is known and
    // before anything is written.
    await this.featuresService.assertEnabledForOrg(row.org.id, 'portals.beneficiary_pin');
    const { pin: _pin, ...fields } = dto;
    return this.insertBeneficiaryRequest(row.org, row.beneficiary, fields, null);
  }

  /**
   * Submit a request on behalf of one of the transporter's ASSIGNED beneficiaries.
   * The authenticated analogue of submitBeneficiaryRequest: the logged-in session
   * replaces the daily PIN, the controller's assignment check
   * (TransporterAssignmentsService.assertAssigned) replaces the portal slug, and the
   * row is stamped with created_by_user_id so it surfaces in the transporter's
   * read-only ledger.
   */
  async submitTransporterRequest(
    orgId: string,
    userId: string,
    dto: CreateTransporterRequestInput,
  ): Promise<{ ok: true }> {
    const { beneficiaryId, ...fields } = dto;
    const row = await this.beneficiariesService.findByIdWithOrg(orgId, beneficiaryId);
    if (!row) throw new NotFoundException('Beneficiar inexistent.');
    return this.insertBeneficiaryRequest(row.org, row.beneficiary, fields, userId);
  }

  /**
   * The INSERT shared by the public PIN portal (createdByUserId = null) and the
   * authenticated transporter form (createdByUserId = the transporter's id).
   * Everything upstream differs — PIN verify vs assignment check + beneficiary
   * resolution — but from here the crop check, saved-record ownership, contact
   * resolution, insert and admin notifications are identical.
   */
  private async insertBeneficiaryRequest(
    org: OrgBeneficiaryRow['org'],
    beneficiary: Beneficiary,
    fields: BeneficiaryRequestFields,
    createdByUserId: string | null,
  ): Promise<{ ok: true }> {
    // Enforce the org's accepted crop types (parity with submitPublicRequest).
    const allowed = org.allowedCropTypes ?? [];
    if (fields.cropType && allowed.length && !allowed.includes(fields.cropType)) {
      throw new BadRequestException('Recoltă neacceptată.');
    }

    // Defense-in-depth: any selected saved-record ids must belong to THIS
    // beneficiary (the composite FK only enforces same-org). This both prevents a
    // crafted body from mislabeling a request with a sibling's record, and stops a
    // bad id from reaching the FK as an unhandled 23503 → 500.
    await this.assertOwnedRecords(org.id, beneficiary.id, fields);

    // Resolve the selected contacts (1..10) to their saved name/phone/email and
    // verify EVERY id belongs to this beneficiary in one round-trip. The
    // count-match below is a stronger ownership check than a per-id lookup: the
    // client only ever sends ids (never raw addresses), so a submission can only
    // notify this beneficiary's own saved contacts.
    const contactRows = (await this.drizzleProvider.db.execute(
      sql`SELECT id, name, phone, email FROM beneficiary_contacts
          WHERE organization_id = ${org.id}::uuid
            AND beneficiary_id = ${beneficiary.id}::uuid
            AND id IN (${sql.join(
              fields.contactIds.map((id) => sql`${id}::uuid`),
              sql`, `,
            )})`,
    )) as unknown as { id: string; name: string; phone: string | null; email: string | null }[];
    if (contactRows.length !== fields.contactIds.length) {
      throw new BadRequestException('Persoană de contact invalidă.');
    }
    // Preserve the client-picked order (Postgres IN does not) — first = primary.
    const contactById = new Map(contactRows.map((c) => [c.id, c]));
    const orderedContacts = fields.contactIds.map((id) => contactById.get(id)!);
    const primaryContact = orderedContacts[0];
    const notifyRecipients = orderedContacts.map((c) => ({
      name: c.name,
      phone: c.phone,
      email: c.email,
    }));

    const coords = fields.destinationCoords ?? null;
    const inserted = (await this.drizzleProvider.db.execute(
      sql`INSERT INTO trip_requests (
            organization_id, status,
            requester_name, requester_phone, requester_email,
            company_name, company_address, company_cui,
            truck_registration_plate, truck_capacity_tons,
            trailer_registration_plate, transporter_name, transporter_cui, transporter_address,
            driver_name, driver_phone, driver_email,
            crop_type, quality, needed_date, unloading_date, tons_requested,
            destination_address, destination_locality, destination_coords, notes,
            beneficiary_id,
            contact_id, truck_id, driver_id, created_by_user_id, notify_recipients
          ) VALUES (
            ${org.id}::uuid, 'pending',
            ${primaryContact.name}, ${primaryContact.phone ?? fields.requesterPhone}, ${primaryContact.email ?? fields.requesterEmail ?? null},
            ${beneficiary.companyName}, ${beneficiary.companyAddress ?? null}, ${beneficiary.companyCui ?? null},
            ${fields.truckRegistrationPlate}, ${fields.truckCapacityTons ?? null},
            ${fields.trailerRegistrationPlate ?? null}, ${fields.transporterName ?? null}, ${fields.transporterCui ?? null}, ${fields.transporterAddress ?? null},
            ${fields.driverName}, ${fields.driverPhone}, ${fields.driverEmail ?? null},
            ${fields.cropType ? sql`${fields.cropType}::crop_type` : sql`NULL`}, ${fields.quality ?? null}, ${fields.neededDate ?? null}::date, ${fields.unloadingDate ?? null}::date, ${fields.tonsRequested ?? null},
            ${fields.destinationAddress ?? null}, ${fields.destinationLocality ?? null},
            ${coords ? sql`ST_SetSRID(ST_MakePoint(${coords.lon}, ${coords.lat}), 4326)` : sql`NULL`},
            ${fields.notes ?? null},
            ${beneficiary.id}::uuid,
            ${fields.contactIds[0]}::uuid, ${fields.truckId ?? null}::uuid, ${fields.driverId ?? null}::uuid, ${createdByUserId ?? null}::uuid,
            ${JSON.stringify(notifyRecipients)}::jsonb
          )
          RETURNING id`,
    )) as unknown as { id: string }[];
    const requestId = inserted[0]?.id;

    // Best-effort: generate the transport-order (comandă) PDF from the beneficiary's
    // order settings. The job is a no-op if the beneficiary has none configured, so
    // this fires for both the transporter form and the public portal.
    try {
      await this.comandaQueue.add(
        'generate',
        { requestId, orgId: org.id },
        { removeOnComplete: true, attempts: 2 },
      );
    } catch (err) {
      this.winston.warn('insertBeneficiaryRequest: comandă enqueue failed', {
        context: 'TripRequestsService',
        requestId,
        err: err instanceof Error ? { message: err.message } : err,
      });
    }

    // In-app alert for admins/dispatchers (parity with submitPublicRequest).
    await this.alertsService.create(org.id, {
      category: 'system',
      severity: 'medium',
      title: 'Cerere nouă de transport',
      description: `${fields.requesterName} (${beneficiary.companyName}) a trimis o cerere de transport.`,
    });

    // Email each org admin (stubbed). Best-effort.
    try {
      // Same reasoning as submitPublicRequest above: `u.locale` rides along so
      // each admin gets this email in their own interface language.
      const admins = (await this.drizzleProvider.db.execute(
        sql`SELECT email, locale FROM users
            WHERE organization_id = ${org.id}::uuid
              AND role = 'admin'::user_role
              AND deleted_at IS NULL
              AND email IS NOT NULL`,
      )) as unknown as { email: string; locale: string | null }[];
      const ctx = {
        companyName: beneficiary.companyName,
        requesterName: fields.requesterName,
        requesterPhone: fields.requesterPhone,
        cropType: fields.cropType ?? null,
        quality: fields.quality ?? null,
        neededDate: fields.neededDate ?? null,
        tonsRequested: fields.tonsRequested ?? null,
        destinationAddress: fields.destinationAddress ?? null,
      };
      for (const a of admins) {
        const tpl = messageTemplates[MessageKind.new_request_admin][normalizeLocale(a.locale)](ctx);
        await this.messaging.sendEmail({
          to: a.email,
          subject: tpl.subject,
          body: tpl.body,
          kind: MessageKind.new_request_admin,
          metadata: { requestId, beneficiaryId: beneficiary.id },
        });
      }
    } catch (err) {
      this.winston.warn('insertBeneficiaryRequest: admin notify failed', {
        context: 'TripRequestsService',
        requestId,
        err: err instanceof Error ? { message: err.message } : err,
      });
    }

    this.winston.log(
      'flow',
      `Beneficiary request submitted: beneficiary=${beneficiary.id} org=${org.id} createdBy=${createdByUserId ?? 'portal'}`,
      {
        context: 'TripRequestsService',
        beneficiaryId: beneficiary.id,
        orgId: org.id,
        tripRequestId: requestId,
        createdByUserId,
      },
    );
    return { ok: true };
  }

  // ── helpers ────────────────────────────────────────────────────────────────

  /** Rejects a stale daily PIN (e.g. if the 02:00 rotation cron stopped running). */
  private assertPinFresh(pinGeneratedAt: string): void {
    const age = Date.now() - new Date(pinGeneratedAt).getTime();
    if (!Number.isFinite(age) || age > PIN_MAX_AGE_MS) {
      throw new HttpException('PIN expired', HttpStatus.GONE);
    }
  }

  /**
   * Verifies any non-null saved-record id on a beneficiary submission actually
   * belongs to this (org, beneficiary). Table names are hardcoded constants.
   * Note: no `deleted_at IS NULL` filter — the flat fields are the source of truth
   * and the FK targets the PK, so a concurrently soft-deleted record still resolves.
   */
  private async assertOwnedRecords(
    orgId: string,
    beneficiaryId: string,
    fields: { truckId?: string | null; driverId?: string | null },
  ): Promise<void> {
    // Contacts are verified separately in submitBeneficiaryRequest via a
    // count-match query over the whole contactIds array (stronger than a per-id
    // check). Here we only cover the single truck / driver saved records.
    const checks: Array<{ table: string; id: string }> = [];
    if (fields.truckId) checks.push({ table: 'beneficiary_trucks', id: fields.truckId });
    if (fields.driverId) checks.push({ table: 'beneficiary_drivers', id: fields.driverId });
    for (const c of checks) {
      const rows = (await this.drizzleProvider.db.execute(
        sql`SELECT 1 FROM ${sql.raw(c.table)}
            WHERE id = ${c.id}::uuid
              AND organization_id = ${orgId}::uuid
              AND beneficiary_id = ${beneficiaryId}::uuid
            LIMIT 1`,
      )) as unknown as unknown[];
      if (!rows.length) {
        throw new BadRequestException('Înregistrare salvată invalidă.');
      }
    }
  }

  private async resolveOrgBySlug(slug: string): Promise<OrgPortalRow> {
    const rows = (await this.drizzleProvider.db.execute(
      sql`SELECT id, name, request_access_code, allowed_crop_types
          FROM organizations WHERE slug = ${slug} AND deleted_at IS NULL LIMIT 1`,
    )) as unknown as OrgPortalRow[];
    if (!rows.length) throw new NotFoundException('Portal inexistent.');
    return rows[0];
  }

  private async orgName(orgId: string): Promise<string> {
    const rows = (await this.drizzleProvider.db.execute(
      sql`SELECT name FROM organizations WHERE id = ${orgId}::uuid LIMIT 1`,
    )) as unknown as { name: string }[];
    return rows[0]?.name ?? '';
  }
}
