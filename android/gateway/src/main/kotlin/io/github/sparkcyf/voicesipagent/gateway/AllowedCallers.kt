package io.github.sparkcyf.voicesipagent.gateway

import io.github.sparkcyf.voicesipagent.voice.CallLeg
import io.github.sparkcyf.voicesipagent.voice.SipIdentity

/** Who may place a call through the SIM. */
fun interface CallerPolicy {
    fun allows(inbound: CallLeg): Boolean
}

/** Exact `user@host` allow list; an empty list refuses everyone. */
data class AllowedCallers(val identities: Set<SipIdentity>) : CallerPolicy {
    override fun allows(inbound: CallLeg): Boolean = inbound.fromIdentity?.let { it in identities } == true

    override fun toString() = identities.joinToString(",").ifEmpty { "none" }

    companion object {
        /**
         * [setting] is a comma separated list of `user@host`; a bare `user` means that user at [domain].
         * A blank setting means [inboundTarget] (the iPhone account). Entries that cannot be read are
         * dropped, never widened: a non-blank setting with no usable entry refuses everyone.
         */
        fun of(setting: String, inboundTarget: String, domain: String): AllowedCallers {
            val source = setting.ifBlank { inboundTarget }
            return AllowedCallers(source.split(',').mapNotNull { entry(it, domain) }.toSet())
        }

        private fun entry(text: String, domain: String): SipIdentity? {
            var value = text.trim()
            if (value.isEmpty()) return null
            val scheme = value.substringBefore(':').lowercase()
            if (':' in value && (scheme == "sip" || scheme == "sips")) value = value.substringAfter(':')
            if ('@' !in value) value = "$value@${domain.trim()}"
            return SipIdentity.fromUri("sip:$value")
        }
    }
}
