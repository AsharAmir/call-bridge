package app.callbridge.core

import java.io.File
import java.sql.Connection
import java.sql.DriverManager
import java.sql.PreparedStatement

/** [SqlDb] over sqlite-jdbc on a real file, so a reopened store sees what a restarted app would. */
class JdbcDb(file: File) : SqlDb, AutoCloseable {
    private val connection: Connection = DriverManager.getConnection("jdbc:sqlite:${file.absolutePath}")
    private var depth = 0

    private fun PreparedStatement.bind(args: List<Any?>) = apply { args.forEachIndexed { i, a -> setObject(i + 1, a) } }

    override fun update(sql: String, vararg args: Any?): Int =
        connection.prepareStatement(sql).use { it.bind(args.toList()).executeUpdate() }

    override fun <T> query(sql: String, args: List<String>, row: (SqlRow) -> T): List<T> =
        connection.prepareStatement(sql).use { statement ->
            statement.bind(args).executeQuery().use { results ->
                val reader = object : SqlRow {
                    override fun string(column: Int): String? = results.getString(column + 1)
                    override fun long(column: Int) = results.getLong(column + 1)
                }
                buildList { while (results.next()) add(row(reader)) }
            }
        }

    override fun <T> transaction(block: () -> T): T {
        if (depth == 0) connection.autoCommit = false
        depth++
        var ok = false
        try {
            return block().also { ok = true }
        } finally {
            if (--depth == 0) {
                if (ok) connection.commit() else connection.rollback()
                connection.autoCommit = true
            }
        }
    }

    override fun close() = connection.close()
}

/** An SMS API that only records what it was asked to do. */
class FakeSms(private val store: () -> BridgeStore) : SmsGateway {
    val sent = mutableListOf<String>()
    var parts = 1
    var refusal: String? = null
    var failure: Throwable? = null
    var emergency = setOf<String>()

    /** What the store said at the moment the SMS API was called. */
    var stateAtSend: CommandState? = null

    override fun isEmergency(number: String) = number in emergency

    override fun prepare(to: String, body: String, sim: Int?): SmsGateway.Prepared =
        refusal?.let { SmsGateway.Prepared.Refused(it) } ?: SmsGateway.Prepared.Ready(parts) { id ->
            stateAtSend = store().command(id)?.state
            sent += id
            failure?.let { throw it }
        }
}
