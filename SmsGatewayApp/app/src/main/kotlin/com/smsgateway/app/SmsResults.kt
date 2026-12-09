package com.smsgateway.app

import android.content.SharedPreferences
import org.json.JSONArray
import org.json.JSONObject

/** One SMS outcome waiting to be reported to the backend on the next check-in. */
data class SmsReport(val id: String, val status: String, val error: String?)

/**
 * Per-SMS send accounting + the queue of reports for the next check-in (v1.4, N01).
 *
 * WHY this exists: until v1.3 the gateway reported "sent" the moment `SmsManager` accepted
 * the call, before the radio had produced any result, and a multipart message that threw
 * halfway was reported as one failure. Now every part gets a "sent" PendingIntent; the
 * [SmsSentReceiver] feeds each part's result here and the SMS is reported ONCE, when all
 * its parts have answered: `sent` if every part went out, `failed` (with the first error)
 * otherwise.
 *
 * Everything lives in [SharedPreferences] so it survives the process being killed between
 * the send and the broadcast (the manifest receiver relaunches the process).
 *
 * THREADING: the receiver runs on the main thread, [CheckinClient] on the poll thread.
 * Every public method takes the one object lock, and the report queue is edited by id
 * (never "load, clear, save") so a result that lands while a check-in is in flight is not
 * lost when that check-in completes.
 */
object SmsResults {
    private const val KEY_INFLIGHT = "smsInFlight" // JSON object: id -> {n, ok, bad, err, at}
    private const val MAX_QUEUE = 200

    /** A part result that never arrives (OEM swallowed the broadcast) is assumed "sent". */
    const val INFLIGHT_TIMEOUT_MS = 90_000L

    // ── in-flight sends ─────────────────────────────────────────────────────────

    /** Register an SMS of [parts] parts as handed to the radio (results pending). */
    @Synchronized
    fun begin(prefs: SharedPreferences, id: String, parts: Int, nowMs: Long) {
        val map = loadInflight(prefs)
        map.put(
            id,
            JSONObject().apply {
                put("n", parts)
                put("ok", 0)
                put("bad", 0)
                put("at", nowMs)
            },
        )
        prefs.edit().putString(KEY_INFLIGHT, map.toString()).apply()
    }

    /**
     * Record one part's outcome. When the last part answers, the SMS is finalized: the
     * report is queued, counters are bumped and `true` (all parts ok) / `false` is
     * returned together with the report; otherwise returns null (still waiting, or an
     * unknown/duplicate/already-expired id).
     */
    @Synchronized
    fun onPartResult(
        prefs: SharedPreferences,
        id: String,
        ok: Boolean,
        error: String?,
    ): SmsReport? {
        val map = loadInflight(prefs)
        val e = map.optJSONObject(id) ?: return null
        val okCount = e.optInt("ok", 0) + if (ok) 1 else 0
        val badCount = e.optInt("bad", 0) + if (ok) 0 else 1
        val n = e.optInt("n", 1)
        if (!ok && e.optString("err", "").isEmpty() && !error.isNullOrBlank()) {
            e.put("err", error.take(300))
        }
        e.put("ok", okCount)
        e.put("bad", badCount)

        if (okCount + badCount < n) {
            prefs.edit().putString(KEY_INFLIGHT, map.toString()).apply()
            return null
        }

        map.remove(id)
        prefs.edit().putString(KEY_INFLIGHT, map.toString()).apply()
        val failed = badCount > 0
        val report = SmsReport(
            id,
            if (failed) "failed" else "sent",
            if (failed) e.optString("err", "").ifBlank { "SMS send failed" } else null,
        )
        enqueueLocked(prefs, report)
        if (failed) {
            Prefs.incSmsFailed(prefs)
            Prefs.setLastError(prefs, "SMS $id: ${report.error}")
        } else {
            Prefs.incSmsSent(prefs)
        }
        return report
    }

    /**
     * Finalize every in-flight SMS older than [INFLIGHT_TIMEOUT_MS] as `sent`: the call to
     * SmsManager returned without an exception (the v1.3 semantic), only the radio result
     * is missing. Reporting it keeps the row from sitting "claimed" until the server's
     * lease expires and a duplicate is sent. Returns how many were finalized.
     */
    @Synchronized
    fun expireStale(prefs: SharedPreferences, nowMs: Long): Int {
        val map = loadInflight(prefs)
        val stale = ArrayList<String>()
        val keys = map.keys()
        while (keys.hasNext()) {
            val k = keys.next()
            val at = map.optJSONObject(k)?.optLong("at", 0L) ?: 0L
            if (nowMs - at > INFLIGHT_TIMEOUT_MS) stale.add(k)
        }
        if (stale.isEmpty()) return 0
        for (id in stale) {
            val e = map.optJSONObject(id)
            map.remove(id)
            val badCount = e?.optInt("bad", 0) ?: 0
            if (badCount > 0) {
                enqueueLocked(prefs, SmsReport(id, "failed", e?.optString("err", "")?.ifBlank { null }))
                Prefs.incSmsFailed(prefs)
            } else {
                enqueueLocked(prefs, SmsReport(id, "sent", null))
                Prefs.incSmsSent(prefs)
            }
        }
        prefs.edit().putString(KEY_INFLIGHT, map.toString()).apply()
        return stale.size
    }

    @Synchronized
    fun inFlightCount(prefs: SharedPreferences): Int = loadInflight(prefs).length()

    /**
     * True when this SMS id is already being sent or already has a report waiting for the
     * next check-in. A server that re-serves such an id (the report has not landed yet)
     * must NOT make the phone send the text a second time.
     */
    @Synchronized
    fun isKnown(prefs: SharedPreferences, id: String): Boolean =
        loadInflight(prefs).has(id) || loadQueue(prefs).any { it.id == id }

    // ── report queue ────────────────────────────────────────────────────────────

    /** Reports waiting for the next check-in (oldest first). */
    @Synchronized
    fun queued(prefs: SharedPreferences): List<SmsReport> = loadQueue(prefs)

    @Synchronized
    fun enqueue(prefs: SharedPreferences, report: SmsReport) = enqueueLocked(prefs, report)

    /** Drop the reports whose ids were just delivered; anything queued since stays. */
    @Synchronized
    fun remove(prefs: SharedPreferences, ids: Set<String>) {
        if (ids.isEmpty()) return
        saveQueue(prefs, loadQueue(prefs).filter { it.id !in ids })
    }

    // ── helpers (caller holds the lock) ─────────────────────────────────────────

    private fun enqueueLocked(prefs: SharedPreferences, report: SmsReport) {
        val q = loadQueue(prefs).filter { it.id != report.id }.toMutableList()
        q.add(report)
        saveQueue(prefs, if (q.size > MAX_QUEUE) q.subList(q.size - MAX_QUEUE, q.size) else q)
    }

    private fun loadInflight(prefs: SharedPreferences): JSONObject =
        try {
            JSONObject(prefs.getString(KEY_INFLIGHT, null) ?: "{}")
        } catch (_: Exception) {
            JSONObject()
        }

    private fun loadQueue(prefs: SharedPreferences): List<SmsReport> {
        val raw = prefs.getString(Prefs.KEY_PENDING_REPORTS, null) ?: return emptyList()
        return try {
            val arr = JSONArray(raw)
            (0 until arr.length()).map { i ->
                val o = arr.getJSONObject(i)
                SmsReport(
                    o.getString("id"),
                    o.getString("status"),
                    o.optString("error", "").ifBlank { null },
                )
            }
        } catch (_: Exception) {
            emptyList()
        }
    }

    private fun saveQueue(prefs: SharedPreferences, reports: List<SmsReport>) {
        val arr = JSONArray()
        for (r in reports) {
            arr.put(
                JSONObject().apply {
                    put("id", r.id)
                    put("status", r.status)
                    r.error?.let { put("error", it) }
                },
            )
        }
        prefs.edit().putString(Prefs.KEY_PENDING_REPORTS, arr.toString()).apply()
    }
}
