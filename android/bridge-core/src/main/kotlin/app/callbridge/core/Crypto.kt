package app.callbridge.core

import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/** Binary encodings and primitives of the bridge protocol (shared/PROTOCOL.md). */
object Encoding {
    private val random = SecureRandom()

    /** base64url without padding. */
    fun base64(bytes: ByteArray): String = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)

    /** @throws IllegalArgumentException if [text] is not base64url. */
    fun unbase64(text: String): ByteArray = Base64.getUrlDecoder().decode(text)

    fun randomBytes(size: Int): ByteArray = ByteArray(size).also(random::nextBytes)

    fun sha256Hex(text: String): String = MessageDigest.getInstance("SHA-256").digest(text.toByteArray())
        .joinToString("") { "%02x".format(it) }

    fun hmac(key: ByteArray, data: ByteArray): ByteArray =
        Mac.getInstance("HmacSHA256").apply { init(SecretKeySpec(key, "HmacSHA256")) }.doFinal(data)

    /**
     * A v4-shaped UUID derived from [material] under [salt], so that the same phone event reported twice
     * (a redelivered broadcast) keeps one message id. The salt never leaves the phone: without it the id,
     * which the relay sees, would let the content be guessed.
     */
    fun derivedId(salt: ByteArray, material: String): String {
        val b = hmac(salt, material.toByteArray()).copyOf(16)
        b[6] = ((b[6].toInt() and 0x0f) or 0x40).toByte()
        b[8] = ((b[8].toInt() and 0x3f) or 0x80).toByte()
        val hex = b.joinToString("") { "%02x".format(it) }
        return "${hex.substring(0, 8)}-${hex.substring(8, 12)}-${hex.substring(12, 16)}-" +
            "${hex.substring(16, 20)}-${hex.substring(20)}"
    }
}

enum class Direction(val id: String) {
    /** Android to iPhone. */
    A2P("a2p"),

    /** iPhone to Android. */
    P2A("p2a"),
}

/** AES-256-GCM ciphertext with its tag, and the nonce, both base64url. */
data class Sealed(val n: String, val ct: String)

/** End-to-end encryption for one room. */
class BridgeCrypto(private val key: ByteArray, private val room: String) {
    init {
        require(key.size == 32) { "key must be 32 bytes" }
    }

    /** HKDF-SHA256 (RFC 5869) with salt = room and one 32-byte output block. */
    fun directionKey(direction: Direction): ByteArray {
        val prk = Encoding.hmac(room.toByteArray(), key)
        return Encoding.hmac(prk, "call-bridge/v1/${direction.id}".toByteArray() + byteArrayOf(1))
    }

    fun aad(direction: Direction, id: String) = "call-bridge/v1|$room|${direction.id}|$id"

    fun seal(direction: Direction, id: String, plaintext: String, nonce: ByteArray = Encoding.randomBytes(12)): Sealed {
        val ct = cipher(Cipher.ENCRYPT_MODE, direction, id, nonce).doFinal(plaintext.toByteArray())
        return Sealed(Encoding.base64(nonce), Encoding.base64(ct))
    }

    /** Null when the message cannot be authenticated or decoded. */
    fun open(direction: Direction, id: String, n: String, ct: String): String? = try {
        val nonce = Encoding.unbase64(n)
        if (nonce.size != 12) null
        else String(cipher(Cipher.DECRYPT_MODE, direction, id, nonce).doFinal(Encoding.unbase64(ct)), Charsets.UTF_8)
    } catch (_: Exception) {
        null
    }

    private fun cipher(mode: Int, direction: Direction, id: String, nonce: ByteArray): Cipher =
        Cipher.getInstance("AES/GCM/NoPadding").apply {
            init(mode, SecretKeySpec(directionKey(direction), "AES"), GCMParameterSpec(128, nonce))
            updateAAD(aad(direction, id).toByteArray())
        }
}
