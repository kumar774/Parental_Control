package com.parentalcontrol.child.ui

import android.content.Intent
import android.os.Bundle
import android.provider.Settings
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.parentalcontrol.child.BuildConfig
import com.parentalcontrol.child.network.AckOutcome
import com.parentalcontrol.child.network.AckRetryResult
import com.parentalcontrol.child.network.AssociationCheckOutcome
import com.parentalcontrol.child.network.PairAckRetryManager
import com.parentalcontrol.child.network.ChildRestClient
import com.parentalcontrol.child.permissions.hasAnyUsageSafetyPermissionGranted
import com.parentalcontrol.child.permissions.syncPermissionsWithBackend
import com.parentalcontrol.child.service.ChildMonitoringService
import com.parentalcontrol.child.service.MonitoringState
import com.parentalcontrol.child.service.MonitoringStateManager
import com.parentalcontrol.child.storage.DeviceStorage
import com.parentalcontrol.child.storage.PairingStatus
import com.parentalcontrol.child.storage.SetupStage
import com.parentalcontrol.child.ui.home.ChildHomeScreen
import com.parentalcontrol.child.ui.pairing.*
import com.parentalcontrol.child.ui.setup.*
import com.parentalcontrol.child.worker.HeartbeatWorker
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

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
                var recognizedWithoutCredentials by rememberSaveable { mutableStateOf(false) }
                var parentInactive by rememberSaveable { mutableStateOf(false) }
                var resumeIncompleteEnrollment by remember { mutableStateOf(false) }
                var step by rememberSaveable { mutableIntStateOf(if (storage.hasConsent) 2 else 0) }
                var pendingAck by remember { mutableStateOf(storage.getPendingPairAck() != null) }
                var paired by remember { mutableStateOf(storage.isPairingFinalized()) }
                var setupStage by remember { mutableStateOf(storage.setupStage) }
                var ranStartupPermissionCheck by rememberSaveable { mutableStateOf(false) }
                var ackTransientMessage by remember { mutableStateOf<String?>(null) }
                var ackManualTrigger by remember { mutableIntStateOf(0) }
                val client = remember { com.parentalcontrol.child.network.ChildRestClient.instance }

                fun recheckAssociation() {
                    pendingAck = false
                    paired = false
                    recognizedWithoutCredentials = false
                    parentInactive = false
                    startupAttempt++
                    splash = true
                }

                LaunchedEffect(Unit) {
                    MonitoringStateManager.currentState.collect { state ->
                        if (state is MonitoringState.CredentialsRevoked && paired && !splash) {
                            recheckAssociation()
                        }
                    }
                }

                val lifecycleOwner = LocalLifecycleOwner.current
                val coroutineScope = rememberCoroutineScope()
                DisposableEffect(lifecycleOwner) {
                    val observer = LifecycleEventObserver { _, event ->
                        if (event == Lifecycle.Event.ON_RESUME && !splash && storage.isPairingFinalized()) {
                            coroutineScope.launch {
                                val outcome = withContext(Dispatchers.IO) {
                                    runCatching { client.verifyAssociation(storage) }.getOrNull()
                                }
                                if (outcome is AssociationCheckOutcome.AssociationUnbound) {
                                    try {
                                        stopService(Intent(this@MainActivity, ChildMonitoringService::class.java))
                                        HeartbeatWorker.cancelPeriodic(this@MainActivity)
                                    } catch (_: Exception) {}
                                    storage.clearPairingSession()
                                    storage.setupStage = SetupStage.NOT_STARTED
                                    recheckAssociation()
                                }
                            }
                        }
                    }
                    lifecycleOwner.lifecycle.addObserver(observer)
                    onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
                }

                LaunchedEffect(Unit) {
                    PairAckRetryManager.ackCompletionFlow.collect { completion ->
                        if (storage.activeSessionId() != completion.sessionId) return@collect
                        when (completion.result) {
                            AckRetryResult.Confirmed, AckRetryResult.NonePending -> {
                                pendingAck = false
                                paired = storage.isPairingFinalized()
                                setupStage = storage.setupStage
                                ackTransientMessage = null
                            }
                            is AckRetryResult.TerminalFailure -> {
                                recheckAssociation()
                            }
                            is AckRetryResult.TransientPending -> {
                                ackTransientMessage = completion.result.message
                            }
                            is AckRetryResult.StaleDiscarded -> Unit
                        }
                    }
                }

                LaunchedEffect(startupAttempt) {
                    if (splash) {
                        startupNetworkFailure = false
                        resumeIncompleteEnrollment = false
                        recognizedWithoutCredentials = false
                        parentInactive = false
                        if (storage.getPendingPairAck() != null) {
                            when (PairAckRetryManager.retryPendingAckIfNeeded(this@MainActivity, storage)) {
                                is AckRetryResult.Confirmed, is AckRetryResult.NonePending -> {
                                    if (storage.isPairingFinalized()) {
                                        storage.setupStage = SetupStage.STARTED
                                        paired = true
                                        setupStage = SetupStage.STARTED
                                        step = 2
                                    }
                                }
                                is AckRetryResult.StaleDiscarded -> Unit
                                is AckRetryResult.TransientPending -> {
                                    pendingAck = true
                                    paired = false
                                    setupStage = SetupStage.NOT_STARTED
                                    ackTransientMessage = "Connection awaiting confirmation. Retrying in background..."
                                }
                                is AckRetryResult.TerminalFailure -> {
                                    recheckAssociation()
                                    return@LaunchedEffect
                                }
                            }
                        } else if (storage.isPairingFinalized()) {
                            if (storage.setupStage == SetupStage.NOT_STARTED) {
                                storage.setupStage = SetupStage.STARTED
                            }
                            setupStage = storage.setupStage
                            paired = true
                            val associationCheck = runCatching {
                                when (client.verifyAssociation(storage)) {
                                    is com.parentalcontrol.child.network.AssociationCheckOutcome.Associated -> Unit
                                    is com.parentalcontrol.child.network.AssociationCheckOutcome.TransientError -> {
                                        startupNetworkFailure = true
                                    }
                                    is com.parentalcontrol.child.network.AssociationCheckOutcome.AssociationUnbound -> {
                                        // Verify current hardware association before allowing fresh enrollment.
                                        storage.clearPairingSession()
                                        recheckAssociation()
                                        return@LaunchedEffect
                                    }
                                    is com.parentalcontrol.child.network.AssociationCheckOutcome.ParentInactive -> {
                                        parentInactive = true
                                        paired = false
                                    }
                                    is com.parentalcontrol.child.network.AssociationCheckOutcome.CredentialsInvalid -> {
                                        val hid = storage.getHardwareId()
                                        val wid = storage.getWidevineDeviceId()
                                        val cn = com.parentalcontrol.child.network.ChildRestClient.resolveCountryCode(this@MainActivity)
                                        when (val c = client.classifyStartupDevice(hid, countryCode = cn, widevineId = wid)) {
                                            is com.parentalcontrol.child.network.ChildStartupClassification.Connected -> {
                                                val restored = c.restored
                                                if (restored != null && restored.restored &&
                                                    !restored.deviceId.isNullOrBlank() &&
                                                    !restored.parentId.isNullOrBlank() &&
                                                    !restored.deviceToken.isNullOrBlank() &&
                                                    !restored.refreshToken.isNullOrBlank()
                                                ) {
                                                    storage.savePairingSession(
                                                        deviceId = restored.deviceId,
                                                        deviceToken = restored.deviceToken,
                                                        parentId = restored.parentId,
                                                        childName = restored.childName ?: "Child",
                                                        refreshToken = restored.refreshToken
                                                    )
                                                    storage.setupStage = SetupStage.STARTED
                                                    setupStage = SetupStage.STARTED
                                                    paired = true
                                                    recognizedWithoutCredentials = false
                                                } else {
                                                    recognizedWithoutCredentials = true
                                                    setupStage = SetupStage.STARTED
                                                    paired = false
                                                }
                                            }
                                            is com.parentalcontrol.child.network.ChildStartupClassification.ParentInactive -> {
                                                parentInactive = true
                                                paired = false
                                            }
                                            is com.parentalcontrol.child.network.ChildStartupClassification.NewDevice,
                                            is com.parentalcontrol.child.network.ChildStartupClassification.UnboundDevice -> {
                                                storage.clearPairingSession()
                                                storage.setupStage = SetupStage.NOT_STARTED
                                                setupStage = SetupStage.NOT_STARTED
                                                paired = false
                                                step = if (storage.hasConsent) 2 else 0
                                            }
                                            is com.parentalcontrol.child.network.ChildStartupClassification.IncompleteEnrollment -> {
                                                resumeIncompleteEnrollment = true
                                                paired = false
                                                setupStage = SetupStage.NOT_STARTED
                                                step = if (storage.hasConsent) 2 else 1
                                            }
                                            is com.parentalcontrol.child.network.ChildStartupClassification.NetworkFailure,
                                            is com.parentalcontrol.child.network.ChildStartupClassification.InvalidResponse -> {
                                                startupNetworkFailure = true
                                            }
                                        }
                                    }
                                }
                            }
                            if (associationCheck.isFailure) startupNetworkFailure = true
                        } else {
                            // Centralized startup association classification
                            val hid = storage.getHardwareId()
                            val wid = storage.getWidevineDeviceId()
                            val cn = com.parentalcontrol.child.network.ChildRestClient.resolveCountryCode(this@MainActivity)
                            when (val c = client.classifyStartupDevice(hid, countryCode = cn, widevineId = wid)) {
                                is com.parentalcontrol.child.network.ChildStartupClassification.Connected -> {
                                    val restored = c.restored
                                    if (restored != null && restored.restored &&
                                        !restored.deviceId.isNullOrBlank() &&
                                        !restored.parentId.isNullOrBlank() &&
                                        !restored.deviceToken.isNullOrBlank() &&
                                        !restored.refreshToken.isNullOrBlank()
                                    ) {
                                        storage.savePairingSession(
                                            deviceId = restored.deviceId,
                                            deviceToken = restored.deviceToken,
                                            parentId = restored.parentId,
                                            childName = restored.childName ?: "Child",
                                            refreshToken = restored.refreshToken
                                        )
                                        storage.setupStage = SetupStage.STARTED
                                        setupStage = SetupStage.STARTED
                                        paired = true
                                        recognizedWithoutCredentials = false
                                    } else {
                                        recognizedWithoutCredentials = true
                                        setupStage = SetupStage.STARTED
                                        paired = false
                                    }
                                }
                                is com.parentalcontrol.child.network.ChildStartupClassification.NewDevice,
                                is com.parentalcontrol.child.network.ChildStartupClassification.UnboundDevice -> {
                                    step = if (storage.hasConsent) 2 else 0
                                }
                                is com.parentalcontrol.child.network.ChildStartupClassification.IncompleteEnrollment -> {
                                    resumeIncompleteEnrollment = true
                                    step = if (storage.hasConsent) 2 else 1
                                }
                                is com.parentalcontrol.child.network.ChildStartupClassification.ParentInactive -> {
                                    parentInactive = true
                                    paired = false
                                }
                                is com.parentalcontrol.child.network.ChildStartupClassification.NetworkFailure,
                                is com.parentalcontrol.child.network.ChildStartupClassification.InvalidResponse -> {
                                    startupNetworkFailure = true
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
                                        recheckAssociation()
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
                    })
                    parentInactive -> ParentInactiveScreen(onRetry = {
                        parentInactive = false
                        startupAttempt++
                        splash = true
                    })
                    recognizedWithoutCredentials -> InitialSetupScreen(
                        storage = storage,
                        initialStage = SetupStage.STARTED,
                        allowUnauthenticatedRecognized = true,
                        onStageChanged = { newStage -> setupStage = newStage },
                        onRevoked = {
                            recheckAssociation()
                        }
                    )
                    paired && setupStage != SetupStage.NOT_STARTED && !ranStartupPermissionCheck -> {
                        InitialSetupScreen(
                            storage = storage,
                            initialStage = setupStage,
                            onStageChanged = { newStage ->
                                if (newStage != SetupStage.TEMPORARY_FAILURE) {
                                    ranStartupPermissionCheck = true
                                }
                                if (storage.setupStage == SetupStage.COMPLETED) {
                                    storage.hasCompletedBasicSetup = true
                                }
                                storage.setupStage = newStage
                                setupStage = newStage
                            },
                            onRevoked = {
                                storage.clearPairingSession()
                                recheckAssociation()
                            }
                        )
                    }
                    paired && setupStage == SetupStage.PERMISSIONS_PENDING -> {
                        PermissionChecklistScreen(
                            storage = storage,
                            onAllConfirmed = {
                                val next = if (storage.hasCompletedBasicSetup) {
                                    SetupStage.COMPLETED
                                } else {
                                    SetupStage.USAGE_SAFETY_PENDING
                                }
                                storage.setupStage = next
                                setupStage = next
                            }
                        )
                    }
                    paired && setupStage == SetupStage.USAGE_SAFETY_PENDING -> {
                        val shouldAutoSkip = remember {
                            storage.hasOpenedUsageSafety && !hasAnyUsageSafetyPermissionGranted(this@MainActivity)
                        }
                        if (shouldAutoSkip) {
                            LaunchedEffect(Unit) {
                                storage.setupStage = SetupStage.HIDE_ICON_PENDING
                                setupStage = SetupStage.HIDE_ICON_PENDING
                            }
                        } else {
                            UsageSafetyScreen(
                                storage = storage,
                                onDone = {
                                    storage.setupStage = SetupStage.HIDE_ICON_PENDING
                                    setupStage = SetupStage.HIDE_ICON_PENDING
                                }
                            )
                        }
                    }
                    paired && setupStage == SetupStage.HIDE_ICON_PENDING -> {
                        HideIconScreen(
                            storage = storage,
                            onDone = {
                                storage.setupStage = SetupStage.BASIC_COMPLETE_PENDING
                                setupStage = SetupStage.BASIC_COMPLETE_PENDING
                            }
                        )
                    }
                    paired && setupStage == SetupStage.BASIC_COMPLETE_PENDING -> {
                        BasicSettingCompleteScreen(
                            onComplete = {
                                storage.hasCompletedBasicSetup = true
                                storage.pendingSetupCompleteSync = true
                                storage.setupStage = SetupStage.COMPLETED
                                setupStage = SetupStage.COMPLETED
                                coroutineScope.launch {
                                    ChildRestClient.instance.completeBasicSetup(storage)
                                    syncPermissionsWithBackend(this@MainActivity, storage)
                                }
                            }
                        )
                    }
                    paired && setupStage == SetupStage.COMPLETED -> {
                        val session = storage.getSession()
                        var dashboardSubScreen by remember { mutableStateOf<String?>(null) }
                        when (dashboardSubScreen) {
                            "basic_permissions" -> PermissionChecklistScreen(
                                storage = storage,
                                isFromDashboard = true,
                                onAllConfirmed = { dashboardSubScreen = null }
                            )
                            "usage_safety" -> UsageSafetyScreen(
                                storage = storage,
                                isFromDashboard = true,
                                onDone = { dashboardSubScreen = null }
                            )
                            "hide_icon" -> HideIconScreen(
                                storage = storage,
                                isFromDashboard = true,
                                onDone = { dashboardSubScreen = null }
                            )
                            else -> if (session != null) {
                                ChildHomeScreen(
                                    session = session,
                                    onNavigateToBasicPermissions = { dashboardSubScreen = "basic_permissions" },
                                    onNavigateToUsageSafety = { dashboardSubScreen = "usage_safety" },
                                    onNavigateToHideIcon = { dashboardSubScreen = "hide_icon" }
                                )
                            }
                        }
                    }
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
                            onRevoked = {
                                storage.clearPairingSession()
                                recheckAssociation()
                            }
                        )
                    }
                    paired -> ChildPairingSuccessScreen {
                        storage.setupStage = SetupStage.STARTED
                        setupStage = SetupStage.STARTED
                    }
                    step == 2 && storage.hasConsent -> ConnectToParentScreen(
                        resumeIncompleteEnrollment = resumeIncompleteEnrollment,
                        onNavigateBack = { step = 1 },
                        onCredentialsStored = {
                            ackTransientMessage = null
                            val stillPending = storage.getPendingPairAck() != null
                            val isNowPaired = storage.isPaired()
                            pendingAck = stillPending
                            paired = isNowPaired
                            setupStage = storage.setupStage
                        },
                        onAlreadyConnected = {
                            recheckAssociation()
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

class WifiDisguiseActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        runCatching {
            startActivity(Intent(Settings.ACTION_WIFI_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        }
        finish()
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
private fun ParentInactiveScreen(onRetry: () -> Unit) {
    Column(Modifier.fillMaxSize().systemBarsPadding().padding(24.dp),
        horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.Center) {
        Text("Guardian account unavailable", style = MaterialTheme.typography.headlineSmall, textAlign = TextAlign.Center)
        Spacer(Modifier.height(12.dp))
        Text("This device's association is preserved, but the guardian account is currently inactive.",
            style = MaterialTheme.typography.bodyMedium, textAlign = TextAlign.Center)
        Spacer(Modifier.height(24.dp))
        Button(onClick = onRetry, modifier = Modifier.fillMaxWidth()) { Text("Check Connection") }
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
