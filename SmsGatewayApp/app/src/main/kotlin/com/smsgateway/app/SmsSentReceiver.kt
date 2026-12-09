package com.smsgateway.app

import android.app.Activity
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.telephony.SmsManager

/**
 * Receives the per-part "sent" result of [SmsSender.sendTracked] (v1.4).
 *
 * Declared in the manifest (not registered at runtime) on purpose: the result can arrive
 * while the service process was killed and relaunched, and a runtime receiver would be gone.
 * Not exported — the PendingIntents that fire it are explicit and immutable.
 *
 * The receiver only does an O(1) SharedPreferences update through [SmsResults]; the actual
 * report to the backend happens on the next check-in.
 */
class SmsSentReceiver : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != SmsSender.ACTION_SMS_SENT) return
        val id = intent.getStringExtra(SmsSender.EXTRA_SMS_ID) ?: return
        val prefs = Prefs.of(context)

        val ok = resultCode == Activity.RESULT_OK
        val error = if (ok) null else describe(resultCode)
        val finished = SmsResults.onPartResult(prefs, id, ok, error)

        if (finished != null) {
            val line = if (finished.status == "sent") {
                "✓ SMS ${id.take(8)}: trimis (confirmat de radio)"
            } else {
                "✗ SMS ${id.take(8)}: ${finished.error}"
            }
            LogBuffer.add(line)
        }
    }

    private fun describe(code: Int): String = when (code) {
        SmsManager.RESULT_ERROR_GENERIC_FAILURE -> "RESULT_ERROR_GENERIC_FAILURE"
        SmsManager.RESULT_ERROR_RADIO_OFF -> "RESULT_ERROR_RADIO_OFF (modul avion?)"
        SmsManager.RESULT_ERROR_NULL_PDU -> "RESULT_ERROR_NULL_PDU"
        SmsManager.RESULT_ERROR_NO_SERVICE -> "RESULT_ERROR_NO_SERVICE (fara semnal)"
        else -> "SMS result code $code"
    }
}
