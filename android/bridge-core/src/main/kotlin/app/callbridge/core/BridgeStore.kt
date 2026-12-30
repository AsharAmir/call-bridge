package app.callbridge.core

/** A message waiting to be uploaded. [seq] is its local queue position. */
data class OutboxItem(val seq: Long, val id: String, val payload: String, val notify: Boolean)

/** A new [OutboxItem]. */
data class OutboxDraft(val id: String, val payload: String, val notify: Boolean)

/** A `send` from the iPhone. [to] and [body] are erased once it leaves [CommandState.QUEUED]. */
data class SendCommand(
    val id: String,
    val to: String,
    val body: String,
    val sim: Int?,
    /** When the iPhone composed it (the older of that and the relay's receipt). */
    val ts: Long,
    val state: CommandState = CommandState.QUEUED,
    val error: String? = null,
    val parts: Int = 0,
    /** Bit n is set when part n was reported. */
    val sentOk: Long = 0,
    val sentFailed: Long = 0,
    val delivered: Long = 0,
    val updatedAt: Long = 0,
) {
    override fun toString() = "SendCommand($id $state error=$error)"
}

enum class PartResult { SENT_OK, SENT_FAILED, DELIVERED }

/**
 * Durable state. Every method must be atomic and on disk when it returns, and must throw rather than
 * pretend: acknowledging the relay and calling the SMS API both depend on that.
 */
interface BridgeStore {
    /** Adds to the outbox; an id already waiting is left as it is. */
    fun enqueue(draft: OutboxDraft)

    /** Oldest first, after queue position [afterSeq]. */
    fun pending(afterSeq: Long, limit: Int): List<OutboxItem>
    fun remove(seq: Long)
    fun pendingCount(): Int

    /** False if the id is already known, in which case nothing changes. */
    fun insertCommand(command: SendCommand): Boolean
    fun command(id: String): SendCommand?
    fun commands(state: CommandState): List<SendCommand>

    /**
     * Moves the command to [to], records [error] and [parts] and queues [status], all in one transaction,
     * only if it is currently in one of [from]. Recipient and body are erased when leaving QUEUED.
     */
    fun transition(id: String, from: Set<CommandState>, to: CommandState, error: String?, parts: Int?,
        now: Long, status: OutboxDraft): Boolean

    /** Records one part's result and returns the updated command; null for an unknown id. */
    fun recordPart(id: String, part: Int, result: PartResult): SendCommand?

    /** Forgets commands that reached a final state before [before]. */
    fun prune(before: Long)

    /** Forgets the commands but keeps the outbox, when a new pairing replaces the old. */
    fun clearCommands()

    /** Empties everything, on unpairing. */
    fun clear()
}
