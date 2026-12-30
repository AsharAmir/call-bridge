package app.callbridge.core

import org.json.JSONArray
import org.json.JSONObject

/** A contact with at least one number. [ContactPhone.label] is for display, for example "mobile". */
data class ContactEntry(val name: String, val phones: List<ContactPhone>)

data class ContactPhone(val label: String, val number: String)

/** Which contact list was last queued, on disk. Blank before the first. */
interface ContactsMarker {
    var sent: String
}

/**
 * Sends the whole contact list whenever it differs from the one last sent. The list is split into messages
 * that fit the relay; the iPhone switches to it once every part has arrived.
 */
class ContactsReporter(
    /** Null when contacts cannot be read now. */
    private val source: () -> List<ContactEntry>?,
    private val marker: ContactsMarker,
    private val store: BridgeStore,
    private val salt: () -> ByteArray,
    private val now: () -> Long = System::currentTimeMillis,
) {
    fun report() {
        val list = source()?.let(::tidy) ?: return
        val chunks = chunks(list.map(::encode))
        val hash = Encoding.base64(Encoding.hmac(salt(), chunks.joinToString("\n").toByteArray()))
        if (hash == marker.sent) return
        // A list still waiting to go out is of no use once there is a newer one.
        var after = 0L
        while (true) {
            val waiting = store.pending(after, 50)
            waiting.filter { it.payload.startsWith(PREFIX) }.forEach { store.remove(it.seq) }
            after = waiting.lastOrNull()?.seq ?: break
        }
        val ts = now()
        chunks.forEachIndexed { part, entries ->
            val payload = "$PREFIX,\"ts\":$ts,\"part\":$part,\"parts\":${chunks.size},\"list\":$entries}"
            store.enqueue(OutboxDraft(Encoding.derivedId(salt(), "contacts|$hash|$ts|$part"), payload, notify = false))
        }
        // A crash before this line sends the list again, which the iPhone takes as a newer copy.
        marker.sent = hash
    }

    private fun tidy(list: List<ContactEntry>) = list.asSequence()
        .map { c ->
            ContactEntry(c.name.trim().take(MAX_NAME), c.phones
                .map { ContactPhone(it.label.trim().take(MAX_LABEL), it.number.trim()) }
                .filter { it.number.length in 1..MAX_NUMBER }
                // The same number often arrives twice, from Google and from a chat app.
                .distinctBy { p -> p.number.filter(Char::isDigit).takeLast(10).ifEmpty { p.number } }
                .take(MAX_PHONES))
        }
        .filter { it.name.isNotEmpty() && it.phones.isNotEmpty() }
        .take(MAX_CONTACTS)
        .toList()

    private fun encode(c: ContactEntry): String = JSONObject().put("n", c.name)
        .put("p", JSONArray(c.phones.map { JSONArray(listOf(it.label, it.number)) })).toString()

    /** Always at least one chunk, so that an emptied address book empties the iPhone's copy too. */
    private fun chunks(entries: List<String>): List<String> {
        val out = mutableListOf<String>()
        var current = StringBuilder()
        var size = 0
        for (e in entries) {
            val bytes = e.toByteArray().size + 1
            if (size + bytes > MAX_CHUNK_BYTES && current.isNotEmpty()) {
                out += "[$current]"
                current = StringBuilder()
                size = 0
            }
            if (current.isNotEmpty()) current.append(',')
            current.append(e)
            size += bytes
        }
        out += "[$current]"
        return out
    }

    private companion object {
        const val PREFIX = "{\"type\":\"contacts\""

        /** Leaves room for the fields around the list. */
        const val MAX_CHUNK_BYTES = Payloads.MAX_PLAINTEXT_BYTES - 200
        const val MAX_CONTACTS = 5000
        const val MAX_PHONES = 10
        const val MAX_NAME = 100
        const val MAX_LABEL = 30
        const val MAX_NUMBER = 40
    }
}
