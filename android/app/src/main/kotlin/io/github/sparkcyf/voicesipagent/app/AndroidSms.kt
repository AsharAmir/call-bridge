package io.github.sparkcyf.voicesipagent.app

import android.Manifest
import android.annotation.SuppressLint
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.telephony.SmsManager
import android.telephony.SubscriptionManager
import app.callbridge.core.SmsGateway

/** [SmsGateway] on the platform's SmsManager. */
internal class AndroidSms(private val app: Context, private val emergency: (String) -> Boolean) : SmsGateway {
    override fun isEmergency(number: String) = emergency(number)

    @SuppressLint("MissingPermission") // checked on the first line
    override fun prepare(to: String, body: String, sim: Int?): SmsGateway.Prepared {
        if (!app.granted(Manifest.permission.SEND_SMS) || !app.granted(Manifest.permission.READ_PHONE_STATE)) {
            return SmsGateway.Prepared.Refused("no_permission")
        }
        val active = app.getSystemService(SubscriptionManager::class.java).activeSubscriptionInfoList.orEmpty()
        val subscription = if (sim != null) {
            active.firstOrNull { it.simSlotIndex == sim }?.subscriptionId
                ?: return SmsGateway.Prepared.Refused("no_sim_in_slot")
        } else {
            val default = SubscriptionManager.getDefaultSmsSubscriptionId()
            active.firstOrNull { it.subscriptionId == default }?.subscriptionId
                // "Ask every time" is fine when there is only one SIM to ask about.
                ?: active.singleOrNull()?.subscriptionId
                ?: return SmsGateway.Prepared.Refused("no_default_sim")
        }
        val manager = if (Build.VERSION.SDK_INT >= 31) {
            app.getSystemService(SmsManager::class.java).createForSubscriptionId(subscription)
        } else {
            @Suppress("DEPRECATION") SmsManager.getSmsManagerForSubscriptionId(subscription)
        }
        val parts = manager.divideMessage(body)
        return SmsGateway.Prepared.Ready(parts.size) { id ->
            val sent = ArrayList(parts.indices.map { result(id, SmsResultReceiver.SENT, it) })
            val delivered = ArrayList(parts.indices.map { result(id, SmsResultReceiver.DELIVERY, it) })
            try {
                manager.sendMultipartTextMessage(to, null, parts, sent, delivered)
            } catch (e: SecurityException) {
                throw SmsGateway.NotSent("no_permission")
            } catch (e: IllegalArgumentException) {
                throw SmsGateway.NotSent("invalid_message")
            }
        }
    }

    /** One PendingIntent per message, kind and part: the data URI keeps them distinct. */
    private fun result(id: String, kind: String, part: Int): PendingIntent {
        val intent = Intent(app, SmsResultReceiver::class.java)
            .setData(Uri.Builder().scheme("callbridge").authority("sms").appendPath(id).appendPath(kind)
                .appendPath(part.toString()).build())
        // The delivery report's PDU arrives as a fill-in extra, which an immutable intent would discard;
        // without it a failure report cannot be told from a success. The target is explicit and private.
        val mutability = if (kind == SmsResultReceiver.DELIVERY && Build.VERSION.SDK_INT >= 31)
            PendingIntent.FLAG_MUTABLE else if (kind == SmsResultReceiver.DELIVERY) 0 else PendingIntent.FLAG_IMMUTABLE
        return PendingIntent.getBroadcast(app, 0, intent, mutability)
    }
}

internal fun Context.granted(permission: String) =
    checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED
