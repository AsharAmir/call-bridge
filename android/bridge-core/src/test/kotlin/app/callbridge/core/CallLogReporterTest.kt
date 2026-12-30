package app.callbridge.core

import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class CallLogReporterTest {
    @get:Rule val folder = TemporaryFolder()
    private val db by lazy { JdbcDb(folder.root.resolve("bridge.db")) }
    private val store by lazy { SqlBridgeStore(db) }
    private val log = mutableListOf<CallRecord>()
    private var readable = true
    private val source = object : CallSource {
        override fun newestRow() = if (readable) log.maxOfOrNull { it.row } ?: 0 else null
        override fun rowsAfter(row: Long) = log.filter { it.row > row }.sortedBy { it.row }
    }
    private val marker = object : CallMarker {
        override var row = -1L
    }

    private fun reporter(into: BridgeStore = store) =
        CallLogReporter(source, marker, into, { ByteArray(32) { 1 } }, { if (it == "+1555") "Ali" else null })

    @After fun close() = db.close()

    private fun call(row: Long, type: Int, number: String? = "+1555", duration: Long = 0) {
        log += CallRecord(row, type, number, 1000 * row, duration)
    }

    private fun queued() = store.pending(0, 100)

    @Test fun theFirstLookSendsNoHistory() {
        repeat(50) { call(it + 1L, CallLogReporter.MISSED) }
        reporter().report()
        assertTrue(queued().isEmpty())
        call(51, CallLogReporter.MISSED)
        reporter().report()
        assertEquals(1, queued().size)
    }

    @Test fun eachCallIsEitherMissedOrACallNeverBoth() {
        reporter().report()
        call(1, CallLogReporter.INCOMING, duration = 65)
        call(2, CallLogReporter.OUTGOING, number = "8558", duration = 0)
        call(3, CallLogReporter.OUTGOING, duration = 12)
        call(4, CallLogReporter.MISSED)
        call(5, CallLogReporter.REJECTED, number = null)
        call(6, 6) // blocked
        call(7, CallLogReporter.ANSWERED_EXTERNALLY, duration = 3)
        reporter().report()
        val payloads = queued().map { JSONObject(it.payload) }
        assertEquals(listOf("call", "call", "call", "missed", "missed", "call"), payloads.map { it.getString("type") })
        // Recents entries are silent; missed calls notify.
        assertEquals(listOf(false, false, false, true, true, false), queued().map { it.notify })

        val first = payloads[0]
        assertEquals(listOf("in", "+1555", "Ali", 1000L, 65L), listOf(first.getString("dir"), first.getString("number"),
            first.getString("name"), first.getLong("ts"), first.getLong("duration")))
        val unanswered = payloads[1]
        assertEquals("out" to 0L, unanswered.getString("dir") to unanswered.getLong("duration"))
        assertTrue(unanswered.isNull("name") && unanswered.has("name"))
        assertTrue(payloads[4].isNull("from") && payloads[4].has("from"))
    }

    @Test fun aRestartNeitherRepeatsNorLosesCalls() {
        reporter().report()
        call(1, CallLogReporter.INCOMING, duration = 5)
        reporter().report()
        reporter().report()
        assertEquals(1, queued().size)
        // The process dies after queueing but before the marker is saved: the row is read again.
        marker.row = 0
        reporter().report()
        assertEquals(1, queued().size)
        // A call that ends while the app is not running is picked up later.
        call(2, CallLogReporter.OUTGOING, duration = 9)
        reporter().report()
        assertEquals(2, queued().size)
    }

    @Test fun aFailedWriteLeavesTheCallToBeReadAgain() {
        reporter().report()
        call(1, CallLogReporter.MISSED)
        val broken = object : BridgeStore by store {
            override fun enqueue(draft: OutboxDraft) = throw java.io.IOException("disk full")
        }
        runCatching { reporter(broken).report() }
        assertEquals(0L, marker.row)
        reporter().report()
        assertEquals(1, queued().size)
    }

    @Test fun anUnreadableOrClearedLogDoesNotFlood() {
        readable = false
        reporter().report()
        assertEquals(-1L, marker.row)
        readable = true
        call(90, CallLogReporter.MISSED)
        reporter().report()
        log.clear()
        call(1, CallLogReporter.MISSED)
        reporter().report()
        assertTrue(queued().isEmpty())
        call(2, CallLogReporter.MISSED)
        reporter().report()
        assertEquals(1, queued().size)
    }
}
