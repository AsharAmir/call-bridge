package app.callbridge.core

import java.net.URI

/** Everything Android keeps about one room. Secrets are base64url strings, as sent on the wire. */
data class Pairing(
    /** Relay origin, without a trailing slash. */
    val origin: String,
    val room: String,
    val androidToken: String,
    val phoneToken: String,
    val key: String,
    /** Gateway SIP `user@host`, or empty. */
    val gateway: String,
) {
    /** `CB1.` + base64url(JSON), for the iPhone. Holds its token and the key: show it only on request. */
    fun code(): String {
        val json = "{\"v\":1,\"u\":${quote(origin)},\"r\":${quote(room)},\"t\":${quote(phoneToken)}," +
            "\"k\":${quote(key)},\"g\":${quote(gateway)}}"
        return "CB1." + Encoding.base64(json.toByteArray())
    }

    /** The code travels in the fragment, which browsers never send to a server. */
    fun qrContent() = "$origin/#pair=${code()}"

    fun crypto() = BridgeCrypto(Encoding.unbase64(key), room)

    override fun toString() = "Pairing(origin=$origin)"

    private fun quote(text: String): String = buildString {
        append('"')
        for (c in text) when {
            c == '"' || c == '\\' -> append('\\').append(c)
            c < ' ' -> append("\\u%04x".format(c.code))
            else -> append(c)
        }
        append('"')
    }

    companion object {
        fun create(origin: String, gateway: String) = Pairing(
            origin = origin,
            room = Encoding.base64(Encoding.randomBytes(16)),
            androidToken = Encoding.base64(Encoding.randomBytes(32)),
            phoneToken = Encoding.base64(Encoding.randomBytes(32)),
            key = Encoding.base64(Encoding.randomBytes(32)),
            gateway = gateway,
        )
    }
}

object RelayOrigin {
    private val LOCAL = setOf("localhost", "127.0.0.1", "10.0.2.2")

    /**
     * The `scheme://host[:port]` of a typed relay address, or null if it is not acceptable: https only,
     * plus http to the development host names when [allowLocalHttp] (debug builds). No path or credentials.
     */
    fun parse(input: String, allowLocalHttp: Boolean): String? {
        var text = input.trim()
        if (text.isEmpty()) return null
        if ("://" !in text) text = "https://$text"
        val uri = runCatching { URI(text) }.getOrNull() ?: return null
        val scheme = uri.scheme?.lowercase() ?: return null
        val host = uri.host?.lowercase() ?: return null
        if (uri.rawUserInfo != null || uri.rawQuery != null || uri.rawFragment != null) return null
        if (uri.rawPath != "" && uri.rawPath != "/") return null
        if (uri.port > 65535 || uri.port == 0) return null
        if (scheme != "https" && !(scheme == "http" && allowLocalHttp && host in LOCAL)) return null
        val default = if (scheme == "https") 443 else 80
        val port = if (uri.port < 0 || uri.port == default) "" else ":${uri.port}"
        return "$scheme://$host$port"
    }
}
