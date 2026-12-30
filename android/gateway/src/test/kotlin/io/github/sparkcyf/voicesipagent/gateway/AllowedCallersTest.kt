package io.github.sparkcyf.voicesipagent.gateway

import io.github.sparkcyf.voicesipagent.voice.SipIdentity
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class AllowedCallersTest {
    private fun ids(setting: String, target: String = "iphone", domain: String = "sip.linphone.org") =
        AllowedCallers.of(setting, target, domain).identities.map { it.toString() }

    @Test fun blankMeansTheIphoneAccount() {
        assertEquals(listOf("iphone@sip.linphone.org"), ids(""))
        assertEquals(listOf("iphone@sip.linphone.org"), ids("   "))
        assertEquals(listOf("a@other.example"), ids("", target = "a@Other.Example"))
    }

    @Test fun blankEverythingRefusesEveryone() {
        assertTrue(ids("", target = "").isEmpty())
        assertTrue(ids("", domain = "").isEmpty())
    }

    @Test fun listsReplaceTheDefaultAndBareUsersTakeTheDomain() {
        assertEquals(listOf("bob@sip.linphone.org", "Eve@x.example", "c@d.example"),
            ids(" bob , sip:Eve@X.Example:5061;transport=tls, sips:c@d.example,"))
    }

    @Test fun anUnusableSettingNeverFallsBackToTheDefault() {
        for (bad in listOf(",", "@sip.linphone.org", "a b@c", "a@b@c", "<sip:a@b>")) {
            assertTrue(bad, ids(bad).isEmpty())
        }
        // "*" is an ordinary (if odd) user name, not a wildcard.
        assertEquals(setOf(SipIdentity("*", "sip.linphone.org")),
            AllowedCallers.of("*", "iphone", "sip.linphone.org").identities)
    }
}
