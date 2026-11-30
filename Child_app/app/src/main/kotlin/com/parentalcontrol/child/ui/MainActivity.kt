package com.parentalcontrol.child.ui

import android.os.Bundle
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import com.parentalcontrol.child.BuildConfig
import com.parentalcontrol.child.network.AckOutcome
import com.parentalcontrol.child.network.AckRetryResult
import com.parentalcontrol.child.network.PairAckRetryManager
import com.parentalcontrol.child.storage.DeviceStorage
import com.parentalcontrol.child.storage.PairingStatus
import com.parentalcontrol.child.storage.SetupStage
import com.parentalcontrol.child.ui.pairing.*
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (BuildConfig.DEBUG) {
            window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
        } else {
            window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        }
        val storage = DeviceStorage.getInstance(applicationContext)
        setContent {
            MaterialTheme(colorScheme = lightColorScheme(primary = BrandPurple)) {
                var splash by rememberSaveable { mutableStateOf(true) }
                var startupAttempt by rememberSaveable { mutableIntStateOf(0) }
                var startupNetworkFailure by rememberSaveable { mutableStateOf(false) }
                var associationRevoked by rememberSaveable { mutableStateOf(false) }
                var step by rememberSaveable { mutableIntStateOf(if (storage.hasConsent) 2 else 0) }
                var pendingAck by remember { mutableStateOf(storage.getPendingPairAck() != null) }
                var paired by remember { mutableStateOf(storage.isPairingFinalized()) }
                var setupStage by remember { mutableStateOf(storage.setupStage) }
                var repairMessage by rememberSaveable {
                    mutableStateOf(
                        if (!storage.isPairingFinalized() && storage.getSession().status == PairingStatus.PAIRING_REQUIRES_REPAIR) {
                            "Your previous pairing session expired or was revoked. Please pair again."
                        } else null
                    )
                }
                var isRecoveryPrompt by rememberSaveable { mutableStateOf(false) }
                var recoveryDeviceName by rememberSaveable { mutableStateOf<String?>(null) }
                var recoveryError by rememberSaveable { mutableStateOf<String?>(null) }
                var isRecovering by rememberSaveable { mutableStateOf(false) }
                var ackTransientMessage by remember { mutableStateOf<String?>(null) }
                var ackManualTrigger by remember { mutableIntStateOf(0) }
                val scope = rememberCoroutineScope()
                val client = remember { com.parentalcontrol.child.network.ChildRestClient.instance }

                LaunchedEffect(Unit) {
                    PairAckRetryManager.ackCompletionFlow.collect { completion ->
                        if (storage.activeSessionId() != completion.sessionId) return@collect
                        when (val result = completion.result) {
                            AckRetryResult.Confirmed, AckRetryResult.NonePending -> {
                                pendingAck = false
                                paired = storage.isPairingFinalized()
                                setupStage = storage.setupStage
                                ackTransientMessage = null
                            }
                            is AckRetryResult.TerminalFailure -> {
                                pendingAck = false
                                paired = false
                                setupStage = SetupStage.NOT_STARTED
                                repairMessage = result.message
                                step = if (storage.hasConsent) 2 else 0
                            }
                            is AckRetryResult.TransientPending -> {
                                ackTransientMessage = result.message
                            }
                            is AckRetryResult.StaleDiscarded -> {
                                // Discard stale session ACK notification
                            }
                        }
                    }
                }

                LaunchedEffect(startupAttempt) {
                    if (splash) {
                        startupNetworkFailure = false
                        associationRevoked = false
                        val client = com.parentalcontrol.child.network.ChildRestClient.instance
                        if (storage.getPendingPairAck() != null) {
                            // Stage 1: If pending ACK exists from a previous or interrupted flow, immediately resume authenticated ACK retry
                            when (val ackResult = PairAckRetryManager.retryPendingAckIfNeeded(this@MainActivity, storage)) {
                                is AckRetryResult.Confirmed, AckRetryResult.NonePending -> {
                                    if (storage.isPairingFinalized()) {
                                        storage.setupStage = SetupStage.STARTED
                                        paired = true
                                        setupStage = SetupStage.STARTED
                                        step = 2
                                        repairMessage = null
                                    }
                                }
                                is AckRetryResult.StaleDiscarded -> {
                                    // Stale ACK from previous session discarded; retain active state
                                }
                                is AckRetryResult.TransientPending -> {
                                    pendingAck = true
                                    paired = false
                                    setupStage = SetupStage.NOT_STARTED
                                    ackTransientMessage = "Connection awaiting confirmation. Retrying in background..."
                                    repairMessage = null
                                }
                                is AckRetryResult.TerminalFailure -> {
                                    storage.clearPairingSession()
                                    storage.markPairingRequiresRepair()
                                    paired = false
                                    setupStage = SetupStage.NOT_STARTED
                                    repairMessage = ackResult.message
                                    step = if (storage.hasConsent) 2 else 0
                                }
                            }
                        } else if (storage.isPairingFinalized()) {
                            // Stage 2: Finalized pairing exists, verify association with guardian and navigate directly to setup
                            if (storage.setupStage == SetupStage.NOT_STARTED) {
                                storage.setupStage = SetupStage.STARTED
                            }
                            setupStage = storage.setupStage
                            paired = true
                            val associationCheck = runCatching {
                                val outcome = client.verifyAssociation(storage)
                                when (outcome) {
                                    is com.parentalcontrol.child.network.AssociationCheckOutcome.Associated -> Unit
                                    is com.parentalcontrol.child.network.AssociationCheckOutcome.TransientError -> {
                                        startupNetworkFailure = true
                                    }
                                    is com.parentalcontrol.child.network.AssociationCheckOutcome.RevokedOrInvalid -> {
                                        storage.markPairingRequiresRepair()
                                        storage.setupStage = SetupStage.NOT_STARTED
                                        setupStage = SetupStage.NOT_STARTED
                                        associationRevoked = true
                                        paired = false
                                    }
                                }
                            }
                            if (associationCheck.isFailure) startupNetworkFailure = true
                        } else {
                            // Stage 3: Unpaired / unfinalized device, attempt binding recovery only when no pending ACK
                            val hid = storage.getHardwareId()
                            val recognition = runCatching { client.restoreBinding(hid) }
                            if (recognition.isFailure) {
                                if (storage.hasConsent || storage.isPaired()) {
                                    startupNetworkFailure = true
                                } else {
                                    step = 0
                                }
                            }
                            recognition.getOrNull()?.let { restore ->
                                val isValidRestore = restore.restored &&
                                    !restore.deviceId.isNullOrBlank() &&
                                    !restore.parentId.isNullOrBlank() &&
                                    !restore.deviceToken.isNullOrBlank() &&
                                    !restore.refreshToken.isNullOrBlank() &&
                                    runCatching { java.util.UUID.fromString(restore.deviceId) }.isSuccess &&
                                    runCatching { java.util.UUID.fromString(restore.parentId) }.isSuccess &&
                                    (restore.sessionId.isNullOrBlank() || runCatching { java.util.UUID.fromString(restore.sessionId) }.isSuccess)

                                if (isValidRestore) {
                                    val devId = restore.deviceId ?: ""
                                    val devTok = restore.deviceToken ?: ""
                                    val parId = restore.parentId ?: ""
                                    val sessId = restore.sessionId
                                    if (!sessId.isNullOrBlank()) {
                                        storage.savePairingSessionWithPendingAck(
                                            deviceId = devId,
                                            deviceToken = devTok,
                                            parentId = parId,
                                            childName = restore.childName ?: "Child",
                                            sessionId = sessId,
                                            refreshToken = restore.refreshToken
                                        )
                                        val targetSessionId = sessId
                                        when (val outcome = client.sendSetupAck(targetSessionId, storage)) {
                                            is AckOutcome.Success, is AckOutcome.AlreadyAcknowledged -> {
                                                if (storage.clearPendingPairAckIfSessionMatches(targetSessionId)) {
                                                    storage.setupStage = SetupStage.STARTED
                                                    paired = true
                                                    setupStage = SetupStage.STARTED
                                                    step = 2
                                                    repairMessage = null
                                                }
                                            }
                                            is AckOutcome.TransientFailure -> {
                                                if (storage.isPendingAckSession(targetSessionId)) {
                                                    PairAckRetryManager.scheduleBackgroundRetry(this@MainActivity)
                                                    // Retain pending ACK screen; do not advance to completed paired state prematurely
                                                    pendingAck = true
                                                    paired = false
                                                    setupStage = SetupStage.NOT_STARTED
                                                    ackTransientMessage = "Connection awaiting confirmation. Retrying in background..."
                                                    repairMessage = null
                                                }
                                            }
                                            is AckOutcome.PermanentFailure -> {
                                                if (storage.markPairingRequiresRepairIfPendingSessionMatches(targetSessionId)) {
                                                    paired = false
                                                    setupStage = SetupStage.NOT_STARTED
                                                    repairMessage = outcome.message
                                                    step = if (storage.hasConsent) 2 else 0
                                                }
                                            }
                                        }
                                    } else {
                                        storage.savePairingSession(
                                            deviceId = devId,
                                            deviceToken = devTok,
                                            parentId = parId,
                                            childName = restore.childName ?: "Child",
                                            refreshToken = restore.refreshToken
                                        )
                                        storage.setupStage = SetupStage.STARTED
                                        paired = true
                                        setupStage = SetupStage.STARTED
                                        step = 2
                                        repairMessage = null
                                    }
                                } else if (restore.recoveryRequired) {
                                    isRecoveryPrompt = true
                                    recoveryDeviceName = restore.childName
                                    recoveryError = null
                                } else {
                                    step = if (storage.hasConsent) 2 else 0
                                }
                            }
                        }
                        delay(500)
                        splash = false
                    }
                }
                LaunchedEffect(paired, startupAttempt) {
                    if (paired && storage.isPairingFinalized() && storage.hasConsent) {
                        val client = com.parentalcontrol.child.network.ChildRestClient.instance
                        runCatching { client.recordChildConsent(storage) }
                    }
                }
                when {
                    splash -> CenteredStatus("Child Guard")
                    pendingAck -> {
                        PendingAckScreen(
                            transientMessage = ackTransientMessage,
                            onRetryNow = { ackManualTrigger++ }
                        )
                        LaunchedEffect(ackManualTrigger) {
                            while (storage.getPendingPairAck() != null) {
                                when (val res = PairAckRetryManager.retryPendingAckIfNeeded(this@MainActivity, storage)) {
                                    is AckRetryResult.NonePending, is AckRetryResult.Confirmed -> {
                                        ackTransientMessage = null
                                        paired = storage.isPairingFinalized()
                                        setupStage = storage.setupStage
                                        pendingAck = false
                                        return@LaunchedEffect
                                    }
                                    is AckRetryResult.StaleDiscarded -> {
                                        // Discard stale ACK outcome
                                    }
                                    is AckRetryResult.TerminalFailure -> {
                                        ackTransientMessage = null
                                        paired = false
                                        setupStage = SetupStage.NOT_STARTED
                                        pendingAck = false
                                        repairMessage = res.message
                                        step = if (storage.hasConsent) 2 else 0
                                        return@LaunchedEffect
                                    }
                                    is AckRetryResult.TransientPending -> {
                                        ackTransientMessage = res.message
                                        val waitMs = ((res.retryAfterSeconds ?: 6L).coerceIn(2L, 60L)) * 1000L
                                        delay(waitMs)
                                    }
                                }
                            }
                            paired = storage.isPairingFinalized()
                            setupStage = storage.setupStage
                            pendingAck = false
                        }
                    }
                    startupNetworkFailure -> StartupRetryScreen(onRetry = {
                        startupAttempt++
                        splash = true
                        repairMessage = null
                    })
                    associationRevoked -> RevokedAssociationScreen(
                        onPairAgain = {
                            storage.clearPairingSession()
                            storage.setupStage = SetupStage.NOT_STARTED
                            associationRevoked = false
                            paired = false
                            setupStage = SetupStage.NOT_STARTED
                            repairMessage = null
                            step = if (storage.hasConsent) 2 else 0
                        }
                    )
                    paired && setupStage != SetupStage.NOT_STARTED -> {
                        if (setupStage != SetupStage.COMPLETED) {
                            BackHandler {
                                storage.setupStage = SetupStage.NOT_STARTED
                                setupStage = SetupStage.NOT_STARTED
                            }
                        }
                        InitialSetupScreen(
                            storage = storage,
                            initialStage = setupStage,
                            onStageChanged = { newStage ->
                                storage.setupStage = newStage
                                setupStage = newStage
                            },
                            onRevoked = { message ->
                                storage.markPairingRequiresRepair()
                                paired = false
                                setupStage = SetupStage.NOT_STARTED
                                repairMessage = message
                                step = if (storage.hasConsent) 2 else 0
                            }
                        )
                    }
                    paired -> ChildPairingSuccessScreen {
                        storage.setupStage = SetupStage.STARTED
                        setupStage = SetupStage.STARTED
                    }
                    isRecoveryPrompt -> {
                        DeviceRecoveryScreen(
                            deviceName = recoveryDeviceName,
                            errorMessage = recoveryError,
                            isRecovering = isRecovering,
                            onAuthorize = { recoveryCode ->
                                scope.launch {
                                    isRecovering = true
                                    recoveryError = null
                                    val hid = storage.getHardwareId()
                                    val result = client.recoverDevice(hid, recoveryCode)
                                    isRecovering = false
                                    if (result.success && !result.deviceId.isNullOrBlank() && !result.deviceToken.isNullOrBlank() && !result.refreshToken.isNullOrBlank()) {
                                        storage.savePairingSession(
                                            deviceId = result.deviceId,
                                            deviceToken = result.deviceToken,
                                            parentId = result.parentId ?: "",
                                            childName = result.childName ?: "Child",
                                            refreshToken = result.refreshToken
                                        )
                                        storage.setupStage = SetupStage.STARTED
                                        setupStage = SetupStage.STARTED
                                        paired = true
                                        isRecoveryPrompt = false
                                        recoveryError = null
                                        repairMessage = null
                                    } else {
                                        recoveryError = result.message ?: "Failed to authorize recovery code."
                                    }
                                }
                            },
                            onCheckConnection = {
                                recoveryError = null
                                isRecoveryPrompt = false
                                repairMessage = null
                                startupAttempt++
                                splash = true
                            }
                        )
                    }
                    repairMessage != null -> {
                        RepairRequiredScreen(
                            message = repairMessage!!,
                            onRetry = {
                                repairMessage = null
                                isRecoveryPrompt = false
                                startupAttempt++
                                splash = true
                            },
                            onPairAgain = {
                                repairMessage = null
                                isRecoveryPrompt = false
                                step = if (storage.hasConsent) 2 else 0
                            }
                        )
                    }
                    step == 2 && storage.hasConsent -> ConnectToParentScreen(
                        onNavigateBack = { step = 1 },
                        onCredentialsStored = {
                            ackTransientMessage = null
                            val stillPending = storage.getPendingPairAck() != null
                            val isNowPaired = storage.isPaired()
                            pendingAck = stillPending
                            paired = isNowPaired
                            setupStage = storage.setupStage
                            if (!stillPending && !isNowPaired && storage.getSession().status == PairingStatus.PAIRING_REQUIRES_REPAIR) {
                                repairMessage = "Your pairing session expired or was rejected. Please pair again."
                            }
                        }
                    )
                    step == 1 -> {
                        BackHandler { step = 0 }
                        KidConsentScreen(onAgreeClick = { storage.acceptPolicy(); step = 2 }, onBack = { step = 0 })
                    }
                    else -> KidDeviceSelectScreen(onSelectKidDevice = { step = 1 })
                }
            }
        }
    }
}

@Composable
private fun CenteredStatus(title: String) {
    Column(Modifier.fillMaxSize().systemBarsPadding().padding(24.dp),
        horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.Center) {
        Text(title, style = MaterialTheme.typography.headlineSmall)
        Spacer(Modifier.height(16.dp))
        CircularProgressIndicator()
    }
}

@Composable
private fun StartupRetryScreen(onRetry: () -> Unit) {
    Column(Modifier.fillMaxSize().systemBarsPadding().padding(24.dp),
        horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.Center) {
        Text("Connection unavailable", style = MaterialTheme.typography.headlineSmall, textAlign = TextAlign.Center)
        Spacer(Modifier.height(12.dp))
        Text("Your device association is saved. Check your connection and retry.",
            style = MaterialTheme.typography.bodyMedium, textAlign = TextAlign.Center)
        Spacer(Modifier.height(24.dp))
        Button(onClick = onRetry, modifier = Modifier.fillMaxWidth()) { Text("Retry") }
    }
}

@Composable
private fun RevokedAssociationScreen(onPairAgain: () -> Unit = {}) {
    Column(Modifier.fillMaxSize().systemBarsPadding().padding(24.dp),
        horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.Center) {
        Text("Device access removed", style = MaterialTheme.typography.headlineSmall, textAlign = TextAlign.Center)
        Spacer(Modifier.height(12.dp))
        Text("The parent account removed this device. Existing device data has been kept.",
            style = MaterialTheme.typography.bodyMedium, textAlign = TextAlign.Center)
        Spacer(Modifier.height(24.dp))
        Button(onClick = onPairAgain, modifier = Modifier.fillMaxWidth()) {
            Text("Connect to Guardian")
        }
    }
}

@Composable
private fun PendingAckScreen(transientMessage: String?, onRetryNow: () -> Unit) {
    Column(
        Modifier.fillMaxSize().systemBarsPadding().padding(24.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center
    ) {
        Text("Finishing your connection…", style = MaterialTheme.typography.headlineSmall, textAlign = TextAlign.Center)
        Spacer(Modifier.height(16.dp))
        CircularProgressIndicator()
        if (!transientMessage.isNullOrBlank()) {
            Spacer(Modifier.height(16.dp))
            Text(transientMessage, style = MaterialTheme.typography.bodyMedium, textAlign = TextAlign.Center)
            Spacer(Modifier.height(12.dp))
            OutlinedButton(onClick = onRetryNow) {
                Text("Retry now")
            }
        }
    }
}

@Composable
private fun DeviceRecoveryScreen(
    deviceName: String?,
    errorMessage: String? = null,
    isRecovering: Boolean = false,
    onAuthorize: (code: String) -> Unit,
    onCheckConnection: () -> Unit
) {
    var code by rememberSaveable { mutableStateOf("") }
    Column(
        Modifier
            .fillMaxSize()
            .systemBarsPadding()
            .padding(24.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center
    ) {
        Icon(
            imageVector = Icons.Default.Lock,
            contentDescription = null,
            tint = BrandPurple,
            modifier = Modifier.size(56.dp)
        )
        Spacer(Modifier.height(16.dp))
        Text(
            text = "Device Authorization Required",
            style = MaterialTheme.typography.headlineSmall,
            fontWeight = FontWeight.Bold,
            textAlign = TextAlign.Center
        )
        Spacer(Modifier.height(12.dp))
        Text(
            text = if (!deviceName.isNullOrBlank()) {
                "This device ($deviceName) has an active association with your guardian. To reconnect, ask your parent to generate a 6-digit Recovery Code in the Parent app."
            } else {
                "This device has an active association with your guardian. To restore connection, ask your parent to generate a 6-digit Recovery Code in the Parent app."
            },
            style = MaterialTheme.typography.bodyMedium,
            textAlign = TextAlign.Center
        )
        Spacer(Modifier.height(24.dp))
        OutlinedTextField(
            value = code,
            onValueChange = { input ->
                val digits = input.filter { it.isDigit() }.take(6)
                code = digits
            },
            label = { Text("6-Digit Recovery Code") },
            placeholder = { Text("123456") },
            singleLine = true,
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
            modifier = Modifier.fillMaxWidth(),
            enabled = !isRecovering
        )
        if (!errorMessage.isNullOrBlank()) {
            Spacer(Modifier.height(8.dp))
            Text(
                text = errorMessage,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.error,
                textAlign = TextAlign.Center
            )
        }
        Spacer(Modifier.height(24.dp))
        Button(
            onClick = { if (code.length == 6) onAuthorize(code) },
            enabled = code.length == 6 && !isRecovering,
            modifier = Modifier.fillMaxWidth(),
            colors = ButtonDefaults.buttonColors(containerColor = BrandPurple)
        ) {
            if (isRecovering) {
                CircularProgressIndicator(
                    modifier = Modifier.size(20.dp),
                    strokeWidth = 2.dp,
                    color = Color.White
                )
            } else {
                Text("Authorize & Restore")
            }
        }
        Spacer(Modifier.height(12.dp))
        OutlinedButton(
            onClick = onCheckConnection,
            modifier = Modifier.fillMaxWidth(),
            enabled = !isRecovering
        ) {
            Text("Check Connection")
        }
    }
}

@Composable
private fun RepairRequiredScreen(
    message: String,
    onRetry: () -> Unit = {},
    onPairAgain: () -> Unit = {}
) {
    Column(
        Modifier.fillMaxSize().systemBarsPadding().padding(24.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center
    ) {
        Text(
            "Pairing Incomplete",
            style = MaterialTheme.typography.headlineSmall,
            textAlign = TextAlign.Center
        )
        Spacer(Modifier.height(12.dp))
        Text(message, style = MaterialTheme.typography.bodyMedium, textAlign = TextAlign.Center)
        Spacer(Modifier.height(24.dp))
        Button(onClick = onRetry, modifier = Modifier.fillMaxWidth()) {
            Text("Check Connection")
        }
        Spacer(Modifier.height(12.dp))
        OutlinedButton(onClick = onPairAgain, modifier = Modifier.fillMaxWidth()) {
            Text("Pair Again")
        }
    }
}
