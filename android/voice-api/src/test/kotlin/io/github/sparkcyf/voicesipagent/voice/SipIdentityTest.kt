package io.github.sparkcyf.voicesipagent.voice

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Test

class SipIdentityTest {
    private val iphone = SipIdentity("iphone", "sip.linphone.org")

    @Test fun readsTheUriWhateverSurroundsIt() {
        for (value in listOf(
            "<sip:iphone@sip.linphone.org>;tag=1",
            "sip:iphone@sip.linphone.org;tag=1",
            "iPhone <sips:iphone@Sip.Linphone.ORG:5061>",
            "\"Ali, \\\"the\\\" <one>\" <sip:iphone@sip.linphone.org;transport=tls;x=y>;tag=1",
            "  <SIP:iphone@sip.linphone.org?Subject=x>  ",
        )) assertEquals(value, iphone, SipIdentity.fromHeader(value))
    }

    @Test fun displayNamesCannotImpersonate() {
        val evil = SipIdentity("evil", "attacker.example")
        assertEquals(evil, SipIdentity.fromHeader("\"<sip:iphone@sip.linphone.org>\" <sip:evil@attacker.example>"))
        assertEquals(evil, SipIdentity.fromHeader("\"iphone@sip.linphone.org\" <sip:evil@attacker.example>"))
        assertEquals(evil, SipIdentity.fromHeader("\"x\\\" <sip:iphone@sip.linphone.org>\" <sip:evil@attacker.example>"))
        for (value in listOf(
            "sip:iphone@sip.linphone.org <sip:evil@attacker.example>",
            "iphone@sip.linphone.org <sip:evil@attacker.example>",
            "<sip:evil@attacker.example>;x=<sip:iphone@sip.linphone.org>",
            "<sip:evil@attacker.example>, <sip:iphone@sip.linphone.org>",
            "<sip:iphone@sip.linphone.org> <sip:evil@attacker.example>",
            "\"unterminated <sip:iphone@sip.linphone.org>",
            "\"name\" sip:iphone@sip.linphone.org",
        )) assertNull(value, SipIdentity.fromHeader(value))
    }

    @Test fun similarAndMalformedUrisAreNotTheSameIdentity() {
        for (uri in listOf("sip:Iphone@sip.linphone.org", "sip:iphone1@sip.linphone.org",
            "sip:iphone;x@sip.linphone.org", "sip:iphone%40x@sip.linphone.org",
            "sip:iphone@sip.linphone.org.attacker.example", "sip:iphone@linphone.org", "sip:iphone@sip.linphone.org.")) {
            assertNotEquals(uri, iphone, SipIdentity.fromUri(uri))
        }
        for (uri in listOf("", "sip:", "sip:sip.linphone.org", "sip:@sip.linphone.org", "tel:+15551234",
            "http:iphone@sip.linphone.org", "iphone@sip.linphone.org", "sip:iphone:pw@sip.linphone.org",
            "sip:iphone@sip.linphone.org@attacker.example", "sip:a@b@sip.linphone.org", "sip:iphone@",
            "sip:iphone@sip.linphone.org:x", "sip:iphone@sip linphone.org", "sip:iph\u03bfne@sip.linphone.org")) {
            assertNull(uri, SipIdentity.fromUri(uri))
        }
    }
}
