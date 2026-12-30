package io.github.sparkcyf.voicesipagent.app

import android.Manifest
import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import android.os.PersistableBundle
import android.provider.Settings
import android.view.WindowManager
import androidx.activity.compose.LocalActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.FilterQuality
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.input.PasswordVisualTransformation
import com.google.zxing.BarcodeFormat
import com.google.zxing.qrcode.QRCodeWriter

private val SMS_PERMISSIONS = listOf(Manifest.permission.RECEIVE_SMS, Manifest.permission.SEND_SMS,
    Manifest.permission.READ_PHONE_STATE)
private val EXTRA_PERMISSIONS = listOf(Manifest.permission.READ_CONTACTS, Manifest.permission.READ_CALL_LOG)

/** The Texts tab: permissions, pairing and the bridge's state. */
@Composable
internal fun TextsScreen(bridge: SmsBridge) {
    val context = LocalContext.current
    val state by bridge.state.collectAsState()
    // Permissions can change in system settings; reread them after each request.
    var asked by remember { mutableIntStateOf(0) }
    val request = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        asked++
        bridge.kick()
    }
    val missing = remember(asked) { (SMS_PERMISSIONS + EXTRA_PERMISSIONS).filterNot(context::granted) }
    val smsGranted = missing.none { it in SMS_PERMISSIONS }
    var address by rememberSaveable { mutableStateOf("") }
    var setupCode by remember { mutableStateOf("") }
    var showCode by remember { mutableStateOf(false) }
    var confirmUnpair by remember { mutableStateOf(false) }
    var confirmRepair by remember { mutableStateOf(false) }

    // Refreshes the counts, and retries deleting a room that unpairing could not reach.
    LaunchedEffect(Unit) { bridge.kick() }

    LaunchedEffect(state.justPaired) {
        if (state.justPaired) {
            showCode = true
            setupCode = ""
            bridge.codeShown()
        }
    }

    if (missing.isNotEmpty()) Section("Permissions") {
        Check("Receive and send SMS", smsGranted, "Needed for texts; phone state picks the SIM")
        Check("Contact names (optional)", Manifest.permission.READ_CONTACTS !in missing, "Shows who wrote or called")
        Check("Missed and recent calls (optional)", Manifest.permission.READ_CALL_LOG !in missing, "Reads the call log")
        Button(onClick = { request.launch(missing.toTypedArray()) }) { Text("Allow") }
        if (asked > 0 && !smsGranted) {
            Text("If Android will not ask: open the app's settings, tap the menu at the top right, choose " +
                "\"Allow restricted settings\", then allow SMS under Permissions.",
                color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
        }
        OutlinedButton(onClick = { openAppSettings(context) }) { Text("App settings") }
    }

    Section("iPhone") {
        Check("Paired", state.paired, state.relay)
        Text("Relay: ${state.connection}")
        Text("Waiting to upload: ${state.waiting}")
        if (state.lastError.isNotEmpty()) Text("Last error: ${state.lastError}", color = MaterialTheme.colorScheme.error)
        if (state.paired) {
            OutlinedButton(onClick = { showCode = true }) { Text("Show pairing code") }
            OutlinedButton(onClick = { confirmUnpair = true }, enabled = !state.busy) { Text("Unpair") }
        }
    }

    Section(if (state.paired) "Pair a new iPhone" else "Pairing") {
        OutlinedTextField(address, { address = it }, label = { Text("Relay address (https://…)") },
            singleLine = true, modifier = Modifier.fillMaxWidth())
        OutlinedTextField(setupCode, { setupCode = it }, label = { Text("Setup code") },
            visualTransformation = PasswordVisualTransformation(), singleLine = true, modifier = Modifier.fillMaxWidth())
        Text("Save the SIP account in Settings first, so the iPhone learns which number to call for dialing.",
            style = MaterialTheme.typography.bodySmall)
        Button(
            onClick = { if (state.paired) confirmRepair = true else bridge.pair(address, setupCode) },
            enabled = smsGranted && !state.busy && address.isNotBlank() && setupCode.isNotBlank(),
        ) { Text(if (state.busy) "Working…" else "Pair iPhone") }
        Text("Keep texts flowing: set this app's battery use to Unrestricted. After a restart, unlock the phone once.",
            style = MaterialTheme.typography.bodySmall)
        OutlinedButton(onClick = { openAppSettings(context) }) { Text("Battery settings") }
    }

    if (confirmUnpair) Confirm("Unpair?",
        "The relay room is deleted. Texts and missed calls still waiting here are discarded.", "Unpair",
        { confirmUnpair = false }) {
        showCode = false
        bridge.unpair()
    }
    if (confirmRepair) Confirm("Replace the paired iPhone?",
        "A new code is created and the current iPhone stops receiving.", "Replace", { confirmRepair = false }) {
        bridge.pair(address, setupCode)
    }
    if (showCode && state.paired) PairingCode(bridge) { showCode = false }
}

@Composable
private fun Confirm(title: String, text: String, action: String, dismiss: () -> Unit, confirm: () -> Unit) {
    AlertDialog(
        onDismissRequest = dismiss,
        title = { Text(title) },
        text = { Text(text) },
        confirmButton = { TextButton(onClick = { dismiss(); confirm() }) { Text(action) } },
        dismissButton = { TextButton(onClick = dismiss) { Text("Cancel") } },
    )
}

/** The QR code and copy button. Screenshots and screen recording are blocked while it is up. */
@Composable
private fun PairingCode(bridge: SmsBridge, close: () -> Unit) {
    val context = LocalContext.current
    // Loaded from the sealed store on each display rather than kept in UI state.
    val pairing = remember(bridge.state.value.relay) { bridge.pairingStore.load() } ?: return
    val bitmap = remember(pairing.room) { qr(pairing.qrContent()) }
    val window = LocalActivity.current?.window
    DisposableEffect(window) {
        window?.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        onDispose { window?.clearFlags(WindowManager.LayoutParams.FLAG_SECURE) }
    }
    AlertDialog(
        onDismissRequest = close,
        // The dialog is its own window: it needs the flag too.
        properties = androidx.compose.ui.window.DialogProperties(
            securePolicy = androidx.compose.ui.window.SecureFlagPolicy.SecureOn),
        title = { Text("Scan with the iPhone") },
        text = {
            Image(bitmap.asImageBitmap(), contentDescription = "Pairing QR code", filterQuality = FilterQuality.None,
                modifier = Modifier.fillMaxWidth().aspectRatio(1f))
        },
        confirmButton = { TextButton(onClick = { copy(context, pairing.code()) }) { Text("Copy code") } },
        dismissButton = { TextButton(onClick = close) { Text("Done") } },
    )
}

private fun qr(content: String): Bitmap {
    val matrix = QRCodeWriter().encode(content, BarcodeFormat.QR_CODE, 0, 0)
    val pixels = IntArray(matrix.width * matrix.height) {
        if (matrix[it % matrix.width, it / matrix.width]) android.graphics.Color.BLACK else android.graphics.Color.WHITE
    }
    return Bitmap.createBitmap(pixels, matrix.width, matrix.height, Bitmap.Config.RGB_565)
}

private fun copy(context: Context, code: String) {
    val clip = ClipData.newPlainText("Call Bridge pairing code", code)
    // Keeps the code out of the clipboard preview (read by Android 13+).
    clip.description.extras = PersistableBundle().apply {
        putBoolean(
            if (android.os.Build.VERSION.SDK_INT >= 33) ClipDescription.EXTRA_IS_SENSITIVE
            else "android.content.extra.IS_SENSITIVE", true)
    }
    context.getSystemService(ClipboardManager::class.java).setPrimaryClip(clip)
}

private fun openAppSettings(context: Context) {
    runCatching {
        context.startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
            Uri.fromParts("package", context.packageName, null)))
    }
}
