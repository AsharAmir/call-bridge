package io.github.sparkcyf.voicesipagent.pjsua2

import io.github.sparkcyf.voicesipagent.voice.SipIdentity
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class InviteTest {
    private fun invite(requestUser: String, vararg headers: String) =
        (listOf("INVITE sip:$requestUser@203.0.113.5:5062;transport=tls SIP/2.0") + headers + listOf("", "v=0"))
            .joinToString("\r\n")

    @Test
    fun targetPrefersDialHeader() {
        val msg = invite("android-gw", "From: <sip:302@pbx>;tag=1", "X-VSA-Dial: 5551234567")
        assertEquals("5551234567", Invite.target(msg))
    }

    @Test
    fun targetFallsBackToRequestUri() {
        assertEquals("5551234567", Invite.target(invite("5551234567", "From: <sip:302@pbx>;tag=1")))
    }

    @Test
    fun callerFromPaiThenFrom() {
        val withPai = invite("x", "From: \"Desk\" <sip:302@pbx>;tag=1", "P-Asserted-Identity: \"Alice\" <sip:+15550001111@pbx>")
        assertEquals("+15550001111", Invite.caller(withPai).number)
        assertEquals("Alice", Invite.caller(withPai).displayName)
        val compact = invite("x", "f: <sip:302@pbx>;tag=1")
        assertEquals("302", Invite.caller(compact).number)
        assertNull(Invite.caller(compact).displayName)
    }

    @Test
    fun simSlotHeader() {
        assertNull(Invite.line(invite("x", "From: <sip:302@pbx>;tag=1")))
        assertEquals(1, Invite.line(invite("x", "x-vsa-simslot: 1")))
        assertEquals(0, Invite.line(invite("x", "X-VSA-SIMSLOT:0")))
        assertEquals(Invite.INVALID_LINE, Invite.line(invite("x", "X-VSA-SIMSLOT: sim2")))
        assertEquals(Invite.INVALID_LINE, Invite.line(invite("x", "X-VSA-SIMSLOT: -1")))
    }

    @Test
    fun authorizationReadsOnlyTheFromHeader() {
        val iphone = SipIdentity("iphone", "sip.linphone.org")
        fun identity(vararg headers: String) = Invite.fromIdentity(invite("gw", *headers))
        assertEquals(iphone, identity("From: \"iPhone\" <sip:iphone@SIP.linphone.org>;tag=1"))
        assertEquals(iphone, identity("f: <sips:iphone@sip.linphone.org:5061;transport=tls>;tag=1"))
        // PAI neither grants nor replaces.
        val pai = "P-Asserted-Identity: <sip:iphone@sip.linphone.org>"
        assertEquals(SipIdentity("evil", "sip.linphone.org"), identity(pai, "From: <sip:evil@sip.linphone.org>;tag=1"))
        assertNull(identity(pai))
        assertNull(identity())
        // Repeated, folded, or hidden behind a bare CR: refused.
        val good = "From: <sip:iphone@sip.linphone.org>;tag=1"
        val evil = "From: <sip:evil@sip.linphone.org>;tag=1"
        assertNull(identity(evil, good))
        assertNull(identity(good, "f: <sip:evil@sip.linphone.org>"))
        assertNull(identity(good, " <sip:evil@sip.linphone.org>"))
        assertNull(identity("Subject: x\r$evil", good))
        // A continuation of another header that merely looks like From.
        assertEquals(SipIdentity("evil", "sip.linphone.org"), identity("Subject: x", " $good", evil))
        // Text in the body is not a header.
        assertNull(Invite.fromIdentity(invite("gw") + "\r\n" + good))
    }

    @Test
    fun headersStopAtBody() {
        val msg = invite("5551234567") + "\r\nX-VSA-Dial: 999"
        assertEquals("5551234567", Invite.target(msg))
    }
}
