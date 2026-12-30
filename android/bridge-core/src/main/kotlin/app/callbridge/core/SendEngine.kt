package app.callbridge.core

import app.callbridge.core.CommandState.DELIVERED
import app.callbridge.core.CommandState.FAILED
import app.callbridge.core.CommandState.QUEUED
import app.callbridge.core.CommandState.SENDING
import app.callbridge.core.CommandState.SENT
import app.callbridge.core.CommandState.UNKNOWN
import java.util.UUID

/** The phone's SMS API. */
interface SmsGateway {
    fun isEmergency(number: String): Boolean

    /** Chooses the SIM and splits the text, without sending anything. */
    fun prepare(to: String, body: String, sim: Int?): Prepared

    sealed interface Prepared {
        data class Refused(val error: String) : Prepared

        /**
         * [send] hands the message to the radio, at most once. It throws [NotSent] only when certain
         * that nothing left; any other failure counts as unknown.
         */
        class Ready(val parts: Int, val send: (commandId: String) -> Unit) : Prepared
    }

    class NotSent(val error: String) : Exception(error)
}

/**
 * The send-once state machine: QUEUED -> SENDING (on disk before the SMS API is called) -> a result.
 * Nothing ever returns to QUEUED, so no restart, retry or repeated id can send a message twice.
 */
class SendEngine(
    private val store: BridgeStore,
    private val gateway: SmsGateway,
    private val clock: () -> Long = System::currentTimeMillis,
    private val newId: () -> String = { UUID.randomUUID().toString() },
    private val log: (String) -> Unit = {},
) {
    /** Call once per process, before anything else: a send interrupted by its death has an unknown outcome. */
    @Synchronized
    fun recover() {
        store.commands(SENDING).forEach { move(it.id, setOf(SENDING), UNKNOWN, "interrupted") }
        store.prune(clock() - RETAIN_MS)
    }

    /** Stores a command from the relay. Returns once it is safe to acknowledge; throws otherwise. */
    @Synchronized
    fun accept(id: String, send: Payloads.Send, relayAt: Long?) {
        val ts = if (relayAt != null) minOf(send.ts, relayAt) else send.ts
        val command = SendCommand(id, send.to, send.body, send.sim, ts, updatedAt = clock())
        if (store.insertCommand(command)) return
        // A repeated id is never sent again; tell the iPhone where it stands.
        val known = store.command(id) ?: return
        if (known.state != QUEUED) store.enqueue(status(id, known.state, known.error))
    }

    /** Hands every queued command to the SMS API, once. */
    @Synchronized
    fun processQueued() {
        store.commands(QUEUED).forEach(::process)
    }

    private fun process(command: SendCommand) {
        fun refuse(error: String) {
            log("send ${command.id.take(8)} refused: $error")
            move(command.id, setOf(QUEUED), FAILED, error)
        }
        if (clock() - command.ts > EXPIRY_MS) return refuse("expired")
        val to = Destination.normalize(command.to) ?: return refuse("invalid_number")
        if (command.body.isBlank()) return refuse("empty_body")
        if (command.body.length > Destination.MAX_BODY_CHARS) return refuse("too_long")
        val ready = try {
            if (Destination.isEmergency(to) || gateway.isEmergency(to)) return refuse("emergency_number")
            when (val prepared = gateway.prepare(to, command.body, command.sim)) {
                is SmsGateway.Prepared.Refused -> return refuse(prepared.error)
                is SmsGateway.Prepared.Ready -> prepared
            }
        } catch (e: Exception) {
            return refuse("sms_unavailable")
        }
        if (ready.parts !in 1..MAX_PARTS) return refuse("too_long")
        // The record of the attempt is committed before the attempt.
        if (!move(command.id, setOf(QUEUED), SENDING, null, ready.parts)) return
        try {
            ready.send(command.id)
            log("send ${command.id.take(8)} handed to the radio in ${ready.parts} part(s)")
        } catch (e: SmsGateway.NotSent) {
            log("send ${command.id.take(8)} not sent: ${e.error}")
            move(command.id, setOf(SENDING), FAILED, e.error)
        } catch (e: Throwable) {
            log("send ${command.id.take(8)} outcome unknown: ${e.javaClass.simpleName}")
            move(command.id, setOf(SENDING), UNKNOWN, "send_error")
        }
    }

    /** The radio's verdict on one part. Real evidence may settle an UNKNOWN. */
    @Synchronized
    fun onSent(id: String, part: Int, ok: Boolean, error: String?) {
        val c = record(id, part, if (ok) PartResult.SENT_OK else PartResult.SENT_FAILED) ?: return
        val all = mask(c.parts)
        if ((c.sentOk or c.sentFailed) and all != all) return
        val from = setOf(SENDING, UNKNOWN)
        when {
            c.sentFailed and all == 0L -> move(id, from, SENT, null)
            c.sentOk and all == 0L -> move(id, from, FAILED, error ?: "send_failed")
            // Part of it went out: calling that failed would invite a second copy.
            else -> move(id, from, UNKNOWN, "partially_sent")
        }
    }

    /** A delivery report. [ok] false means the network gave up on that part. */
    @Synchronized
    fun onDelivery(id: String, part: Int, ok: Boolean) {
        if (!ok) {
            val c = store.command(id) ?: return
            if (part in 0 until c.parts) move(id, setOf(SENDING, SENT, UNKNOWN), FAILED, "not_delivered")
            return
        }
        val c = record(id, part, PartResult.DELIVERED) ?: return
        val all = mask(c.parts)
        if (c.delivered and all == all) move(id, setOf(SENDING, SENT, UNKNOWN), DELIVERED, null)
    }

    /** Results that never came. */
    @Synchronized
    fun expireStuck() {
        store.commands(SENDING).filter { clock() - it.updatedAt > STUCK_MS }
            .forEach { move(it.id, setOf(SENDING), UNKNOWN, "no_result") }
    }

    private fun record(id: String, part: Int, result: PartResult): SendCommand? {
        val parts = store.command(id)?.parts ?: return null
        return if (part in 0 until parts) store.recordPart(id, part, result) else null
    }

    private fun move(id: String, from: Set<CommandState>, to: CommandState, error: String?, parts: Int? = null): Boolean =
        store.transition(id, from, to, error, parts, clock(), status(id, to, error))

    private fun status(ref: String, state: CommandState, error: String?) = OutboxDraft(
        newId(), Payloads.status(ref, state, error, clock()),
        // Only bad news is worth a notification on the iPhone.
        notify = state == FAILED || state == UNKNOWN,
    )

    private fun mask(parts: Int) = (1L shl parts) - 1

    companion object {
        const val EXPIRY_MS = 24 * 60 * 60 * 1000L
        private const val STUCK_MS = 10 * 60 * 1000L
        /** Longer than the relay keeps anything, so a redelivered id is still recognised. */
        private const val RETAIN_MS = 90L * 24 * 60 * 60 * 1000
        private const val MAX_PARTS = 60
    }
}
