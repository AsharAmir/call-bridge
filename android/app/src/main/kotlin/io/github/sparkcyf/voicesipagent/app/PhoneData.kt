package io.github.sparkcyf.voicesipagent.app

import android.Manifest
import android.content.Context
import android.net.Uri
import android.provider.CallLog
import android.provider.ContactsContract
import app.callbridge.core.CallRecord
import app.callbridge.core.CallSource
import app.callbridge.core.ContactEntry
import app.callbridge.core.ContactPhone

/** The contact's name, when contacts may be read and the number is in them. */
internal fun contactName(context: Context, number: String): String? {
    if (number.isBlank() || !context.granted(Manifest.permission.READ_CONTACTS)) return null
    return runCatching {
        val uri = Uri.withAppendedPath(ContactsContract.PhoneLookup.CONTENT_FILTER_URI, Uri.encode(number))
        context.contentResolver.query(uri, arrayOf(ContactsContract.PhoneLookup.DISPLAY_NAME), null, null, null)
            ?.use { if (it.moveToFirst()) it.getString(0) else null }
    }.getOrNull()
}

/** Every contact that has a number, by name; null when contacts may not be read. */
internal fun allContacts(context: Context): List<ContactEntry>? {
    if (!context.granted(Manifest.permission.READ_CONTACTS)) return null
    val phone = ContactsContract.CommonDataKinds.Phone.CONTENT_URI
    val columns = arrayOf(ContactsContract.CommonDataKinds.Phone.CONTACT_ID,
        ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME, ContactsContract.CommonDataKinds.Phone.NUMBER,
        ContactsContract.CommonDataKinds.Phone.TYPE, ContactsContract.CommonDataKinds.Phone.LABEL)
    // Fully ordered, so an unchanged address book always reads the same.
    val order = "${ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME} COLLATE NOCASE, " +
        "${ContactsContract.CommonDataKinds.Phone.CONTACT_ID}, ${ContactsContract.CommonDataKinds.Phone._ID}"
    return context.contentResolver.query(phone, columns, null, null, order)?.use { c ->
        val byContact = LinkedHashMap<Long, Pair<String, MutableList<ContactPhone>>>()
        while (c.moveToNext()) {
            val name = c.getString(1) ?: continue
            val number = c.getString(2) ?: continue
            val label = ContactsContract.CommonDataKinds.Phone
                .getTypeLabel(context.resources, c.getInt(3), c.getString(4)).toString().lowercase()
            byContact.getOrPut(c.getLong(0)) { name to mutableListOf() }.second += ContactPhone(label, number)
        }
        byContact.values.map { (name, phones) -> ContactEntry(name, phones) }
    }
}

/** The system call log, for [app.callbridge.core.CallLogReporter]. Needs READ_CALL_LOG. */
internal class SystemCallLog(private val context: Context) : CallSource {
    override fun newestRow(): Long? {
        if (!context.granted(Manifest.permission.READ_CALL_LOG)) return null
        return context.contentResolver.query(CallLog.Calls.CONTENT_URI, arrayOf(CallLog.Calls._ID), null, null,
            "${CallLog.Calls._ID} DESC")?.use { if (it.moveToFirst()) it.getLong(0) else 0L }
    }

    override fun rowsAfter(row: Long): List<CallRecord> {
        val columns = arrayOf(CallLog.Calls._ID, CallLog.Calls.TYPE, CallLog.Calls.NUMBER,
            CallLog.Calls.NUMBER_PRESENTATION, CallLog.Calls.DATE, CallLog.Calls.DURATION)
        return context.contentResolver.query(CallLog.Calls.CONTENT_URI, columns, "${CallLog.Calls._ID} > ?",
            arrayOf(row.toString()), "${CallLog.Calls._ID} ASC")?.use { c ->
            buildList {
                while (c.moveToNext()) {
                    val number = c.getString(2)?.takeIf {
                        it.isNotBlank() && c.getInt(3) == CallLog.Calls.PRESENTATION_ALLOWED
                    }
                    add(CallRecord(c.getLong(0), c.getInt(1), number, c.getLong(4), c.getLong(5)))
                }
            }
        }.orEmpty()
    }
}
