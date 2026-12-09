import { Injectable, Inject } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { sql } from 'drizzle-orm';
import type { Logger } from 'winston';
import { WINSTON_MODULE_PROVIDER } from 'nest-winston';
import { DrizzleProvider } from '../database/drizzle.provider';
import { MessageChannel } from '@strawboss/types';
import type {
  IMessagingService,
  MessageSendResult,
  SendEmailParams,
  SendSmsParams,
} from './messaging.tokens';
import { postResendEmail } from './resend-client';
import { normalizeRoPhone } from '@strawboss/validation';
import { INVALID_PHONE_ERROR } from './messaging.tokens';
import { isFeatureEnabled, type FeatureKey } from '@strawboss/types';
import { FeaturesService } from '../features/features.service';

/** Shown in the /messages monitor so the reason is legible, not a mystery. */
const FEATURE_DISABLED_REASON = 'Funcție dezactivată pentru organizație';

/**
 * Real outbound messaging: email via Resend, SMS via the outbound_messages outbox
 * (delivered by the custom SIM-gateway app that polls /fleet/checkin). Every send
 * is persisted to `outbound_messages` for the admin monitor + retry. Email without
 * a configured RESEND_API_KEY is marked failed (honest, actionable) rather than
 * silently dropped. Drop-in for the stub: no call site changes.
 */
@Injectable()
export class ResendMessagingService implements IMessagingService {
  constructor(
    private readonly features: FeaturesService,
    private readonly drizzleProvider: DrizzleProvider,
    private readonly config: ConfigService,
    @Inject(WINSTON_MODULE_PROVIDER) private readonly winston: Logger,
  ) {}

  private orgOf(meta?: Record<string, unknown>): string | null {
    const v = meta?.orgId ?? meta?.organizationId;
    return typeof v === 'string' ? v : null;
  }
  private requestOf(meta?: Record<string, unknown>): string | null {
    const v = meta?.requestId ?? meta?.tripRequestId;
    return typeof v === 'string' ? v : null;
  }

  private async insertRow(
    channel: MessageChannel,
    p: { to: string; subject?: string; body: string; html?: string; kind: string },
    orgId: string | null,
    requestId: string | null,
  ): Promise<string> {
    const rows = (await this.drizzleProvider.db.execute(
      sql`INSERT INTO outbound_messages (
            organization_id, channel, kind, to_address, subject, body, html, trip_request_id
          ) VALUES (
            ${orgId}::uuid, ${channel}, ${p.kind}, ${p.to}, ${p.subject ?? null},
            ${p.body}, ${p.html ?? null}, ${requestId}::uuid
          )
          RETURNING id`,
    )) as unknown as { id: string }[];
    return rows[0].id;
  }

  private async markSent(id: string, providerId: string | null): Promise<void> {
    await this.drizzleProvider.db.execute(
      sql`UPDATE outbound_messages
          SET status = 'sent', provider_message_id = ${providerId}, error = NULL,
              attempts = attempts + 1, sent_at = now(), updated_at = now()
          WHERE id = ${id}::uuid`,
    );
  }

  private async markFailed(id: string, error: string): Promise<void> {
    await this.drizzleProvider.db.execute(
      sql`UPDATE outbound_messages
          SET status = 'failed', error = ${error.slice(0, 500)},
              attempts = attempts + 1, updated_at = now()
          WHERE id = ${id}::uuid`,
    );
  }

  /**
   * `metadata.dedupeSince` (epoch ms) — see SendEmailParams.metadata. True when a
   * non-failed row for the same request / channel / kind / address already exists at or
   * after that instant, i.e. an earlier attempt of the SAME job already handled this
   * recipient (a row that failed only because the number is invalid also counts: it will
   * never succeed, so re-inserting it on every attempt would just add noise).
   */
  private async alreadyHandled(
    channel: MessageChannel,
    kind: string,
    to: string,
    meta?: Record<string, unknown>,
  ): Promise<boolean> {
    const since = meta?.dedupeSince;
    const requestId = this.requestOf(meta);
    if (typeof since !== 'number' || !Number.isFinite(since) || !requestId) return false;
    const rows = (await this.drizzleProvider.db.execute(
      sql`SELECT 1 AS hit FROM outbound_messages
          WHERE trip_request_id = ${requestId}::uuid
            AND channel = ${channel}
            AND kind = ${kind}
            AND lower(to_address) = lower(${to})
            AND (status <> 'failed' OR error = ${INVALID_PHONE_ERROR})
            AND created_at >= to_timestamp(${since / 1000})
          LIMIT 1`,
    )) as unknown as { hit: number }[];
    return rows.length > 0;
  }

  async sendEmail(params: SendEmailParams): Promise<MessageSendResult> {
    if (await this.alreadyHandled(MessageChannel.email, params.kind, params.to, params.metadata)) {
      return { ok: true, skipped: true };
    }
    const orgId = this.orgOf(params.metadata);
    const id = await this.insertRow(
      MessageChannel.email,
      params,
      orgId,
      this.requestOf(params.metadata),
    );

    if (await this.channelDisabled(orgId, 'messaging.email')) {
      await this.markFailed(id, FEATURE_DISABLED_REASON);
      return { ok: false, id, error: FEATURE_DISABLED_REASON };
    }

    const key = this.config.get<string>('RESEND_API_KEY');
    const from = this.config.get<string>('RESEND_FROM');
    if (!key || !from) {
      this.winston.warn(`[messaging] email not sent — RESEND not configured (${params.kind})`, {
        context: 'ResendMessagingService',
        to: params.to,
      });
      const error = 'RESEND_API_KEY / RESEND_FROM not configured';
      await this.markFailed(id, error);
      return { ok: false, id, error };
    }

    const result = await postResendEmail(key, from, {
      to: params.to,
      subject: params.subject,
      html: params.html ?? null,
      text: params.body,
      attachments: params.attachments,
    });
    if (result.ok) {
      await this.markSent(id, result.providerId ?? null);
      return { ok: true, id };
    }
    const error = result.error ?? 'unknown error';
    await this.markFailed(id, error);
    return { ok: false, id, error };
  }

  async sendSms(params: SendSmsParams): Promise<MessageSendResult> {
    // SMS is delivered by the SIM-gateway app: persist as pending; the device
    // claims it on /fleet/checkin and reports back sent/failed.
    //
    // The recipient is normalized to E.164 HERE (N01): the gateway app only accepts
    // `^\+?[0-9]{8,15}$`, and a number typed as "0722 123 456" used to reach the phone
    // verbatim and come back as "Invalid phone number". A number that cannot be
    // normalized never reaches the gateway at all — its row is written (so the monitor
    // shows WHY) and marked failed immediately.
    const to = normalizeRoPhone(params.to);
    if (
      await this.alreadyHandled(MessageChannel.sms, params.kind, to ?? params.to, params.metadata)
    ) {
      return { ok: true, skipped: true };
    }
    const orgId = this.orgOf(params.metadata);
    const id = await this.insertRow(
      MessageChannel.sms,
      { to: to ?? params.to, body: params.body, kind: params.kind },
      orgId,
      this.requestOf(params.metadata),
    );

    if (await this.channelDisabled(orgId, 'messaging.sms')) {
      await this.markFailed(id, FEATURE_DISABLED_REASON);
      return { ok: false, id, error: FEATURE_DISABLED_REASON };
    }

    if (!to) {
      this.winston.warn(`[messaging] sms not queued — invalid phone number (${params.kind})`, {
        context: 'ResendMessagingService',
      });
      await this.markFailed(id, INVALID_PHONE_ERROR);
      return { ok: false, id, error: INVALID_PHONE_ERROR };
    }
    return { ok: true, id };
  }

  /*
   * Gated AFTER the row is written, then marked failed — deliberately.
   *
   * Blocking before the insert would leave nothing at all in /messages, so an
   * operator whose organization has messaging switched off would see silence
   * and no way to find out why. A failed row with a reason is the same promise
   * the rest of the outbox makes: nothing disappears quietly.
   *
   * Fails OPEN when the caller passed no org in metadata — the gate cannot
   * invent one, and refusing to send would be worse than sending.
   */
  private async channelDisabled(orgId: string | null, key: FeatureKey): Promise<boolean> {
    if (!orgId) return false;
    return !isFeatureEnabled(await this.features.getDisabledForOrg(orgId), key);
  }
}
