package app.callbridge.core

/** What an SMS may be sent to. */
object Destination {
    const val MAX_BODY_CHARS = 1600

    private val SEPARATORS = Regex("[\\s\\-().]")
    private val NUMBER = Regex("\\+?[0-9]{3,20}")

    /** Refused whatever the SIM says; the device's own list is checked as well. */
    private val EMERGENCY = setOf("000", "08", "110", "112", "115", "118", "119", "911", "993", "996", "997", "998", "999", "1122")

    /** The number with formatting removed, or null if it is not a plain phone number or short code. */
    fun normalize(to: String): String? = to.replace(SEPARATORS, "").takeIf(NUMBER::matches)

    fun isEmergency(number: String): Boolean = number.removePrefix("+") in EMERGENCY
}
