package app.callbridge.core

import java.io.File
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ProtocolTest {
    private val vectors = JSONObject(File(System.getProperty("callbridge.vectors")!!).readText())
    private val room = vectors.getString("room")
    private val crypto = BridgeCrypto(Encoding.unbase64(vectors.getString("key")), room)

    private fun messages() = vectors.getJSONArray("messages").let { a -> (0 until a.length()).map(a::getJSONObject) }

    private fun direction(m: JSONObject) = Direction.entries.single { it.id == m.getString("dir") }

    @Test fun reproducesEveryMessageVector() {
        assertTrue(messages().size >= 3)
        for (m in messages()) {
            val direction = direction(m)
            val id = m.getString("id")
            assertEquals(m.getString("directionKey"), Encoding.base64(crypto.directionKey(direction)))
            assertEquals(m.getString("aad"), crypto.aad(direction, id))
            val sealed = crypto.seal(direction, id, m.getString("plaintext"), Encoding.unbase64(m.getString("n")))
            assertEquals(Sealed(m.getString("n"), m.getString("ct")), sealed)
            assertEquals(m.getString("plaintext"), crypto.open(direction, id, sealed.n, sealed.ct))
        }
    }

    @Test fun rejectsTamperingAndMisdirection() {
        val m = messages().first()
        val d = direction(m)
        val other = Direction.entries.single { it != d }
        val id = m.getString("id")
        val n = m.getString("n")
        val ct = m.getString("ct")
        assertNull(crypto.open(other, id, n, ct))
        assertNull(crypto.open(d, "44444444-4444-4444-8444-444444444444", n, ct))
        assertNull(crypto.open(d, id, n, (if (ct[0] == 'A') "B" else "A") + ct.drop(1)))
        assertNull(crypto.open(d, id, "!!!", ct))
        assertNull(crypto.open(d, id, n, ""))
        assertNull(BridgeCrypto(Encoding.unbase64(vectors.getString("key")), "other").open(d, id, n, ct))
    }

    @Test fun noncesAreFresh() {
        val id = "11111111-1111-4111-8111-111111111111"
        assertNotEquals(crypto.seal(Direction.A2P, id, "x").n, crypto.seal(Direction.A2P, id, "x").n)
    }

    @Test fun tokenHashAndPairingCodeMatch() {
        assertEquals(vectors.getString("phoneTokenHash"), Encoding.sha256Hex(vectors.getString("phoneToken")))
        val p = vectors.getJSONObject("pairing")
        val pairing = Pairing(p.getString("u"), p.getString("r"), "android-token", p.getString("t"),
            p.getString("k"), p.getString("g"))
        assertEquals(vectors.getString("pairingCode"), pairing.code())
        assertEquals("${p.getString("u")}/#pair=${vectors.getString("pairingCode")}", pairing.qrContent())
    }

    @Test fun newPairingsHaveTheProtocolsSizesAndDiffer() {
        val a = Pairing.create("https://relay.example", "")
        val b = Pairing.create("https://relay.example", "")
        assertEquals(16, Encoding.unbase64(a.room).size)
        listOf(a.androidToken, a.phoneToken, a.key).forEach { assertEquals(32, Encoding.unbase64(it).size) }
        assertNotEquals(a.room, b.room)
        assertNotEquals(a.androidToken, a.phoneToken)
        assertEquals("Pairing(origin=https://relay.example)", a.toString())
    }

    @Test fun relayOriginsAreHttpsOnly() {
        fun parse(s: String, debug: Boolean = false) = RelayOrigin.parse(s, debug)
        assertEquals("https://bridge.example.dev", parse(" https://Bridge.Example.dev/ "))
        assertEquals("https://bridge.example.dev", parse("bridge.example.dev"))
        assertEquals("https://bridge.example.dev:8443", parse("https://bridge.example.dev:8443"))
        assertEquals("https://bridge.example.dev", parse("https://bridge.example.dev:443"))
        for (bad in listOf("", "http://bridge.example.dev", "ws://bridge.example.dev", "https://u:p@bridge.example.dev",
            "https://bridge.example.dev/path", "https://bridge.example.dev?x=1", "https://bridge.example.dev/#f",
            "https://", "not a url")) {
            assertNull(bad, parse(bad, debug = true))
        }
        for (local in listOf("http://localhost:8787", "http://127.0.0.1:8787", "http://10.0.2.2:8787")) {
            assertNull(parse(local))
            assertEquals(local, parse(local, debug = true))
        }
        assertNull(parse("http://localhost.example.com", debug = true))
        assertNull(parse("http://192.168.1.5", debug = true))
    }

    @Test fun parsesTheSendVectorAndRejectsOtherPayloads() {
        val send = messages().single { it.getString("dir") == "p2a" }
        assertNotNull(Payloads.parseSend(send.getString("plaintext")))
        val good = """{"type":"send","to":"+1","body":"b","sim":null,"ts":5}"""
        assertEquals(Payloads.Send("+1", "b", null, 5), Payloads.parseSend(good))
        assertEquals(1, Payloads.parseSend(good.replace("null", "1"))!!.sim)
        for (bad in listOf("", "[]", "{", """{"type":"sms"}""", """{"type":"later","to":"1","body":"b","ts":1}""",
            good.replace("null", "\"1\""), good.replace("null", "-1"), good.replace("\"ts\":5", "\"ts\":\"x\""),
            good.replace("\"+1\"", "1"))) {
            assertNull(bad, Payloads.parseSend(bad))
        }
    }

    @Test fun payloadsCarryNullsAndFitTheRelayLimit() {
        val sms = JSONObject(Payloads.sms("JAZZ", null, "hi", 7, null))
        assertEquals("sms", sms.getString("type"))
        assertTrue(sms.isNull("name") && sms.has("name") && sms.isNull("sim") && sms.has("sim"))
        val long = Payloads.sms("+1", "A", "🙂".repeat(20_000), 7, 1)
        assertTrue(long.toByteArray().size <= Payloads.MAX_PLAINTEXT_BYTES)
        assertTrue(JSONObject(long).getString("body").endsWith("[truncated]"))
        val missed = JSONObject(Payloads.missed(null, null, 9))
        assertTrue(missed.isNull("from") && missed.has("from"))
        val status = JSONObject(Payloads.status("r", CommandState.UNKNOWN, null, 1))
        assertEquals("unknown", status.getString("state"))
        assertTrue(status.isNull("error") && status.has("error"))
    }

    @Test fun destinationsAreValidated() {
        assertEquals("+923001234567", Destination.normalize("+92 (300) 123-4567"))
        assertEquals("8558", Destination.normalize("8558"))
        for (bad in listOf("", "12", "JAZZ", "*123#", "12345;1", "+", "1".repeat(21), "92+300", "sip:1@a")) {
            assertNull(bad, Destination.normalize(bad))
        }
        for (n in listOf("112", "911", "+911", "1122")) assertTrue(n, Destination.isEmergency(n))
    }

    @Test fun derivedIdsAreStableUuidsThatDependOnTheSalt() {
        val a = Encoding.derivedId(ByteArray(32) { 1 }, "x")
        assertTrue(a.matches(Regex("[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")))
        assertEquals(a, Encoding.derivedId(ByteArray(32) { 1 }, "x"))
        assertNotEquals(a, Encoding.derivedId(ByteArray(32) { 2 }, "x"))
    }

    @Test fun backoffDoublesUpToTheCapAndResets() {
        val b = Backoff(1000, 5000)
        assertEquals(listOf(1000L, 2000L, 4000L, 5000L, 5000L), List(5) { b.next() })
        b.reset()
        assertEquals(1000L, b.next())
    }
}
