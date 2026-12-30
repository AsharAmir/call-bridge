package io.github.sparkcyf.voicesipagent.voice

/**
 * The `user@host` of a SIP From URI, the only thing an incoming call is authorized by. The user is
 * case-sensitive; the host is held lowercase. Display name, port, URI and header parameters are not part
 * of the identity.
 *
 * The parsers are deliberately strict: anything unusual yields null, which callers must treat as
 * "not allowed".
 */
data class SipIdentity(val user: String, val host: String) {
    override fun toString() = "$user@$host"

    companion object {
        /** RFC 3261 unreserved, user-unreserved and %-escapes. Escapes are compared as written. */
        private val USER = Regex("[A-Za-z0-9\\-_.!~*'()%&=+$,;?/]+")
        private val HOST = Regex("[A-Za-z0-9](?:[A-Za-z0-9\\-.]*[A-Za-z0-9.])?")
        private val IPV6 = Regex("\\[[0-9A-Fa-f:.]+]")
        private val PORT = Regex("[0-9]{1,5}")

        fun of(user: String, host: String): SipIdentity? {
            if (!USER.matches(user) || !(HOST.matches(host) || IPV6.matches(host))) return null
            return SipIdentity(user, host.lowercase())
        }

        /** A `sip:` or `sips:` URI with a user part. */
        fun fromUri(uri: String): SipIdentity? {
            if (uri.any { it <= ' ' || it == '<' || it == '>' || it == '"' || it.code >= 127 }) return null
            val colon = uri.indexOf(':')
            if (colon < 0) return null
            val scheme = uri.substring(0, colon)
            if (!scheme.equals("sip", true) && !scheme.equals("sips", true)) return null
            val rest = uri.substring(colon + 1)
            val at = rest.indexOf('@')
            if (at <= 0 || at != rest.lastIndexOf('@')) return null
            val hostPort = rest.substring(at + 1).substringBefore(';').substringBefore('?')
            val hostEnd = if (hostPort.startsWith("[")) hostPort.indexOf(']') + 1
            else hostPort.indexOf(':').let { if (it < 0) hostPort.length else it }
            val tail = hostPort.substring(hostEnd)
            if (tail.isNotEmpty() && !(tail.startsWith(":") && PORT.matches(tail.substring(1)))) return null
            return of(rest.substring(0, at), hostPort.substring(0, hostEnd))
        }

        /**
         * The value of a From header: `"Name" <uri>;tag=x`, `Name <uri>` or `uri;tag=x`. A quoted display
         * name is skipped as a whole, so a URI written inside it is never taken for the caller's.
         */
        fun fromHeader(value: String): SipIdentity? {
            var rest = value.trim()
            if (rest.startsWith('"')) {
                var i = 1
                while (i < rest.length && rest[i] != '"') i += if (rest[i] == '\\') 2 else 1
                if (i >= rest.length) return null
                rest = rest.substring(i + 1).trim()
                if (!rest.startsWith('<')) return null
            }
            val lt = rest.indexOf('<')
            if (lt < 0) {
                // addr-spec form: everything after the first ';' is a header parameter.
                return if (',' in rest) null else fromUri(rest.substringBefore(';').trim())
            }
            // An unquoted display name is made of tokens, which cannot contain any of these.
            if (rest.substring(0, lt).any { it in "\":@,>\\" }) return null
            val gt = rest.indexOf('>', lt)
            if (gt < 0) return null
            val params = rest.substring(gt + 1).trim()
            if (params.isNotEmpty() && (!params.startsWith(';') || '<' in params || ',' in params)) return null
            return fromUri(rest.substring(lt + 1, gt))
        }
    }
}
