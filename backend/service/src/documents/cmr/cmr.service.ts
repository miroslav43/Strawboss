import { Injectable, NotFoundException, Inject } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { readFileSync } from 'fs';
import { join } from 'path';
import type { Logger } from 'winston';
import { WINSTON_MODULE_PROVIDER } from 'nest-winston';
import Handlebars from 'handlebars';
import { DrizzleProvider } from '../../database/drizzle.provider';
import { DocumentsService } from '../documents.service';
import { GeneratedPdfStore } from '../generated-pdf-store';
import { renderHtmlToPdf } from '../pdf-render';
import {
  DocumentType,
  DocumentStatus,
  DEFAULT_LOCALE,
  LOCALE_BCP47,
  normalizeLocale,
  type Locale,
} from '@strawboss/types';
import { tServer } from '../../common';

@Injectable()
export class CmrService {
  private readonly template: HandlebarsTemplateDelegate;

  /**
   * Signature URLs are embedded as <img src> in the CMR template and fetched
   * by headless Chromium. Only inline base64 PNG/JPEG data URLs are accepted —
   * any http/https/file URL is dropped to prevent SSRF / data exfiltration.
   */
  private static readonly SIGNATURE_URL_PATTERN = /^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/;

  private sanitizeSignatureUrl(value: unknown): string | null {
    return typeof value === 'string' && CmrService.SIGNATURE_URL_PATTERN.test(value) ? value : null;
  }

  constructor(
    private readonly drizzleProvider: DrizzleProvider,
    private readonly documentsService: DocumentsService,
    private readonly pdfStore: GeneratedPdfStore,
    @Inject(WINSTON_MODULE_PROVIDER) private readonly winston: Logger,
  ) {
    const templatePath = join(__dirname, 'templates', 'cmr.hbs');
    const source = readFileSync(templatePath, 'utf-8');
    this.template = Handlebars.compile(source);
  }

  /**
   * Generate a CMR document for a trip.
   *
   * stage=1: Partial document at departure — loader + driver signatures, no weight/receiver.
   *          Creates a new document with status=partial.
   * stage=2: Final document at destination — all fields including receiver signature.
   *          Finds and updates the existing partial document, or creates a new one.
   */
  async generateCmr(tripId: string, callerOrgId: string | null, stage: 1 | 2 = 2) {
    // 1. Fetch trip data (scoped to org to prevent cross-org data leakage)
    let orgId: string | null = callerOrgId;
    const tripConditions: ReturnType<typeof sql>[] = [
      sql`id = ${tripId}::uuid`,
      sql`deleted_at IS NULL`,
    ];
    if (orgId) tripConditions.push(sql`organization_id = ${orgId}::uuid`);
    const tripWhere = sql.join(tripConditions, sql` AND `);

    const tripResult = await this.drizzleProvider.db.execute(
      sql`SELECT * FROM trips WHERE ${tripWhere} LIMIT 1`,
    );
    const trips = tripResult as unknown as Record<string, unknown>[];
    if (!trips.length) {
      throw new NotFoundException(`Trip ${tripId} not found`);
    }
    const trip = trips[0];
    // A caller with no organization (a super_admin, via the controller) used to
    // create the document with `organization_id = NULL`, which no org admin can
    // ever see — and later `updateStatus(…, orgId=null)` matched it with no org
    // filter at all. The document belongs to the TRIP's organization (F27).
    if (!orgId) orgId = (trip.organization_id as string | null) ?? null;

    // 2. Fetch related data
    const [parcelResult, truckResult, driverResult, baleLoadsResult, loaderOperatorResult] =
      await Promise.all([
        trip.source_parcel_id
          ? this.drizzleProvider.db.execute(
              sql`SELECT * FROM parcels WHERE id = ${trip.source_parcel_id as string}::uuid LIMIT 1`,
            )
          : Promise.resolve([]),
        trip.truck_id
          ? this.drizzleProvider.db.execute(
              sql`SELECT * FROM machines WHERE id = ${trip.truck_id as string}::uuid LIMIT 1`,
            )
          : Promise.resolve([]),
        trip.driver_id
          ? this.drizzleProvider.db.execute(
              sql`SELECT id, full_name, email, locale FROM users WHERE id = ${trip.driver_id as string}::uuid LIMIT 1`,
            )
          : Promise.resolve([]),
        this.drizzleProvider.db.execute(
          sql`SELECT * FROM bale_loads WHERE trip_id = ${tripId}::uuid AND deleted_at IS NULL`,
        ),
        trip.loader_operator_id
          ? this.drizzleProvider.db.execute(
              sql`SELECT id, full_name FROM users WHERE id = ${trip.loader_operator_id as string}::uuid LIMIT 1`,
            )
          : Promise.resolve([]),
      ]);

    const parcel = (parcelResult as unknown as Record<string, unknown>[])[0];
    const truck = (truckResult as unknown as Record<string, unknown>[])[0];
    const driver = (driverResult as unknown as Record<string, unknown>[])[0];
    const baleLoads = baleLoadsResult as unknown as Record<string, unknown>[];
    const loaderOperator = (loaderOperatorResult as unknown as Record<string, unknown>[])[0];

    // Auxiliary trips have no driver user — fall back to the external driver name
    // captured from the request so the document still names the real driver.
    const driverName =
      (driver?.full_name as string | undefined) ??
      (trip.external_driver_name as string | null) ??
      null;

    // Locale: the CMR is ONE physical/PDF document shared by the loader
    // operator, the driver (who carries it through both stages and signs it
    // at departure AND arrival) and the receiver (who signs at delivery) — it
    // cannot render in three languages at once, so one party's locale has to
    // govern. The driver is the constant across both stages (the loader only
    // appears at stage 1, the receiver only at stage 2), and is the one who
    // actually reads the printed labels in the field to know what to sign, so
    // their preference governs. Auxiliary trips have no linked driver `users`
    // row (external_driver_name only) — those always fall back to
    // DEFAULT_LOCALE, same as today.
    //
    // This is the document RECIPIENT's locale, not the requesting user's: the
    // controller call (admin/dispatcher clicking "generate CMR") and the
    // BullMQ job (fired from trip transitions) both trigger this method
    // without a driver-locale override, and neither path threads a
    // RequestUser through — so the super_admin-always-DEFAULT_LOCALE
    // limitation from Task 6.1 does NOT apply here regardless of who
    // triggered generation.
    const locale: Locale = driver?.locale
      ? normalizeLocale(driver.locale as string)
      : DEFAULT_LOCALE;
    const labels = {
      title: tServer(locale, 'pdf.cmr.title'),
      tripNoLabel: tServer(locale, 'pdf.cmr.tripNoLabel'),
      sectionSender: tServer(locale, 'pdf.cmr.sectionSender'),
      parcel: tServer(locale, 'pdf.cmr.parcel'),
      address: tServer(locale, 'pdf.cmr.address'),
      sectionRecipient: tServer(locale, 'pdf.cmr.sectionRecipient'),
      depotName: tServer(locale, 'pdf.cmr.depotName'),
      sectionCarrier: tServer(locale, 'pdf.cmr.sectionCarrier'),
      truck: tServer(locale, 'pdf.cmr.truck'),
      driver: tServer(locale, 'pdf.cmr.driver'),
      sectionGoods: tServer(locale, 'pdf.cmr.sectionGoods'),
      baleCount: tServer(locale, 'pdf.cmr.baleCount'),
      loadCount: tServer(locale, 'pdf.cmr.loadCount'),
      grossWeight: tServer(locale, 'pdf.cmr.grossWeight'),
      tareWeight: tServer(locale, 'pdf.cmr.tareWeight'),
      netWeight: tServer(locale, 'pdf.cmr.netWeight'),
      weightTicket: tServer(locale, 'pdf.cmr.weightTicket'),
      sectionTripDetails: tServer(locale, 'pdf.cmr.sectionTripDetails'),
      departure: tServer(locale, 'pdf.cmr.departure'),
      arrival: tServer(locale, 'pdf.cmr.arrival'),
      deliveryConfirmed: tServer(locale, 'pdf.cmr.deliveryConfirmed'),
      distance: tServer(locale, 'pdf.cmr.distance'),
      sectionObservations: tServer(locale, 'pdf.cmr.sectionObservations'),
      sectionSignatures: tServer(locale, 'pdf.cmr.sectionSignatures'),
      senderOperatorSignature: tServer(locale, 'pdf.cmr.senderOperatorSignature'),
      operatorSignatureAlt: tServer(locale, 'pdf.cmr.operatorSignatureAlt'),
      driverCarrierSignature: tServer(locale, 'pdf.cmr.driverCarrierSignature'),
      driverSignatureAlt: tServer(locale, 'pdf.cmr.driverSignatureAlt'),
      receiver: tServer(locale, 'pdf.cmr.receiver'),
      receiverSignatureAlt: tServer(locale, 'pdf.cmr.receiverSignatureAlt'),
      footerGenerated: tServer(locale, 'pdf.cmr.footerGenerated'),
      footerTrip: tServer(locale, 'pdf.cmr.footerTrip'),
    };
    const htmlLang = LOCALE_BCP47[locale].slice(0, 2);

    // 3. Find existing partial document (for stage 2 update) or create a new record
    let docId: string;
    const isStage1 = stage === 1;
    const stageLabel = isStage1 ? ' (Expediere)' : '';
    const titleStr = `CMR - ${trip.trip_number as string}${stageLabel}`;

    if (!isStage1) {
      // Stage 2: look for an existing partial document to update
      const existingResult = await this.drizzleProvider.db.execute(
        sql`SELECT id FROM documents
            WHERE trip_id = ${tripId}::uuid
              AND status = ${DocumentStatus.partial}::document_status
              AND deleted_at IS NULL
            ORDER BY created_at DESC LIMIT 1`,
      );
      const existing = existingResult as unknown as { id: string }[];
      if (existing.length) {
        docId = existing[0].id;
        // Move to generating state
        await this.drizzleProvider.db.execute(
          sql`UPDATE documents SET status = ${DocumentStatus.generating}::document_status,
              title = ${titleStr}, updated_at = NOW()
              WHERE id = ${docId}`,
        );
      } else {
        // No partial doc — create fresh generating record
        const docResult = await this.documentsService.create(orgId, {
          tripId,
          documentType: DocumentType.cmr,
          title: titleStr,
          status: DocumentStatus.generating,
          mimeType: 'application/pdf',
          metadata: {
            tripNumber: trip.trip_number,
            parcelName: parcel?.name ?? null,
            truckPlate: truck?.registration_plate ?? null,
            driverName: driverName,
            baleLoadCount: baleLoads.length,
            totalBales: trip.bale_count,
          },
        });
        const docs = docResult as unknown as Record<string, unknown>[];
        docId = docs[0]?.id as string;
      }
    } else {
      // Stage 1: always create a new partial document
      const docResult = await this.documentsService.create(orgId, {
        tripId,
        documentType: DocumentType.cmr,
        title: titleStr,
        status: DocumentStatus.generating,
        mimeType: 'application/pdf',
        metadata: {
          tripNumber: trip.trip_number,
          parcelName: parcel?.name ?? null,
          truckPlate: truck?.registration_plate ?? null,
          driverName: driverName,
          baleLoadCount: baleLoads.length,
          totalBales: trip.bale_count,
          stage: 1,
        },
      });
      const docs = docResult as unknown as Record<string, unknown>[];
      docId = docs[0]?.id as string;
    }

    const finalStatus = isStage1 ? DocumentStatus.partial : DocumentStatus.generated;

    try {
      // 4. Render Handlebars template
      const now = new Date();
      const html = this.template({
        lang: htmlLang,
        labels,
        tripNumber: trip.trip_number,
        stage,
        isPartial: isStage1,
        date: now.toLocaleDateString(LOCALE_BCP47[locale], {
          year: 'numeric',
          month: 'long',
          day: 'numeric',
        }),
        parcelName: parcel?.name ?? parcel?.code ?? 'N/A',
        senderAddress: parcel?.address ?? 'N/A',
        senderMunicipality: parcel?.municipality ?? '',
        destinationName: trip.destination_name ?? 'N/A',
        destinationAddress: trip.destination_address ?? 'N/A',
        truckName: truck?.internal_code ?? truck?.make ?? 'N/A',
        truckPlate: truck?.registration_plate ?? 'N/A',
        driverName: driverName ?? 'N/A',
        loaderName: loaderOperator?.full_name ?? '',
        baleCount: trip.bale_count ?? 0,
        grossWeightKg: isStage1 ? null : (trip.gross_weight_kg ?? 'N/A'),
        netWeightKg: isStage1 ? null : (trip.net_weight_kg ?? 'N/A'),
        // Use the trip's actual weigh-ticket tare (the same value net_weight_kg
        // is generated from) so Brut − Tară = Net holds on the document. The
        // machine's static reference tare (truck.tare_weight_kg) is not what was
        // measured at the weighbridge.
        tareWeightKg: isStage1 ? null : (trip.tare_weight_kg ?? 'N/A'),
        weightTicketNumber: isStage1 ? null : (trip.weight_ticket_number ?? 'N/A'),
        deterioratedBalesCount: isStage1 ? null : (trip.deteriorated_bales_count ?? null),
        // Route distance is GPS-derived (populated at arrive), so it only
        // exists from stage-2 onward.
        gpsDistanceKm: isStage1 ? null : (trip.gps_distance_km ?? 'N/A'),
        departureAt: trip.departure_at
          ? new Date(trip.departure_at as string).toLocaleString(LOCALE_BCP47[locale])
          : 'N/A',
        arrivalAt: isStage1
          ? null
          : trip.arrival_at
            ? new Date(trip.arrival_at as string).toLocaleString(LOCALE_BCP47[locale])
            : 'N/A',
        deliveredAt: isStage1
          ? null
          : trip.delivered_at
            ? new Date(trip.delivered_at as string).toLocaleString(LOCALE_BCP47[locale])
            : 'N/A',
        receiverName: isStage1 ? null : (trip.receiver_name ?? 'N/A'),
        loaderSignatureUrl: this.sanitizeSignatureUrl(trip.loader_signature_url),
        driverSignatureUrl: this.sanitizeSignatureUrl(trip.driver_signature_url),
        receiverSignatureUrl: isStage1
          ? null
          : this.sanitizeSignatureUrl(trip.receiver_signature_url),
        deliveryNotes: trip.delivery_notes ?? '',
        baleLoadCount: baleLoads.length,
      });

      // 5. Render the PDF. Chromium use is serialized + time-boxed in
      //    documents/pdf-render.ts (F151): a burst of CMR jobs can no longer put
      //    several browsers into a 1 GiB container at once, and a hung page
      //    cannot hold a worker forever.
      const pdfBuffer = await renderHtmlToPdf(html, {
        margin: { top: '15mm', bottom: '15mm', left: '10mm', right: '10mm' },
      });

      // 6. Store the PDF as a FILE under uploads/cmr/ and keep only its short
      //    path in `documents.file_url` (F52). It used to be a base64 data URL in
      //    the row, which GET /documents then shipped to the browser, ~100 KB
      //    per CMR, for up to 1000 rows at a time.
      //    The file is named after the document id (same convention as
      //    scripts/remediation/2026-12-09/migrate-cmr-to-files.mjs), so the
      //    stage-1 -> stage-2 update of the same row, and any regeneration,
      //    overwrites its own file instead of orphaning a new random one.
      const stored = await this.pdfStore.savePdf(pdfBuffer, 'cmr', docId);
      const fileUrl = stored.url;

      await this.documentsService.updateStatus(docId, orgId, finalStatus, fileUrl);
      await this.documentsService.setFileSize(docId, orgId, stored.sizeBytes);

      this.winston.log(
        'flow',
        `CMR stage-${stage} generated for trip ${trip.trip_number as string}`,
        {
          context: 'CmrService',
          tripId,
          documentId: docId,
          stage,
        },
      );

      return {
        documentId: docId,
        status: finalStatus,
        fileUrl,
      };
    } catch (err) {
      this.winston.error(`CMR stage-${stage} generation failed`, {
        context: 'CmrService',
        tripId,
        documentId: docId,
        stage,
        err: err instanceof Error ? { message: err.message, stack: err.stack } : err,
      });

      await this.documentsService.updateStatus(docId, orgId, DocumentStatus.failed);

      return {
        documentId: docId,
        status: DocumentStatus.failed,
        fileUrl: null,
      };
    }
  }
}
