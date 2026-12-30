package app.callbridge.core

import org.json.JSONObject

enum class CommandState {
    /** Stored, not yet handed to the SMS API. */
    QUEUED,

    /** Handed, or about to be handed, to the SMS API: never to be sent again. */
    SENDING,
    SENT,
    DELIVERED,
    FAILED,

    /** It may or may not have gone out. */
    UNKNOWN,
    ;

    val wire get() = name.lowercase()
}

/** The plaintext JSON payloads of the protocol. */
object Payloads {
    /** The relay takes at most 15,000 base64url characters of ciphertext: this many bytes and the 16-byte tag. */
    const val MAX_PLAINTEXT_BYTES = 15_000 / 4 * 3 - 16
    private const val TRUNCATED = "… [truncated]"

    fun sms(from: String, name: String?, body: String, ts: Long, sim: Int?): String {
        fun encode(text: String) = JSONObject().put("type", "sms").put("from", from.take(100))
            .put("name", name?.take(100) ?: JSONObject.NULL).put("body", text).put("ts", ts)
            .put("sim", sim ?: JSONObject.NULL).toString()
        var text = body
        var json = encode(text)
        var keep = text.length
        while (json.toByteArray().size > MAX_PLAINTEXT_BYTES) {
            keep = keep * 3 / 4
            if (keep > 0 && body[keep - 1].isHighSurrogate()) keep--
            text = body.substring(0, keep) + TRUNCATED
            json = encode(text)
        }
        return json
    }

    fun missed(from: String?, name: String?, ts: Long): String = JSONObject().put("type", "missed")
        .put("from", from?.take(100) ?: JSONObject.NULL).put("name", name?.take(100) ?: JSONObject.NULL)
        .put("ts", ts).toString()

    fun call(outgoing: Boolean, number: String?, name: String?, ts: Long, durationSeconds: Long): String = JSONObject()
        .put("type", "call").put("dir", if (outgoing) "out" else "in")
        .put("number", number?.take(100) ?: JSONObject.NULL).put("name", name?.take(100) ?: JSONObject.NULL)
        .put("ts", ts).put("duration", durationSeconds.coerceAtLeast(0)).toString()

    fun status(ref: String, state: CommandState, error: String?, ts: Long): String = JSONObject()
        .put("type", "status").put("ref", ref).put("state", state.wire)
        .put("error", error ?: JSONObject.NULL).put("ts", ts).toString()

    data class Send(val to: String, val body: String, val sim: Int?, val ts: Long)

    /** Null for anything that is not a well-formed `send`, including unknown types. */
    fun parseSend(json: String): Send? {
        val o = runCatching { JSONObject(json) }.getOrNull() ?: return null
        if (o.opt("type") != "send") return null
        val to = o.opt("to") as? String ?: return null
        val body = o.opt("body") as? String ?: return null
        val ts = (o.opt("ts") as? Number)?.toLong() ?: return null
        val sim = when (val v = o.opt("sim")) {
            null, JSONObject.NULL -> null
            // A slot that cannot be read must not silently become the default SIM.
            is Int -> v.takeIf { it >= 0 } ?: return null
            else -> return null
        }
        return Send(to, body, sim, ts)
    }
}
