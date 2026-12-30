package app.callbridge.core

import com.sun.net.httpserver.HttpExchange
import com.sun.net.httpserver.HttpServer
import java.io.IOException
import java.net.InetSocketAddress
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class RelaySyncTest {
    @get:Rule val folder = TemporaryFolder()

    private class Request(val method: String, val path: String, val auth: String?, val setup: String?, val body: String)

    private val requests = mutableListOf<Request>()
    private var reply: (Request) -> Pair<Int, String> = { 204 to "" }
    private val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0).apply {
        createContext("/") { exchange: HttpExchange ->
            val request = Request(exchange.requestMethod, exchange.requestURI.toString(),
                exchange.requestHeaders.getFirst("Authorization"), exchange.requestHeaders.getFirst("X-Setup-Code"),
                exchange.requestBody.readBytes().decodeToString())
            synchronized(requests) { requests += request }
            val (code, body) = reply(request)
            val bytes = body.toByteArray()
            if (code in 300..399) exchange.responseHeaders.add("Location", "/elsewhere")
            exchange.sendResponseHeaders(code, if (bytes.isEmpty()) -1 else bytes.size.toLong())
            if (bytes.isNotEmpty()) exchange.responseBody.write(bytes)
            exchange.close()
        }
        start()
    }
    private val pairing = Pairing.create("http://127.0.0.1:${server.address.port}", "gw@sip.linphone.org")
    private val client = RelayClient(pairing)
    private val db by lazy { JdbcDb(folder.root.resolve("bridge.db")) }
    private val store by lazy { SqlBridgeStore(db) }
    private val sms = FakeSms { store }
    private val engine by lazy { SendEngine(store, sms) }
    private val sync by lazy { RelaySync(pairing, client, store, engine) }

    @After fun stop() {
        server.stop(0)
        db.close()
    }

    private val room get() = "/v1/rooms/${pairing.room}"

    private fun p2a(seq: Int, id: String, plaintext: String): JSONObject {
        val sealed = pairing.crypto().seal(Direction.P2A, id, plaintext)
        return JSONObject().put("seq", seq).put("id", id).put("n", sealed.n).put("ct", sealed.ct)
            .put("at", System.currentTimeMillis())
    }

    private fun page(more: Boolean, vararg messages: JSONObject) =
        200 to JSONObject().put("messages", JSONArray(messages.toList())).put("more", more).toString()

    private val send get() = JSONObject().put("type", "send").put("to", "+923001234567").put("body", "hi")
        .put("sim", JSONObject.NULL).put("ts", System.currentTimeMillis()).toString()

    @Test fun createsAndDeletesTheRoom() {
        reply = { if (it.method == "POST") 201 to "" else 204 to "" }
        client.createRoom("setup-123")
        client.deleteRoom()
        val (create, delete) = requests
        assertEquals("/v1/rooms" to "setup-123", create.path to create.setup)
        assertEquals(null, create.auth)
        val body = JSONObject(create.body)
        assertEquals(pairing.room, body.getString("room"))
        assertEquals(Encoding.sha256Hex(pairing.androidToken), body.getString("androidTokenHash"))
        assertEquals(Encoding.sha256Hex(pairing.phoneToken), body.getString("phoneTokenHash"))
        assertTrue(!create.body.contains(pairing.key) && !create.body.contains(pairing.androidToken))
        assertEquals("DELETE" to room, delete.method to delete.path)
        assertEquals("Bearer ${pairing.androidToken}", delete.auth)
    }

    @Test fun reportsErrorsAndDoesNotFollowRedirects() {
        reply = { 403 to """{"error":"bad_setup_code"}""" }
        val refused = assertThrows(RelayError::class.java) { client.createRoom("x") }
        assertEquals(403 to "bad_setup_code", refused.code to refused.error)
        requests.clear()
        reply = { 307 to "" }
        assertThrows(RelayError::class.java) { client.createRoom("x") }
        assertEquals(1, requests.size)
        reply = { 404 to "" }
        client.deleteRoom()
    }

    @Test fun acknowledgesOnlyAfterStoringAndDropsWhatItCannotRead() {
        val id = "33333333-3333-4333-8333-333333333333"
        var storedAtAck = false
        reply = {
            if (it.method == "POST") {
                storedAtAck = store.command(id) != null
                204 to ""
            } else page(false, p2a(1, id, send),
                p2a(2, "44444444-4444-4444-8444-444444444444", """{"type":"future"}"""),
                JSONObject().put("seq", 3).put("id", "junk").put("n", "x").put("ct", "y"))
        }
        sync.pull()
        assertTrue(storedAtAck)
        assertEquals("$room/messages?after=0", requests[0].path)
        assertEquals(3L, JSONObject(requests[1].body).getLong("seq"))
        assertTrue(sms.sent.isEmpty())
        engine.processQueued()
        assertEquals(listOf(id), sms.sent)
    }

    @Test fun doesNotAcknowledgeWhatItCouldNotStore() {
        reply = { page(false, p2a(1, "33333333-3333-4333-8333-333333333333", send)) }
        val broken = object : BridgeStore by store {
            override fun insertCommand(command: SendCommand): Boolean = throw IOException("disk full")
        }
        val failing = RelaySync(pairing, client, broken, SendEngine(broken, sms))
        assertThrows(IOException::class.java) { failing.pull() }
        assertEquals(listOf("GET"), requests.map { it.method })
    }

    @Test fun followsPages() {
        val first = p2a(5, "33333333-3333-4333-8333-333333333333", send)
        val second = p2a(6, "55555555-5555-4555-8555-555555555555", send)
        reply = {
            when {
                it.method == "POST" -> 204 to ""
                it.path.endsWith("after=0") -> page(true, first)
                else -> page(false, second)
            }
        }
        sync.pull()
        engine.processQueued()
        assertEquals(2, sms.sent.size)
        assertTrue(requests.any { it.path.endsWith("after=5") })
    }

    @Test fun theOutboxKeepsEverythingUntilTheRelayHasItAndRetriesTheSameId() {
        store.enqueue(OutboxDraft("11111111-1111-4111-8111-111111111111", "first", true))
        store.enqueue(OutboxDraft("22222222-2222-4222-8222-222222222222", "second", false))
        for (failure in listOf(507 to """{"error":"queue_full"}""", 500 to "", 401 to "")) {
            reply = { failure }
            assertThrows(RelayError::class.java) { sync.flush() }
            assertEquals(2, store.pendingCount())
        }
        requests.clear()
        reply = { 200 to """{"seq":1,"duplicate":false}""" }
        sync.flush()
        assertEquals(0, store.pendingCount())
        val bodies = requests.map { JSONObject(it.body) }
        assertEquals(listOf("first", "second"), bodies.map {
            pairing.crypto().open(Direction.A2P, it.getString("id"), it.getString("n"), it.getString("ct"))
        })
        assertEquals(listOf(true, false), bodies.map { it.getBoolean("notify") })
    }

    @Test fun aMessageTheRelayRefusesDoesNotBlockTheOthers() {
        store.enqueue(OutboxDraft("11111111-1111-4111-8111-111111111111", "bad", true))
        store.enqueue(OutboxDraft("22222222-2222-4222-8222-222222222222", "good", true))
        reply = { if ("11111111-" in it.body) 413 to "" else 200 to "{}" }
        assertThrows(RelayError::class.java) { sync.flush() }
        assertEquals(listOf("bad"), store.pending(0, 10).map { it.payload })
    }

    @Test fun anUnreachableRelayKeepsTheOutbox() {
        store.enqueue(OutboxDraft("11111111-1111-4111-8111-111111111111", "kept", true))
        server.stop(0)
        assertThrows(IOException::class.java) { sync.flush() }
        assertEquals(1, store.pendingCount())
    }

    @Test fun heartbeatBody() {
        client.heartbeat("off", 140, true)
        val body = JSONObject(requests.single().body)
        assertEquals(listOf("off", 100, true), listOf(body.getString("calls"), body.getInt("battery"), body.getBoolean("charging")))
    }
}
