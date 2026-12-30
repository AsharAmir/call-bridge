package io.github.sparkcyf.voicesipagent.app

import android.content.Context
import app.callbridge.core.Encoding
import app.callbridge.core.Pairing
import org.json.JSONArray
import org.json.JSONObject

/**
 * The SMS bridge's room and secrets, sealed like the SIP password, plus the rooms still to be deleted.
 * Writes commit synchronously and throw on failure.
 */
internal class PairingStore(context: Context) {
    private val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    private val keystore = KeystoreSeal("bridge-secrets")

    val paired: Boolean get() = prefs.getBoolean(PAIRED, false)

    /** Null when unpaired, or when the Keystore cannot open the stored value. */
    fun load(): Pairing? = if (!paired) null else open(prefs.getString(CURRENT, null))?.let(::decode)

    /** Rooms left behind by unpairing or re-pairing, still to be deleted on their relay. */
    fun retired(): List<Pairing> {
        val array = open(prefs.getString(RETIRED, null))?.let(::JSONArray) ?: return emptyList()
        return (0 until array.length()).map { decode(array.getString(it)) }
    }

    /** Replaces the current pairing; the previous one, if any, joins [retired] in the same commit. */
    fun replace(next: Pairing?) {
        val retiring = retired() + listOfNotNull(load())
        val edit = prefs.edit().putBoolean(PAIRED, next != null)
        if (next == null) edit.remove(CURRENT) else edit.putString(CURRENT, keystore.seal(encode(next)))
        edit.putRetired(retiring)
        check(edit.commit()) { "could not save the pairing" }
    }

    fun forgetRetired(room: String) {
        val edit = prefs.edit()
        edit.putRetired(retired().filterNot { it.room == room })
        check(edit.commit()) { "could not save the pairing" }
    }

    /** Never leaves the phone; see [Encoding.derivedId]. */
    @Synchronized
    fun idSalt(): ByteArray {
        prefs.getString(SALT, null)?.let { return Encoding.unbase64(it) }
        return Encoding.randomBytes(32).also { prefs.edit().putString(SALT, Encoding.base64(it)).commit() }
    }

    /** Newest call log row already looked at; -1 before the first look. */
    var callLogMarker: Long
        get() = prefs.getLong(MARKER, -1)
        set(value) {
            prefs.edit().putLong(MARKER, value).commit()
        }

    /** Fingerprint of the contact list last queued for the iPhone; blank before the first. */
    var contactsMarker: String
        get() = prefs.getString(CONTACTS, null).orEmpty()
        set(value) {
            prefs.edit().putString(CONTACTS, value).commit()
        }

    private fun android.content.SharedPreferences.Editor.putRetired(list: List<Pairing>) {
        if (list.isEmpty()) remove(RETIRED)
        else putString(RETIRED, keystore.seal(JSONArray(list.map(::encode)).toString()))
    }

    private fun open(sealed: String?): String? = sealed?.let {
        try {
            keystore.unseal(it)
        } catch (e: Exception) {
            AppLog.w("stored SMS pairing unreadable; unpair and pair again", e)
            null
        }
    }

    private fun encode(p: Pairing) = JSONObject().put("u", p.origin).put("r", p.room).put("at", p.androidToken)
        .put("pt", p.phoneToken).put("k", p.key).put("g", p.gateway).toString()

    private fun decode(json: String) = JSONObject(json).let {
        Pairing(it.getString("u"), it.getString("r"), it.getString("at"), it.getString("pt"), it.getString("k"),
            it.getString("g"))
    }

    companion object {
        private const val PREFS = "bridge"
        private const val PAIRED = "paired"
        private const val CURRENT = "pairing_sealed"
        private const val RETIRED = "retired_sealed"
        private const val SALT = "id_salt"
        private const val MARKER = "call_log_marker"
        private const val CONTACTS = "contacts_marker"

        /** Cheap check that needs no Keystore, for startup and the receivers. */
        fun isPaired(context: Context): Boolean =
            context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)?.getBoolean(PAIRED, false) == true
    }
}
