package com.smsgateway.app

import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.net.Uri
import android.os.Build
import android.telephony.SmsManager
import java.text.Normalizer

/**
 * Sends SMS via the device SIM.
 *
 * v1.4 (N01) changes, all aimed at the incident where every driver SMS since 2026-09-11
 * was lost on a Samsung gateway:
 *
 *  - [sendTracked] — the pull-mode path. Every part carries a "sent" PendingIntent that
 *    [SmsSentReceiver] turns into the REAL per-SMS outcome ([SmsResults]); before, the
 *    app reported "sent" as soon as SmsManager returned.
 *  - SecurityException fallback — on the affected Samsung build a UCS-2 (diacritics) or
 *    multipart send throws `SecurityException ... getGroupIdLevel1` unless READ_PHONE_STATE
 *    has been granted at runtime. If the multipart call is refused, each part is sent on its
 *    own with `sendTextMessage` (they arrive as separate texts instead of one concatenated
 *    message — far better than losing the SMS).
 *  - [isValidPhone] / [cleanPhone] tolerate formatting ("0722 123 456", "+40 722-123-456",
 *    NBSP...): the number is cleaned first, then validated.
 */
object SmsSender {

    const val ACTION_SMS_SENT = "com.smsgateway.app.SMS_SENT"
    const val EXTRA_SMS_ID = "smsId"

    private val PHONE_RE = Regex("^\\+?[0-9]{8,15}$")

    /**
     * Strip everything but digits and a LEADING '+' (spaces, dashes, dots, parentheses,
     * NBSP, zero-width marks, "tel:" prefixes). Full-width digits are folded to ASCII first.
     */
    fun cleanPhone(raw: String): String {
        val folded = Normalizer.normalize(raw, Normalizer.Form.NFKC)
        val sb = StringBuilder()
        for (ch in folded) {
            if (ch in '0'..'9') sb.append(ch) else if (ch == '+' && sb.isEmpty()) sb.append(ch)
        }
        return sb.toString()
    }

    fun isValidPhone(phone: String): Boolean = PHONE_RE.matches(cleanPhone(phone))

    private fun smsManager(context: Context): SmsManager =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            context.getSystemService(SmsManager::class.java)
        } else {
            @Suppress("DEPRECATION")
            SmsManager.getDefault()
        }

    /**
     * Fire-and-forget send for the legacy LAN HTTP server (no result tracking). Returns
     * `(true, null)` once the message was handed to the radio, `(false, error)` otherwise.
     * Long messages are split; a refused multipart call falls back to per-part sends.
     */
    fun sendSms(context: Context, phone: String, message: String): Pair<Boolean, String?> {
        return try {
            val sm = smsManager(context)
            val to = cleanPhone(phone)
            val parts = sm.divideMessage(message)
            if (parts.size > 1) {
                try {
                    sm.sendMultipartTextMessage(to, null, parts, null, null)
                } catch (_: SecurityException) {
                    for (p in parts) sm.sendTextMessage(to, null, p, null, null)
                }
            } else {
                sm.sendTextMessage(to, null, message, null, null)
            }
            true to null
        } catch (e: Exception) {
            false to (e.message ?: e.javaClass.simpleName)
        }
    }

    /**
     * Pull-mode send with real result tracking. All outcomes — including an immediate
     * failure — end up in [SmsResults] (and from there in the next check-in's report);
     * nothing is returned for the caller to report.
     *
     * Returns `(partsHandedToRadio, firstError)` only so the caller can log it.
     */
    fun sendTracked(
        context: Context,
        prefs: SharedPreferences,
        smsId: String,
        phone: String,
        message: String,
    ): Pair<Int, String?> {
        val to = cleanPhone(phone)
        var handed = 0
        var error: String? = null
        var total = 1
        var registered = false

        try {
            val sm = smsManager(context)
            val parts = sm.divideMessage(message)
            total = maxOf(parts.size, 1)
            // Register BEFORE sending: a fast result broadcast must find its entry.
            SmsResults.begin(prefs, smsId, total, System.currentTimeMillis())
            registered = true

            if (parts.isEmpty()) {
                error = "empty message"
            } else if (parts.size == 1) {
                sm.sendTextMessage(to, null, parts[0], sentIntent(context, smsId, 0), null)
                handed = 1
            } else {
                try {
                    val sent = ArrayList<PendingIntent>(parts.size)
                    for (i in parts.indices) sent.add(sentIntent(context, smsId, i))
                    sm.sendMultipartTextMessage(to, null, parts, sent, null)
                    handed = parts.size
                } catch (_: SecurityException) {
                    // Samsung getGroupIdLevel1 without READ_PHONE_STATE: send part by part.
                    for (i in parts.indices) {
                        sm.sendTextMessage(to, null, parts[i], sentIntent(context, smsId, i), null)
                        handed = i + 1
                    }
                }
            }
        } catch (e: Exception) {
            error = "${e.javaClass.simpleName}: ${e.message ?: "send failed"}".take(300)
            // The exception can fire before begin() ran (SmsManager unavailable): make sure
            // an entry exists so the failure below finalizes into a report. When begin()
            // DID run, leave its counters alone — a result broadcast may already be in.
            if (!registered) SmsResults.begin(prefs, smsId, 1, System.currentTimeMillis())
        }

        // Parts that never reached the radio will never produce a broadcast: count them
        // as failed now. When every part is accounted for the SMS is finalized and queued.
        for (i in handed until total) {
            SmsResults.onPartResult(prefs, smsId, false, error ?: "send failed")
        }
        return handed to error
    }

    private fun sentIntent(context: Context, smsId: String, part: Int): PendingIntent {
        // Explicit component + unique data URI => one distinct PendingIntent per (sms, part);
        // the extras ride along inside it. FLAG_IMMUTABLE is enough: only the result code
        // is filled in by the telephony stack.
        val intent = Intent(context, SmsSentReceiver::class.java)
            .setAction(ACTION_SMS_SENT)
            .setData(Uri.parse("smssent://$smsId/$part"))
            .putExtra(EXTRA_SMS_ID, smsId)
        return PendingIntent.getBroadcast(
            context,
            0,
            intent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
    }
}
