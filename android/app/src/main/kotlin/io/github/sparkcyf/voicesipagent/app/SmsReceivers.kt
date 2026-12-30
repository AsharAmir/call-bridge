package io.github.sparkcyf.voicesipagent.app

import android.app.Activity
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.provider.Telephony
import android.telephony.SmsMessage
import android.telephony.SubscriptionManager
import app.callbridge.core.Encoding
import app.callbridge.core.OutboxDraft
import app.callbridge.core.Payloads

/**
 * Incoming SMS. Only the system can send to it (BROADCAST_SMS). The message is committed to the outbox
 * before [onReceive] returns, so it survives the process being killed or the phone being offline.
 */
class SmsReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Telephony.Sms.Intents.SMS_RECEIVED_ACTION || !PairingStore.isPaired(context)) return
        try {
            // The platform hands over the parts of a multipart message in order.
            val parts = Telephony.Sms.Intents.getMessagesFromIntent(intent).orEmpty().filterNotNull()
            val first = parts.firstOrNull() ?: return
            val from = first.displayOriginatingAddress.orEmpty()
            val body = parts.joinToString("") { it.displayMessageBody.orEmpty() }
            val ts = first.timestampMillis
            val subscription = intent.getIntExtra(SubscriptionManager.EXTRA_SUBSCRIPTION_INDEX, -1)
            val slot = intent.getIntExtra(SubscriptionManager.EXTRA_SLOT_INDEX, -1).takeIf { it >= 0 }
                ?: SubscriptionManager.getSlotIndex(subscription).takeIf { it >= 0 }
            val bridge = SmsBridge.get(context)
            val id = Encoding.derivedId(bridge.pairingStore.idSalt(), "sms|$from|$ts|$subscription|$body")
            val name = contactName(context, from)
            bridge.store.enqueue(OutboxDraft(id, Payloads.sms(from, name, body, ts, slot), notify = true))
            AppLog.i("SMS received (${parts.size} part(s), slot ${slot ?: "?"}); queued")
            bridge.kick()
            GatewayService.start(context)
        } catch (e: Exception) {
            // The class name only: the message must not reach the log.
            AppLog.w("could not queue an incoming SMS: ${e.javaClass.simpleName}")
        }
    }
}

/** Sent and delivery results from the radio. Not exported; reached only through our PendingIntents. */
class SmsResultReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val path = intent.data?.pathSegments ?: return
        if (path.size != 3) return
        val (id, kind, partText) = path
        val part = partText.toIntOrNull() ?: return
        try {
            val bridge = SmsBridge.get(context)
            when (kind) {
                SENT -> {
                    val ok = resultCode == Activity.RESULT_OK
                    bridge.engine.onSent(id, part, ok, if (ok) null else "radio_$resultCode")
                }
                DELIVERY -> delivered(intent)?.let { bridge.engine.onDelivery(id, part, it) } ?: return
                else -> return
            }
            bridge.kick()
        } catch (e: Exception) {
            AppLog.w("could not record an SMS result: ${e.javaClass.simpleName}")
        }
    }

    /** True: delivered. False: the network gave up. Null: still trying, or the report cannot be read. */
    private fun delivered(intent: Intent): Boolean? {
        val pdu = intent.getByteArrayExtra("pdu") ?: return null
        val format = intent.getStringExtra("format")
        val status = SmsMessage.createFromPdu(pdu, format)?.status ?: return null
        return when {
            format == SmsMessage.FORMAT_3GPP2 -> if (status == 0) true else null
            // TP-Status, 3GPP TS 23.040: below 0x20 completed, below 0x40 temporary, the rest final errors.
            status < 0x20 -> true
            status < 0x40 -> null
            else -> false
        }
    }

    companion object {
        const val SENT = "sent"
        const val DELIVERY = "delivery"
    }
}
