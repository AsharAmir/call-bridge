package io.github.sparkcyf.voicesipagent.app

import android.Manifest
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ApplicationInfo
import android.database.ContentObserver
import android.net.ConnectivityManager
import android.net.Network
import android.os.BatteryManager
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.provider.CallLog
import android.provider.ContactsContract
import androidx.core.content.ContextCompat
import app.callbridge.core.Backoff
import app.callbridge.core.CallLogReporter
import app.callbridge.core.CallMarker
import app.callbridge.core.ContactsMarker
import app.callbridge.core.ContactsReporter
import app.callbridge.core.Pairing
import app.callbridge.core.RelayClient
import app.callbridge.core.RelayError
import app.callbridge.core.RelayOrigin
import app.callbridge.core.RelaySync
import app.callbridge.core.SendEngine
import app.callbridge.core.SqlBridgeStore
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener

/** What the Texts tab shows. */
data class TextsState(
    val paired: Boolean = false,
    val relay: String = "",
    val connection: String = "Not paired",
    val lastError: String = "",
    val waiting: Int = 0,
    val busy: Boolean = false,
    /** Set once after a successful pairing, to open the QR code. */
    val justPaired: Boolean = false,
)

/** The `calls` value of the heartbeat. */
internal fun callsState(h: HealthState): String = when {
    !h.takeover -> "off"
    h.cellularReady && !h.loopbackTest && h.sip.ready -> "ok"
    else -> "down"
}

/**
 * The process-wide SMS bridge. It depends on neither call takeover nor Shizuku. Network work runs on one
 * thread; the receivers write to [store] directly so nothing waits for the network.
 */
internal class SmsBridge private constructor(private val app: Context) {
    val pairingStore = PairingStore(app)
    val store = SqlBridgeStore(BridgeDatabase(app))
    val engine = SendEngine(store, AndroidSms(app) { GatewayRuntime.get(app).cellular.isEmergencyNumber(it) },
        log = { AppLog.i("texts: $it") })

    private val _state = MutableStateFlow(TextsState(paired = pairingStore.paired))
    val state: StateFlow<TextsState> = _state

    private val callReporter = CallLogReporter(SystemCallLog(app), object : CallMarker {
        override var row: Long
            get() = pairingStore.callLogMarker
            set(value) {
                pairingStore.callLogMarker = value
            }
    }, store, pairingStore::idSalt) { contactName(app, it) }

    private val contactsReporter = ContactsReporter({ allContacts(app) }, object : ContactsMarker {
        override var sent: String
            get() = pairingStore.contactsMarker
            set(value) {
                pairingStore.contactsMarker = value
            }
    }, store, pairingStore::idSalt)

    private val worker = ScheduledThreadPoolExecutor(1) { Thread(it, "sms-bridge").apply { isDaemon = true } }
        .apply { removeOnCancelPolicy = true }
    private val http = RelayClient.defaultHttp()
    private val scope = CoroutineScope(Dispatchers.Default)
    private val retryDelay = Backoff()
    private val socketDelay = Backoff()

    // worker thread only
    private var running = false
    private var socket: WebSocket? = null
    private var retry: ScheduledFuture<*>? = null
    private var reconnect: ScheduledFuture<*>? = null
    private var periodic: ScheduledFuture<*>? = null
    private var healthJob: Job? = null
    private var observer: ContentObserver? = null
    private var contactsObserver: ContentObserver? = null
    private var contactsTimer: ScheduledFuture<*>? = null
    private var contactsDue = true
    private var network: ConnectivityManager.NetworkCallback? = null
    private var power: BroadcastReceiver? = null
    private var wakeLock: PowerManager.WakeLock? = null

    init {
        // Before anything can send: whatever was mid-send when the last process died is now unknown.
        engine.recover()
    }

    val allowLocalHttp = app.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0

    private fun post(block: () -> Unit) = worker.execute {
        try {
            block()
        } catch (e: Exception) {
            AppLog.w("texts: ${e.javaClass.simpleName}")
            _state.update { it.copy(lastError = "Internal error: ${e.javaClass.simpleName}", busy = false) }
        }
    }

    /** Idempotent. Called by the foreground service and after pairing. */
    fun start() = post {
        if (running) return@post
        if (!pairingStore.paired) {
            cycle()
            return@post
        }
        running = true
        wakeLock = app.getSystemService(PowerManager::class.java)
            .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "callbridge:texts")
            // The phone lives on its charger; a suspended CPU would delay texts and heartbeats.
            .apply { setReferenceCounted(false); acquire() }
        watchNetwork()
        watchPower()
        val runtime = GatewayRuntime.get(app)
        healthJob = scope.launch {
            runtime.health.map(::callsState).distinctUntilChanged().collect { post(::heartbeat) }
        }
        periodic = worker.scheduleWithFixedDelay({ post { heartbeat(); cycle() } },
            HEARTBEAT_MS, HEARTBEAT_MS, TimeUnit.MILLISECONDS)
        connect()
        cycle()
    }

    /** Something changed: upload, fetch and send whatever is waiting. */
    fun kick() {
        post(::cycle)
    }

    private fun stop() {
        running = false
        socket?.cancel()
        socket = null
        listOf(retry, reconnect, periodic, contactsTimer).forEach { it?.cancel(false) }
        contactsTimer = null
        contactsDue = true
        retry = null
        reconnect = null
        periodic = null
        healthJob?.cancel()
        healthJob = null
        observer?.let(app.contentResolver::unregisterContentObserver)
        observer = null
        contactsObserver?.let(app.contentResolver::unregisterContentObserver)
        contactsObserver = null
        network?.let { app.getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(it) }
        network = null
        power?.let(app::unregisterReceiver)
        power = null
        wakeLock?.release()
        wakeLock = null
    }

    private fun cycle() {
        retry?.cancel(false)
        retry = null
        deleteRetired()
        val pairing = pairingStore.load()
        if (pairing == null) {
            _state.update {
                it.copy(paired = pairingStore.paired, waiting = store.pendingCount(),
                    connection = if (pairingStore.paired) "Pairing unreadable" else "Not paired")
            }
            return
        }
        watchCallLog()
        watchContacts()
        val sync = RelaySync(pairing, RelayClient(pairing, http), store, engine) { AppLog.i("texts: $it") }
        var failure: Exception? = null
        fun attempt(step: () -> Unit) = try {
            step()
        } catch (e: Exception) {
            failure = e
        }
        attempt { callReporter.report() }
        if (contactsDue && contactsObserver != null) attempt {
            contactsReporter.report()
            contactsDue = false
        }
        attempt { engine.expireStuck() }
        attempt { sync.pull() }
        // Runs even when the fetch failed: commands already stored are due.
        attempt { engine.processQueued() }
        attempt { sync.flush() }
        val error = failure
        if (error == null) retryDelay.reset()
        else retry = worker.schedule({ post(::cycle) }, retryDelay.next(), TimeUnit.MILLISECONDS)
        _state.update {
            it.copy(paired = true, relay = pairing.origin, waiting = store.pendingCount(),
                lastError = error?.let(::describe).orEmpty())
        }
    }

    private fun describe(e: Exception): String = when {
        e is RelayError && (e.code == 401 || e.code == 404) -> "The relay no longer knows this pairing. Pair again."
        e is RelayError && e.code == 507 -> "The relay's queue is full: is the iPhone collecting messages?"
        e is RelayError -> "Relay error ${e.code} (${e.error})"
        e is java.io.IOException -> "Cannot reach the relay: ${e.message ?: e.javaClass.simpleName}"
        else -> "Internal error: ${e.javaClass.simpleName}"
    }

    private fun deleteRetired() {
        for (old in pairingStore.retired()) {
            try {
                RelayClient(old, http).deleteRoom()
                pairingStore.forgetRetired(old.room)
                AppLog.i("texts: old relay room deleted")
            } catch (e: Exception) {
                AppLog.w("texts: old relay room not deleted yet: ${e.javaClass.simpleName}")
            }
        }
    }

    private fun heartbeat() {
        if (!running) return
        val pairing = pairingStore.load() ?: return
        val battery = app.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
        val scale = battery?.getIntExtra(BatteryManager.EXTRA_SCALE, -1) ?: -1
        val level = battery?.getIntExtra(BatteryManager.EXTRA_LEVEL, -1) ?: -1
        val charging = (battery?.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0) ?: 0) != 0
        try {
            RelayClient(pairing, http).heartbeat(callsState(GatewayRuntime.get(app).health.value),
                if (scale > 0 && level >= 0) level * 100 / scale else 0, charging)
        } catch (e: Exception) {
            // The next change or interval sends a fresh one; a stale one is worth nothing.
            _state.update { it.copy(lastError = describe(e)) }
        }
    }

    private fun connect() {
        reconnect?.cancel(false)
        reconnect = null
        socket?.cancel()
        socket = null
        if (!running) return
        val pairing = pairingStore.load() ?: return
        _state.update { it.copy(connection = "Connecting") }
        socket = RelayClient(pairing, http).webSocket(object : WebSocketListener() {
            private fun onCurrent(webSocket: WebSocket, block: () -> Unit) {
                post { if (socket === webSocket) block() }
            }

            override fun onOpen(webSocket: WebSocket, response: Response) = onCurrent(webSocket) {
                socketDelay.reset()
                _state.update { it.copy(connection = "Connected") }
                cycle()
            }

            override fun onMessage(webSocket: WebSocket, text: String) = onCurrent(webSocket) { cycle() }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(1000, null)
                onCurrent(webSocket, ::disconnected)
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) =
                onCurrent(webSocket, ::disconnected)
        })
    }

    private fun disconnected() {
        socket?.cancel()
        socket = null
        _state.update { it.copy(connection = "Disconnected; retrying") }
        reconnect = worker.schedule({ post(::connect) }, socketDelay.next(), TimeUnit.MILLISECONDS)
    }

    private fun watchNetwork() {
        val callback = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(n: Network) {
                post {
                    retryDelay.reset()
                    socketDelay.reset()
                    connect()
                    heartbeat()
                    cycle()
                }
            }
        }
        app.getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(callback)
        network = callback
    }

    private fun watchPower() {
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(context: Context, intent: Intent) {
                post(::heartbeat)
            }
        }
        ContextCompat.registerReceiver(app, receiver, IntentFilter(Intent.ACTION_POWER_CONNECTED).apply {
            addAction(Intent.ACTION_POWER_DISCONNECTED)
        }, ContextCompat.RECEIVER_NOT_EXPORTED)
        power = receiver
    }

    /** Registered once the permission is there, which may be after start. */
    private fun watchCallLog() {
        if (!running || observer != null || !app.granted(Manifest.permission.READ_CALL_LOG)) return
        val watcher = object : ContentObserver(Handler(Looper.getMainLooper())) {
            override fun onChange(selfChange: Boolean) = kick()
        }
        app.contentResolver.registerContentObserver(CallLog.Calls.CONTENT_URI, true, watcher)
        observer = watcher
    }

    /** An account sync changes contacts many times in a row, so the list is read once things settle. */
    private fun watchContacts() {
        if (!running || contactsObserver != null || !app.granted(Manifest.permission.READ_CONTACTS)) return
        val watcher = object : ContentObserver(Handler(Looper.getMainLooper())) {
            override fun onChange(selfChange: Boolean) = post {
                if (!running) return@post
                contactsTimer?.cancel(false)
                contactsTimer = worker.schedule({ post { contactsDue = true; cycle() } }, CONTACTS_SETTLE_MS, TimeUnit.MILLISECONDS)
            }
        }
        app.contentResolver.registerContentObserver(ContactsContract.Contacts.CONTENT_URI, true, watcher)
        contactsObserver = watcher
    }

    /** Creates a room on the relay and stores its secrets; the previous room, if any, is deleted. */
    fun pair(address: String, setupCode: String) = post {
        val origin = RelayOrigin.parse(address, allowLocalHttp)
        if (origin == null) {
            _state.update { it.copy(lastError = "Enter the relay's https address, without a path.") }
            return@post
        }
        _state.update { it.copy(busy = true, lastError = "") }
        val s = GatewayRuntime.get(app).savedSettings()
        val gateway = if (s.username.isBlank()) "" else "${s.username}@${s.domain.ifBlank { s.server }}"
        val pairing = Pairing.create(origin, gateway)
        try {
            RelayClient(pairing, http).createRoom(setupCode.trim())
        } catch (e: Exception) {
            val why = when {
                e is RelayError && e.code == 403 -> "Wrong setup code."
                e is IllegalArgumentException -> "The setup code has characters that cannot be sent."
                else -> describe(e)
            }
            _state.update { it.copy(busy = false, lastError = why) }
            return@post
        }
        stop()
        pairingStore.replace(pairing)
        // Old commands belong to the old room; unsent texts and missed calls go to the new iPhone.
        store.clearCommands()
        pairingStore.callLogMarker = -1
        pairingStore.contactsMarker = ""
        AppLog.i("texts: paired with $origin")
        _state.update { it.copy(busy = false, paired = true, relay = origin, justPaired = true) }
        GatewayRuntime.get(app).setSmsBridge(true)
        start()
    }

    fun unpair() = post {
        stop()
        pairingStore.replace(null)
        store.clear()
        AppLog.i("texts: unpaired")
        _state.update { TextsState(busy = true) }
        deleteRetired()
        val left = pairingStore.retired().isNotEmpty()
        _state.update {
            TextsState(lastError = if (left) "Unpaired here. The relay could not be reached to delete the room; " +
                "it is retried when the app next runs." else "")
        }
        GatewayRuntime.get(app).setSmsBridge(false)
    }

    fun codeShown() {
        _state.update { it.copy(justPaired = false) }
    }

    companion object {
        private const val HEARTBEAT_MS = 5 * 60_000L
        private const val CONTACTS_SETTLE_MS = 15_000L
        @Volatile private var instance: SmsBridge? = null

        fun get(context: Context): SmsBridge = instance ?: synchronized(this) {
            instance ?: SmsBridge(context.applicationContext).also { instance = it }
        }
    }
}
