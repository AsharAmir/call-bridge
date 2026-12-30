package app.callbridge.core

/** The little of SQLite that [SqlBridgeStore] needs, so the same SQL runs on the phone and in tests. */
interface SqlDb {
    /** Runs a statement and returns the number of rows it changed. Arguments: String, Long, Int or null. */
    fun update(sql: String, vararg args: Any?): Int

    fun <T> query(sql: String, args: List<String>, row: (SqlRow) -> T): List<T>

    /** All or nothing, committed durably when it returns. */
    fun <T> transaction(block: () -> T): T
}

interface SqlRow {
    fun string(column: Int): String?
    fun long(column: Int): Long
}

/** [BridgeStore] on SQLite. */
class SqlBridgeStore(private val db: SqlDb) : BridgeStore {
    init {
        db.update("CREATE TABLE IF NOT EXISTS outbox(seq INTEGER PRIMARY KEY AUTOINCREMENT, " +
            "id TEXT NOT NULL UNIQUE, payload TEXT NOT NULL, notify INTEGER NOT NULL)")
        db.update("CREATE TABLE IF NOT EXISTS commands(id TEXT PRIMARY KEY, recipient TEXT NOT NULL, " +
            "body TEXT NOT NULL, sim INTEGER, ts INTEGER NOT NULL, state TEXT NOT NULL, error TEXT, " +
            "parts INTEGER NOT NULL, sent_ok INTEGER NOT NULL, sent_failed INTEGER NOT NULL, " +
            "delivered INTEGER NOT NULL, updated_at INTEGER NOT NULL)")
    }

    override fun enqueue(draft: OutboxDraft) {
        db.update("INSERT OR IGNORE INTO outbox(id, payload, notify) VALUES(?,?,?)",
            draft.id, draft.payload, if (draft.notify) 1 else 0)
    }

    override fun pending(afterSeq: Long, limit: Int): List<OutboxItem> = db.query(
        "SELECT seq, id, payload, notify FROM outbox WHERE seq > ? ORDER BY seq LIMIT ?",
        listOf(afterSeq.toString(), limit.toString()),
    ) { OutboxItem(it.long(0), it.string(1)!!, it.string(2)!!, it.long(3) != 0L) }

    override fun remove(seq: Long) {
        db.update("DELETE FROM outbox WHERE seq = ?", seq)
    }

    override fun pendingCount(): Int = db.query("SELECT COUNT(*) FROM outbox", emptyList()) { it.long(0) }.first().toInt()

    override fun insertCommand(command: SendCommand): Boolean = db.update(
        "INSERT OR IGNORE INTO commands VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
        command.id, command.to, command.body, command.sim, command.ts, command.state.name, command.error,
        command.parts, command.sentOk, command.sentFailed, command.delivered, command.updatedAt,
    ) == 1

    override fun command(id: String): SendCommand? = select("WHERE id = ?", id).firstOrNull()

    override fun commands(state: CommandState): List<SendCommand> = select("WHERE state = ? ORDER BY ts, rowid", state.name)

    override fun transition(id: String, from: Set<CommandState>, to: CommandState, error: String?, parts: Int?,
        now: Long, status: OutboxDraft): Boolean = db.transaction {
        require(to != CommandState.QUEUED) { "nothing returns to the queue" }
        val states = from.joinToString(",") { "'${it.name}'" }
        val changed = db.update(
            "UPDATE commands SET state = ?, error = ?, parts = COALESCE(?, parts), updated_at = ?, " +
                "recipient = '', body = '' WHERE id = ? AND state IN ($states)",
            to.name, error, parts, now, id,
        ) == 1
        if (changed) enqueue(status)
        changed
    }

    override fun recordPart(id: String, part: Int, result: PartResult): SendCommand? = db.transaction {
        val column = when (result) {
            PartResult.SENT_OK -> "sent_ok"
            PartResult.SENT_FAILED -> "sent_failed"
            PartResult.DELIVERED -> "delivered"
        }
        db.update("UPDATE commands SET $column = $column | ? WHERE id = ?", 1L shl part, id)
        command(id)
    }

    override fun prune(before: Long) {
        db.update("DELETE FROM commands WHERE state NOT IN ('QUEUED','SENDING') AND updated_at < ?", before)
    }

    override fun clearCommands() {
        db.update("DELETE FROM commands")
    }

    override fun clear() {
        db.transaction {
            db.update("DELETE FROM outbox")
            clearCommands()
        }
    }

    private fun select(where: String, arg: String): List<SendCommand> = db.query(
        "SELECT id, recipient, body, sim, ts, state, error, parts, sent_ok, sent_failed, delivered, updated_at " +
            "FROM commands $where",
        listOf(arg),
    ) {
        SendCommand(
            id = it.string(0)!!, to = it.string(1)!!, body = it.string(2)!!, sim = it.string(3)?.toInt(),
            ts = it.long(4), state = CommandState.valueOf(it.string(5)!!), error = it.string(6),
            parts = it.long(7).toInt(), sentOk = it.long(8), sentFailed = it.long(9), delivered = it.long(10),
            updatedAt = it.long(11),
        )
    }
}
