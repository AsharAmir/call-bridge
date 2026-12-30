package io.github.sparkcyf.voicesipagent.app

import android.content.Context
import android.database.Cursor
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import app.callbridge.core.SqlDb
import app.callbridge.core.SqlRow

/** The app-private database behind the SMS bridge; [app.callbridge.core.SqlBridgeStore] owns its tables. */
internal class BridgeDatabase(context: Context) : SQLiteOpenHelper(context, "bridge.db", null, 1), SqlDb {
    override fun onConfigure(db: SQLiteDatabase) {
        // A commit must be on disk before the relay is acknowledged or the SMS API is called.
        db.disableWriteAheadLogging()
        db.execSQL("PRAGMA synchronous=FULL")
        // Uploaded message text is overwritten, not merely unlinked. This pragma returns a row.
        db.rawQuery("PRAGMA secure_delete=ON", null).use { it.moveToFirst() }
    }

    override fun onCreate(db: SQLiteDatabase) {}

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {}

    override fun update(sql: String, vararg args: Any?): Int = writableDatabase.compileStatement(sql).use { statement ->
        args.forEachIndexed { i, value ->
            when (value) {
                null -> statement.bindNull(i + 1)
                is Long -> statement.bindLong(i + 1, value)
                is Int -> statement.bindLong(i + 1, value.toLong())
                is String -> statement.bindString(i + 1, value)
                else -> error("unsupported argument")
            }
        }
        statement.executeUpdateDelete()
    }

    override fun <T> query(sql: String, args: List<String>, row: (SqlRow) -> T): List<T> =
        readableDatabase.rawQuery(sql, args.toTypedArray()).use { cursor: Cursor ->
            val reader = object : SqlRow {
                override fun string(column: Int): String? = cursor.getString(column)
                override fun long(column: Int) = cursor.getLong(column)
            }
            buildList { while (cursor.moveToNext()) add(row(reader)) }
        }

    override fun <T> transaction(block: () -> T): T {
        val db = writableDatabase
        db.beginTransaction()
        try {
            return block().also { db.setTransactionSuccessful() }
        } finally {
            db.endTransaction()
        }
    }
}
