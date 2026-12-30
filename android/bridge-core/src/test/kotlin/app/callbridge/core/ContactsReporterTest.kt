package app.callbridge.core

import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class ContactsReporterTest {
    @get:Rule val folder = TemporaryFolder()
    private val db by lazy { JdbcDb(folder.root.resolve("bridge.db")) }
    private val store by lazy { SqlBridgeStore(db) }
    private var contacts: List<ContactEntry>? = emptyList()
    private var clock = 1000L
    private val marker = object : ContactsMarker {
        override var sent = ""
    }
    private val reporter by lazy { ContactsReporter({ contacts }, marker, store, { ByteArray(32) { 1 } }, { clock++ }) }

    @After fun close() = db.close()

    private fun contact(name: String, vararg numbers: String) = ContactEntry(name, numbers.map { ContactPhone("mobile", it) })
    private fun queued() = store.pending(0, 100).map { JSONObject(it.payload) }
    private fun names() = queued().flatMap { m -> m.getJSONArray("list").let { l -> (0 until l.length()).map { l.getJSONObject(it).getString("n") } } }

    @Test fun anUnchangedListIsSentOnce() {
        contacts = listOf(contact("Ali", "0300 1234567"))
        repeat(3) { reporter.report() }
        val only = queued().single()
        assertEquals("contacts", only.getString("type"))
        val ali = only.getJSONArray("list").getJSONObject(0)
        assertEquals("Ali", ali.getString("n"))
        assertEquals("""[["mobile","0300 1234567"]]""", ali.getJSONArray("p").toString())
        assertFalse(store.pending(0, 1).single().notify)
    }

    @Test fun aChangeSendsTheWholeListAgainWithANewerTime() {
        contacts = List(1500) { contact("Ali $it", "$it") }
        store.enqueue(OutboxDraft("text", Payloads.sms("+1", null, "hi", 1, null), notify = true))
        reporter.report()
        val first = queued()[1]
        assertTrue(queued().size > 2)
        contacts = listOf(contact("Ali", "1"), contact("Sana", "2"))
        reporter.report()
        // What had not gone out yet of the old list is dropped; the text is not.
        val (text, second) = queued().also { assertEquals(2, it.size) }
        assertEquals("sms", text.getString("type"))
        assertEquals(2, second.getJSONArray("list").length())
        assertTrue(second.getLong("ts") > first.getLong("ts"))
    }

    @Test fun aLongListIsSplitToFitTheRelayWithoutLosingAnyone() {
        contacts = List(1500) { contact("نام \"quoted\" $it", "+92300%07d".format(it)) }
        reporter.report()
        val parts = queued()
        assertTrue(parts.size > 1)
        assertEquals(parts.indices.toList(), parts.map { it.getInt("part") })
        assertTrue(parts.all { it.getInt("parts") == parts.size && it.getLong("ts") == parts[0].getLong("ts") })
        assertTrue(store.pending(0, 100).all { it.payload.toByteArray().size <= Payloads.MAX_PLAINTEXT_BYTES })
        assertEquals(contacts!!.map { it.name }, names())
    }

    @Test fun theLargestMessageFitsTheRelaysLimit() {
        val crypto = BridgeCrypto(ByteArray(32), "room")
        val limit = 15_000 // relay/src/room.ts
        assertTrue(crypto.seal(Direction.A2P, "id", "x".repeat(Payloads.MAX_PLAINTEXT_BYTES)).ct.length <= limit)
        assertTrue(crypto.seal(Direction.A2P, "id", "x".repeat(Payloads.MAX_PLAINTEXT_BYTES + 1)).ct.length > limit)
    }

    @Test fun duplicatesAndUnusableEntriesAreLeftOut() {
        contacts = listOf(contact("Ali", "0300 1234567", "+923001234567", "042111"), contact(" ", "1"), contact("Nobody"),
            contact("Too long", "1".repeat(41)))
        reporter.report()
        assertEquals(listOf("Ali"), names())
        assertEquals(2, queued().single().getJSONArray("list").getJSONObject(0).getJSONArray("p").length())
    }

    @Test fun losingAccessSendsNothingButAnEmptyListIsSent() {
        contacts = null
        reporter.report()
        assertTrue(queued().isEmpty())
        contacts = emptyList()
        reporter.report()
        assertEquals(0, queued().single().getJSONArray("list").length())
    }
}
