import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { promises as fsp } from 'node:fs';
import * as path from 'node:path';
import { sql } from 'drizzle-orm';
import type { Logger as WinstonLogger } from 'winston';
import { WINSTON_MODULE_PROVIDER } from 'nest-winston';
import { DrizzleProvider } from '../database/drizzle.provider';
import {
  MESSAGING_SERVICE,
  type IMessagingService,
  type EmailAttachment,
} from './messaging.tokens';
import { messageTemplates } from './message-templates';
import { normalizeRoPhone } from '@strawboss/validation';
import { MessageKind, DEFAULT_LOCALE, isLocale, type Locale } from '@strawboss/types';
import {
  signUploadUrl,
  UPLOADS_EXTERNAL_LINK_TTL_SEC,
  UPLOADS_URL_PREFIX,
} from '../uploads/uploads-signing';
import { resolveUploadsRoot } from '../uploads/uploads.service';

interface NotifyRecipientRow {
  name: string;
  phone: string | null;
  email: string | null;
}

interface AvizRequestRow {
  requester_name: string;
  requester_email: string | null;
  requester_phone: string | null;
  driver_name: string;
  driver_email: string | null;
  driver_phone: string;
  company_name: string | null;
  truck_registration_plate: string | null;
  needed_date: string | null;
  notify_recipients: NotifyRecipientRow[];
  organization_id: string;
  beneficiary_email: string | null;
  beneficiary_name: string | null;
  beneficiary_locale: string | null;
}

/**
 * Sends an uploaded aviz to every recipient of a request — an EMAIL with the PDF
 * attached + a download link, and an SMS with the download link. Reuses the
 * deduped fan-out of the transport-confirmation flow. Invoked by the single
 * `message-send` worker (TransportConfirmationProcessor) on the 'aviz-uploaded'
 * job — NOT a second worker on the queue (which would compete for jobs).
 */
@Injectable()
export class AvizNotificationService {
  private readonly jwtSecret: string;

  constructor(
    private readonly drizzleProvider: DrizzleProvider,
    private readonly config: ConfigService,
    @Inject(MESSAGING_SERVICE) private readonly messaging: IMessagingService,
    @Inject(WINSTON_MODULE_PROVIDER) private readonly winston: WinstonLogger,
  ) {
    this.jwtSecret = config.getOrThrow<string>('SUPABASE_JWT_SECRET');
  }

  /** Public web/API origin (same host in prod) used to absolutize the signed link. */
  private publicWebBaseUrl(): string {
    return (
      this.config.get<string>('NEXT_PUBLIC_SITE_URL') ??
      this.config.get<string>('PUBLIC_WEB_URL') ??
      'https://nortiauno.com'
    ).replace(/\/$/, '');
  }

  /**
   * @param opts.dedupeSince enqueue time (epoch ms) of the BullMQ job running this
   *   dispatch — a retried job skips recipients an earlier attempt already handled.
   */
  async dispatch(
    requestId: string,
    fileUrl: string,
    opts: { dedupeSince?: number } = {},
  ): Promise<void> {
    const reqRows = (await this.drizzleProvider.db.execute(
      sql`SELECT tr.requester_name, tr.requester_email, tr.requester_phone,
                 tr.driver_name, tr.driver_email, tr.driver_phone,
                 tr.company_name, tr.truck_registration_plate, tr.needed_date,
                 tr.notify_recipients, tr.organization_id,
                 b.email        AS beneficiary_email,
                 b.display_name AS beneficiary_name,
                 b.locale       AS beneficiary_locale
          FROM trip_requests tr
          LEFT JOIN beneficiaries b ON b.id = tr.beneficiary_id AND b.deleted_at IS NULL
          WHERE tr.id = ${requestId}::uuid LIMIT 1`,
    )) as unknown as AvizRequestRow[];
    const req = reqRows[0];
    if (!req) return;

    const orgRows = (await this.drizzleProvider.db.execute(
      sql`SELECT name FROM organizations WHERE id = ${req.organization_id}::uuid LIMIT 1`,
    )) as unknown as { name: string }[];
    const orgName = orgRows[0]?.name ?? 'StrawBoss';

    // Absolute, signed, no-auth download link (valid ~7 days — the external-link
    // TTL, passed explicitly: the default is the short 24 h response TTL). The
    // egress interceptor only signs HTTP responses, so we sign here.
    const downloadUrl = `${this.publicWebBaseUrl()}${signUploadUrl(
      fileUrl,
      this.jwtSecret,
      Date.now(),
      UPLOADS_EXTERNAL_LINK_TTL_SEC,
    )}`;

    // Read the PDF from the shared uploads bind-mount to attach to the email.
    // The stored fileUrl is `/api/v1/uploads/avize/<uuid>.pdf` (no query).
    let attachments: EmailAttachment[] | undefined;
    try {
      const key = fileUrl.startsWith(UPLOADS_URL_PREFIX)
        ? fileUrl.slice(UPLOADS_URL_PREFIX.length)
        : fileUrl.replace(/^\//, '');
      const abs = path.join(resolveUploadsRoot(this.config), key);
      const content = (await fsp.readFile(abs)).toString('base64');
      // `-` is last in the class, so it is a literal and needs no escape.
      const filename = `aviz-${req.truck_registration_plate ?? requestId}.pdf`.replace(
        /[^\w.-]+/g,
        '_',
      );
      attachments = [{ filename, content, contentType: 'application/pdf' }];
    } catch (err) {
      this.winston.warn('aviz-uploaded: could not read PDF for attachment; sending link only', {
        context: 'AvizNotificationService',
        requestId,
        err: err instanceof Error ? { message: err.message } : err,
      });
    }

    const meta = { orgId: req.organization_id, requestId };

    // Deduped recipient sets — same fan-out order as the confirmation processor:
    // driver first, then the beneficiary email, then every selected contact, with
    // a legacy fallback to the single requester when notify_recipients is empty.
    const seenEmails = new Set<string>();
    const seenPhones = new Set<string>();
    const emailRecipients: Array<{ to: string; name: string | null; locale: Locale }> = [];
    const smsRecipients: string[] = [];

    const addEmail = (raw: string | null, name: string | null, locale: Locale = DEFAULT_LOCALE) => {
      if (!raw) return;
      const key = raw.trim().toLowerCase();
      if (!key || seenEmails.has(key)) return;
      seenEmails.add(key);
      emailRecipients.push({ to: raw, name, locale });
    };
    const addSms = (raw: string | null) => {
      if (!raw) return;
      // Dedupe on the NORMALIZED number (see TransportConfirmationProcessor).
      const key = normalizeRoPhone(raw) ?? raw.replace(/[\s\-()]/g, '');
      if (!key || seenPhones.has(key)) return;
      seenPhones.add(key);
      smsRecipients.push(raw);
    };

    addEmail(req.driver_email, req.driver_name);
    addSms(req.driver_phone);
    const beneficiaryLocale = isLocale(req.beneficiary_locale)
      ? req.beneficiary_locale
      : DEFAULT_LOCALE;
    addEmail(req.beneficiary_email, req.beneficiary_name ?? req.company_name, beneficiaryLocale);
    const notifyRecipients = Array.isArray(req.notify_recipients) ? req.notify_recipients : [];
    for (const r of notifyRecipients) {
      addEmail(r.email, r.name);
      addSms(r.phone);
    }
    if (notifyRecipients.length === 0) {
      addEmail(req.requester_email, req.requester_name);
      addSms(req.requester_phone);
    }

    const logoUrl = this.config.get<string>('EMAIL_LOGO_URL') ?? null;

    // Locale: same reasoning as TransportConfirmationProcessor — driver,
    // notify_recipients contacts and the requester fallback are free-text
    // contacts on trip_requests with no locale of their own, so DEFAULT_LOCALE
    // applies to them. The beneficiary carries its own locale (see
    // beneficiaries.locale) and is rendered per-recipient below instead.

    // Per-recipient isolation: one failing recipient (a DB blip on its outbox INSERT) must
    // not lose the ones after it. Failures are counted and re-thrown AFTER the loops so
    // BullMQ can retry the job; `dedupeSince` makes that retry skip what already went out.
    const sendMeta =
      opts.dedupeSince !== undefined ? { ...meta, dedupeSince: opts.dedupeSince } : meta;
    let failures = 0;
    const guard = async (label: string, fn: () => Promise<unknown>) => {
      try {
        await fn();
      } catch (err) {
        failures += 1;
        this.winston.error(`Aviz notification: ${label} failed`, {
          context: 'AvizNotificationService',
          requestId,
          err: err instanceof Error ? { message: err.message } : String(err),
        });
      }
    };

    // One email per distinct recipient (personalized greeting + PDF attachment).
    for (const r of emailRecipients) {
      await guard('email', async () => {
        const tpl = messageTemplates[MessageKind.aviz_uploaded][r.locale]({
          organizationName: orgName,
          recipientName: r.name,
          companyName: req.company_name,
          truckRegistrationPlate: req.truck_registration_plate,
          neededDate: req.needed_date,
          downloadUrl,
          logoUrl,
        });
        await this.messaging.sendEmail({
          to: r.to,
          subject: tpl.subject,
          body: tpl.body,
          html: tpl.html,
          attachments,
          kind: MessageKind.aviz_uploaded,
          metadata: sendMeta,
        });
      });
    }

    // One SMS (download link) per distinct phone. SMS recipients are driver +
    // free-text contacts only (the beneficiary has no phone in this flow), so
    // DEFAULT_LOCALE applies to all of them.
    if (smsRecipients.length) {
      const sms = messageTemplates[MessageKind.aviz_uploaded_sms][DEFAULT_LOCALE]({
        truckRegistrationPlate: req.truck_registration_plate,
        downloadUrl,
      });
      for (const to of smsRecipients) {
        await guard('sms', async () => {
          await this.messaging.sendSms({
            to,
            body: sms.body,
            kind: MessageKind.aviz_uploaded_sms,
            metadata: sendMeta,
          });
        });
      }
    }

    this.winston.log('flow', `Aviz notification dispatched for request ${requestId}`, {
      context: 'AvizNotificationService',
      requestId,
      emails: emailRecipients.length,
      smsCount: smsRecipients.length,
      attached: !!attachments,
      failures,
    });

    if (failures > 0) {
      throw new Error(`aviz-uploaded: ${failures} recipient(s) failed for request ${requestId}`);
    }
  }
}
