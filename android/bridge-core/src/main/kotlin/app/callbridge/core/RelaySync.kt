package app.callbridge.core

/** Moves messages between the store and the relay. Use one instance from one thread at a time. */
class RelaySync(
    private val pairing: Pairing,
    private val client: RelayClient,
    private val store: BridgeStore,
    private val engine: SendEngine,
    private val log: (String) -> Unit = {},
) {
    private val crypto = pairing.crypto()

    /**
     * Fetches waiting commands and acknowledges them once stored. Anything that cannot be read is dropped
     * and acknowledged too. Nothing is sent here; see [SendEngine.processQueued].
     */
    fun pull() {
        var after = 0L
        do {
            val page = client.messages(after)
            val last = page.messages.lastOrNull()?.seq ?: break
            for (m in page.messages) {
                val send = if (ID.matches(m.id)) crypto.open(Direction.P2A, m.id, m.n, m.ct)?.let(Payloads::parseSend)
                else null
                if (send == null) log("dropping an unreadable or unknown message")
                else engine.accept(m.id, send, m.at)
            }
            client.ack(last)
            if (last <= after) break
            after = last
        } while (page.more)
    }

    /**
     * Uploads the outbox in order. A row leaves only when the relay has it. Network trouble and a full
     * queue throw and keep everything; a row the relay will never take does not block the ones behind it.
     */
    fun flush() {
        var after = 0L
        var rejected: RelayError? = null
        while (true) {
            val batch = store.pending(after, BATCH)
            if (batch.isEmpty()) break
            for (item in batch) {
                after = item.seq
                try {
                    client.post(item.id, crypto.seal(Direction.A2P, item.id, item.payload), item.notify)
                    store.remove(item.seq)
                } catch (e: RelayError) {
                    if (e.code != 400 && e.code != 413) throw e
                    log("relay rejected a message: ${e.code} ${e.error}")
                    rejected = e
                }
            }
        }
        rejected?.let { throw it }
    }

    private companion object {
        const val BATCH = 50
        val ID = Regex("[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
    }
}

/** Exponential retry delay. */
class Backoff(private val minMs: Long = 1_000, private val maxMs: Long = 5 * 60_000) {
    private var current = 0L

    fun next(): Long {
        current = if (current == 0L) minMs else (current * 2).coerceAtMost(maxMs)
        return current
    }

    fun reset() {
        current = 0
    }
}
