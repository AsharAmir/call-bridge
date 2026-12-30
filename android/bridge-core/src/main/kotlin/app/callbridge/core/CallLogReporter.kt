package app.callbridge.core

/** One finished call as Android's call log records it. [type] is `CallLog.Calls.TYPE`. */
data class CallRecord(
    val row: Long,
    val type: Int,
    /** Null when withheld or unknown. */
    val number: String?,
    /** When the call started. */
    val date: Long,
    /** Seconds connected. */
    val durationSeconds: Long,
)

/** The phone's call log. Rows appear when a call ends and their numbers only grow. */
interface CallSource {
    /** The newest row number, or 0 for an empty log; null when the log cannot be read now. */
    fun newestRow(): Long?

    /** Rows after [row], oldest first. */
    fun rowsAfter(row: Long): List<CallRecord>
}

/** Where the reporter got to, on disk. -1 before the first look. */
interface CallMarker {
    var row: Long
}

/**
 * Turns finished calls into `missed` or `call` messages, exactly one per call log row. A row's message id
 * is derived from the row, so reading it again after a crash queues nothing new.
 */
class CallLogReporter(
    private val source: CallSource,
    private val marker: CallMarker,
    private val store: BridgeStore,
    private val salt: () -> ByteArray,
    private val contactName: (String) -> String?,
) {
    fun report() {
        val newest = source.newestRow() ?: return
        val seen = marker.row
        // The first look only marks the place: calls from before pairing are not news. A log that was
        // cleared and now numbers lower is marked again.
        if (seen < 0 || newest < seen) {
            marker.row = newest
            return
        }
        for (call in source.rowsAfter(seen)) {
            draft(call)?.let(store::enqueue)
            marker.row = call.row
        }
    }

    private fun draft(call: CallRecord): OutboxDraft? {
        val name by lazy { call.number?.let(contactName) }
        fun id(kind: String) = Encoding.derivedId(salt(), "$kind|${call.row}|${call.date}")
        return when (call.type) {
            // Rejected covers a gateway call that nobody on the iPhone answered.
            MISSED, REJECTED ->
                OutboxDraft(id("missed"), Payloads.missed(call.number, name, call.date), notify = true)
            INCOMING, ANSWERED_EXTERNALLY, OUTGOING -> OutboxDraft(
                id("call"),
                Payloads.call(call.type == OUTGOING, call.number, name, call.date, call.durationSeconds),
                notify = false,
            )
            // Blocked calls and voicemail entries are not calls the user took part in.
            else -> null
        }
    }

    /** The values of `android.provider.CallLog.Calls`. */
    companion object {
        const val INCOMING = 1
        const val OUTGOING = 2
        const val MISSED = 3
        const val REJECTED = 5
        const val ANSWERED_EXTERNALLY = 7
    }
}
