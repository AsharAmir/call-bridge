package io.github.sparkcyf.voicesipagent.app

import io.github.sparkcyf.voicesipagent.voice.EndpointStatus
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SmsBridgePolicyTest {
    @Test fun aPairedSmsBridgeKeepsTheServiceUpWithTakeoverOff() {
        val off = HealthState(takeover = false)
        assertFalse(off.needsForegroundService)
        assertTrue(off.copy(smsBridge = true).needsForegroundService)
        assertEquals("Call takeover off · Texts on", GatewayService.summary(off.copy(smsBridge = true)))
    }

    @Test fun heartbeatReportsWhetherCallsCanBeBridged() {
        val ready = HealthState(takeover = true, cellularReady = true, sip = EndpointStatus(true, "registered"))
        assertEquals("ok", callsState(ready))
        assertEquals("off", callsState(ready.copy(takeover = false)))
        assertEquals("down", callsState(ready.copy(cellularReady = false)))
        assertEquals("down", callsState(ready.copy(sip = EndpointStatus(false, "x"))))
        assertEquals("down", callsState(ready.copy(loopbackTest = true)))
    }

    @Test fun freshInstallUsesTheLinphoneSettings() {
        val s = GatewaySettings()
        assertEquals(listOf("sip.linphone.org", "sip.linphone.org", "tls", "mandatory"),
            listOf(s.server, s.domain, s.sipTransport, s.srtp))
        assertEquals(5061, s.port)
        assertTrue(s.tlsVerify)
    }

    @Test fun nobodyMayDialOutUntilAnIphoneAccountIsSet() {
        assertTrue(GatewaySettings().effectiveAllowedCallers.identities.isEmpty())
        assertEquals("iphone@sip.linphone.org", GatewaySettings(inboundTarget = "iphone").effectiveAllowedCallers.toString())
        assertEquals("me@pbx.example",
            GatewaySettings(domain = "", server = "pbx.example", allowedCallers = "me").effectiveAllowedCallers.toString())
    }
}
