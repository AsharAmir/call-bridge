package app.callbridge.core

import app.callbridge.core.CommandState.DELIVERED
import app.callbridge.core.CommandState.FAILED
import app.callbridge.core.CommandState.QUEUED
import app.callbridge.core.CommandState.SENDING
import app.callbridge.core.CommandState.SENT
import app.callbridge.core.CommandState.UNKNOWN
import java.io.IOException
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class SendEngineTest {
    @get:Rule val folder = TemporaryFolder()
    private val opened = mutableListOf<JdbcDb>()
    private var now = 1_000_000_000_000L
    private val store: SqlBridgeStore by lazy { open() }
    private val sms = FakeSms { store }
    private val engine by lazy { engine(store) }

    private fun open() = SqlBridgeStore(JdbcDb(folder.root.resolve("bridge.db")).also(opened::add))

    private fun engine(store: BridgeStore, gateway: SmsGateway = sms) = SendEngine(store, gateway, { now })

    @After fun close() = opened.forEach { it.close() }

    private fun send(to: String = "+923001234567", body: String = "hello", ts: Long = now, sim: Int? = null) =
        Payloads.Send(to, body, sim, ts)

    /** (state, error) of each queued status, in order. */
    private fun statuses(s: BridgeStore = store) = s.pending(0, 100).map { JSONObject(it.payload) }
        .map { it.getString("state") + if (it.isNull("error")) "" else ":${it.getString("error")}" }

    private fun run(id: String = ID, command: Payloads.Send = send()) {
        engine.accept(id, command, now)
        engine.processQueued()
    }

    @Test fun recordsSendingBeforeCallingTheSmsApi() {
        run()
        assertEquals(listOf(ID), sms.sent)
        assertEquals(SENDING, sms.stateAtSend)
        assertEquals(listOf("sending"), statuses())
    }

    @Test fun aRepeatedIdIsNeverSentAgain() {
        engine.accept(ID, send(), now)
        engine.accept(ID, send(), now)
        engine.processQueued()
        engine.processQueued()
        engine.accept(ID, send(body = "changed"), now)
        engine.processQueued()
        engine.onSent(ID, 0, true, null)
        engine.accept(ID, send(), now)
        engine.processQueued()
        assertEquals(listOf(ID), sms.sent)
        // The repeats were answered with where it stood.
        assertEquals(listOf("sending", "sending", "sent", "sent"), statuses())
    }

    @Test fun aRestartWithAnUnresolvedSendReportsUnknownAndNeverResends() {
        run()
        // The process dies here: a new store and engine on the same file.
        val reopened = open()
        val again = FakeSms { reopened }
        val restarted = engine(reopened, again)
        restarted.recover()
        restarted.processQueued()
        restarted.accept(ID, send(), now)
        restarted.processQueued()
        assertTrue(again.sent.isEmpty())
        assertEquals(UNKNOWN, reopened.command(ID)!!.state)
        assertEquals(listOf("sending", "unknown:interrupted", "unknown:interrupted"), statuses(reopened))
        // Late evidence from the radio may still settle it.
        restarted.onSent(ID, 0, true, null)
        assertEquals(SENT, reopened.command(ID)!!.state)
    }

    @Test fun aCommandStoredButNotStartedIsSentAfterARestart() {
        engine.accept(ID, send(), now)
        val reopened = open()
        val again = FakeSms { reopened }
        engine(reopened, again).apply { recover(); processQueued() }
        assertEquals(listOf(ID), again.sent)
    }

    @Test fun aCrashInsideTheSmsApiLeavesUnknown() {
        sms.failure = IllegalStateException("binder died")
        run()
        engine.processQueued()
        assertEquals(1, sms.sent.size)
        assertEquals(UNKNOWN, store.command(ID)!!.state)
        assertEquals(listOf("sending", "unknown:send_error"), statuses())
    }

    @Test fun aCertainNonSendIsFailed() {
        sms.failure = SmsGateway.NotSent("no_permission")
        run()
        assertEquals(listOf("sending", "failed:no_permission"), statuses())
    }

    @Test fun nothingIsSentWhenTheRecordCannotBeWritten() {
        engine.accept(ID, send(), now)
        val broken = object : BridgeStore by store {
            override fun transition(id: String, from: Set<CommandState>, to: CommandState, error: String?,
                parts: Int?, now: Long, status: OutboxDraft): Boolean = throw IOException("disk full")
        }
        runCatching { engine(broken).processQueued() }
        assertTrue(sms.sent.isEmpty())
        assertEquals(QUEUED, store.command(ID)!!.state)
    }

    @Test fun staleCommandsExpire() {
        run(command = send(ts = now - SendEngine.EXPIRY_MS - 1))
        assertTrue(sms.sent.isEmpty())
        assertEquals(listOf("failed:expired"), statuses())
        assertEquals("", store.command(ID)!!.body)
        // The relay's receipt time counts when the iPhone's clock runs ahead.
        engine.accept(ID2, send(ts = now), now - SendEngine.EXPIRY_MS - 1)
        engine.processQueued()
        assertTrue(sms.sent.isEmpty())
    }

    @Test fun refusesBadDestinationsBodiesAndEmergencyNumbers() {
        sms.emergency = setOf("15000")
        val cases = listOf(
            send(to = "JAZZ") to "invalid_number", send(to = "*21*123#") to "invalid_number",
            send(to = "112") to "emergency_number", send(to = "9 1 1") to "emergency_number",
            send(to = "15000") to "emergency_number", send(body = "  ") to "empty_body",
            send(body = "x".repeat(Destination.MAX_BODY_CHARS + 1)) to "too_long",
        )
        cases.forEachIndexed { i, (command, error) ->
            run("id$i", command)
            assertEquals(error, store.command("id$i")!!.error)
        }
        sms.refusal = "no_sim_in_slot"
        run("last")
        assertEquals("no_sim_in_slot", store.command("last")!!.error)
        assertTrue(sms.sent.isEmpty())
    }

    @Test fun recipientAndBodyAreErasedOnceHandedOver() {
        run()
        val c = store.command(ID)!!
        assertEquals("" to "", c.to to c.body)
    }

    @Test fun sentAndDeliveredNeedEveryPart() {
        sms.parts = 3
        run()
        engine.onSent(ID, 0, true, null)
        engine.onSent(ID, 0, true, null)
        engine.onSent(ID, 2, true, null)
        assertEquals(SENDING, store.command(ID)!!.state)
        engine.onSent(ID, 1, true, null)
        assertEquals(SENT, store.command(ID)!!.state)
        engine.onDelivery(ID, 0, true)
        engine.onDelivery(ID, 1, true)
        assertEquals(SENT, store.command(ID)!!.state)
        engine.onDelivery(ID, 2, true)
        assertEquals(DELIVERED, store.command(ID)!!.state)
        assertEquals(listOf("sending", "sent", "delivered"), statuses())
    }

    @Test fun partResultsSurviveARestart() {
        sms.parts = 2
        run()
        engine.onSent(ID, 0, true, null)
        val reopened = open()
        engine(reopened).apply { recover(); onSent(ID, 1, true, null) }
        assertEquals(SENT, reopened.command(ID)!!.state)
    }

    @Test fun failuresOfSomeOrAllParts() {
        sms.parts = 2
        run()
        engine.onSent(ID, 0, false, "radio_1")
        engine.onSent(ID, 1, false, "radio_1")
        assertEquals(FAILED to "radio_1", store.command(ID)!!.let { it.state to it.error })
        run(ID2)
        engine.onSent(ID2, 0, true, null)
        engine.onSent(ID2, 1, false, "radio_1")
        assertEquals(UNKNOWN to "partially_sent", store.command(ID2)!!.let { it.state to it.error })
    }

    @Test fun aFailedDeliveryReportAndStrayResults() {
        run()
        engine.onSent(ID, 0, true, null)
        engine.onSent(ID, 7, true, null)
        engine.onDelivery(ID, 7, false)
        engine.onSent("nobody", 0, true, null)
        engine.onDelivery(ID, 0, false)
        assertEquals(FAILED to "not_delivered", store.command(ID)!!.let { it.state to it.error })
        // A final state does not move back.
        engine.onSent(ID, 0, true, null)
        assertEquals(FAILED, store.command(ID)!!.state)
    }

    @Test fun aResultThatNeverComesBecomesUnknown() {
        run()
        engine.expireStuck()
        assertEquals(SENDING, store.command(ID)!!.state)
        now += 11 * 60 * 1000
        engine.expireStuck()
        assertEquals(listOf("sending", "unknown:no_result"), statuses())
    }

    @Test fun unpairingEmptiesTheStore() {
        run()
        store.clear()
        assertNull(store.command(ID))
        assertEquals(0, store.pendingCount())
    }

    private companion object {
        const val ID = "33333333-3333-4333-8333-333333333333"
        const val ID2 = "55555555-5555-4555-8555-555555555555"
    }
}
