/** Hard deadline for one Resend call (F06). fetch() has no default timeout of its own. */
export const RESEND_TIMEOUT_MS = 10_000;

export interface ResendSendResult {
  ok: boolean;
  providerId?: string;
  error?: string;
}

/** A Resend attachment: base64 `content` + `filename` (content_type optional). */
export interface ResendAttachment {
  filename: string;
  content: string;
  contentType?: string;
}

/** POST a single email to the Resend API. Never throws — returns a result. */
export async function postResendEmail(
  apiKey: string,
  from: string,
  msg: {
    to: string;
    subject: string;
    html?: string | null;
    text: string;
    attachments?: ResendAttachment[];
  },
): Promise<ResendSendResult> {
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from,
        to: msg.to,
        subject: msg.subject,
        html: msg.html ?? undefined,
        text: msg.text,
        attachments: msg.attachments?.length
          ? msg.attachments.map((a) => ({
              filename: a.filename,
              content: a.content,
              content_type: a.contentType,
            }))
          : undefined,
      }),
      // F06: bound the whole exchange (connect + headers + body). A stalled Resend call
      // used to hold a message-send worker slot / a public request until undici's ~5 min
      // default. NB: a timeout is ambiguous (the email may still have gone out) — the
      // row is marked failed and a manual retry can duplicate, which beats hanging.
      signal: AbortSignal.timeout(RESEND_TIMEOUT_MS),
    });
    if (!res.ok) {
      return { ok: false, error: `Resend ${res.status}: ${(await res.text()).slice(0, 300)}` };
    }
    const json = (await res.json()) as { id?: string };
    return { ok: true, providerId: json.id };
  } catch (err) {
    if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      return { ok: false, error: `Resend timeout after ${RESEND_TIMEOUT_MS} ms` };
    }
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
