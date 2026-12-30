package app.callbridge.core

import java.io.IOException
import java.util.concurrent.TimeUnit
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject

/** A relay reply that was not the expected success. [code] 0 means it was not understood. */
class RelayError(val code: Int, val error: String) : IOException("relay $code $error")

data class RelayMessage(val seq: Long, val id: String, val n: String, val ct: String, val at: Long?)

data class RelayPage(val messages: List<RelayMessage>, val more: Boolean)

/** The Android side of the relay's HTTP and WebSocket API. Calls block; failures throw IOException. */
class RelayClient(private val pairing: Pairing, private val http: OkHttpClient = defaultHttp()) {
    private val base = "${pairing.origin}/v1/rooms"
    private val room = "$base/${pairing.room}"

    fun createRoom(setupCode: String) {
        val body = JSONObject().put("room", pairing.room)
            .put("androidTokenHash", Encoding.sha256Hex(pairing.androidToken))
            .put("phoneTokenHash", Encoding.sha256Hex(pairing.phoneToken))
        // No bearer token yet: the setup code is the authorization.
        execute(Request.Builder().url(base).header("X-Setup-Code", setupCode).post(json(body)).build(), 201) {}
    }

    /** A room that is already gone counts as deleted. */
    fun deleteRoom() {
        try {
            execute(request(room).delete().build(), 204) {}
        } catch (e: RelayError) {
            // The relay cannot tell a deleted room from a bad token.
            if (e.code != 404 && e.code != 401) throw e
        }
    }

    fun post(id: String, sealed: Sealed, notify: Boolean) {
        val body = JSONObject().put("id", id).put("n", sealed.n).put("ct", sealed.ct).put("notify", notify)
        execute(request("$room/messages").post(json(body)).build(), 200) {}
    }

    fun messages(after: Long): RelayPage = execute(request("$room/messages?after=$after").build(), 200) { response ->
        try {
            val root = JSONObject(response.body!!.string())
            val array = root.getJSONArray("messages")
            val messages = (0 until array.length()).map { i ->
                val m = array.getJSONObject(i)
                RelayMessage(m.getLong("seq"), m.optString("id"), m.optString("n"), m.optString("ct"),
                    (m.opt("at") as? Number)?.toLong())
            }
            RelayPage(messages, root.optBoolean("more"))
        } catch (e: org.json.JSONException) {
            throw RelayError(0, "bad_response")
        }
    }

    fun ack(seq: Long) {
        execute(request("$room/ack").post(json(JSONObject().put("seq", seq))).build(), 204) {}
    }

    fun heartbeat(calls: String, battery: Int, charging: Boolean) {
        val body = JSONObject().put("calls", calls).put("battery", battery.coerceIn(0, 100)).put("charging", charging)
        execute(request("$room/heartbeat").post(json(body)).build(), 204) {}
    }

    fun webSocket(listener: WebSocketListener): WebSocket = http.newWebSocket(request("$room/ws").build(), listener)

    private fun request(url: String) =
        Request.Builder().url(url).header("Authorization", "Bearer ${pairing.androidToken}")

    private fun json(body: JSONObject) = body.toString().toRequestBody(JSON)

    private fun <T> execute(request: Request, expected: Int, read: (Response) -> T): T =
        http.newCall(request).execute().use { response ->
            if (response.code != expected) {
                val error = runCatching { JSONObject(response.peekBody(1024).string()).optString("error") }.getOrNull()
                // Only a short token is kept, so nothing echoed by a server reaches the log.
                throw RelayError(response.code, error?.takeIf { it.matches(Regex("[a-z_]{1,40}")) } ?: "error")
            }
            read(response)
        }

    companion object {
        private val JSON = "application/json".toMediaType()

        fun defaultHttp(): OkHttpClient = OkHttpClient.Builder()
            // Redirects could carry the setup code or a message to another server.
            .followRedirects(false)
            .followSslRedirects(false)
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(30, TimeUnit.SECONDS)
            .callTimeout(60, TimeUnit.SECONDS)
            .pingInterval(60, TimeUnit.SECONDS)
            .build()
    }
}
