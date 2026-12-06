package com.parentalcontrol.child.ui.setup

import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.BatteryChargingFull
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.VerifiedUser
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.parentalcontrol.child.permissions.PermissionGrantStatus
import com.parentalcontrol.child.permissions.SettingsLaunchOutcome
import com.parentalcontrol.child.permissions.UsageSafetyPermissionId
import com.parentalcontrol.child.permissions.applicableUsageSafetyItems
import com.parentalcontrol.child.permissions.safeLaunchSettingsIntentResult
import com.parentalcontrol.child.permissions.syncPermissionsWithBackend
import com.parentalcontrol.child.storage.DeviceStorage
import com.parentalcontrol.child.ui.pairing.BrandPurple
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

@Composable
internal fun KeepaliveGuideDialog(
    onDismiss: () -> Unit,
    onOpenSettings: () -> Unit
) {
    val nonDismissible = DialogProperties(dismissOnClickOutside = false, dismissOnBackPress = false)
    Dialog(onDismissRequest = onDismiss, properties = nonDismissible) {
        Surface(shape = RoundedCornerShape(22.dp), color = Color.White, tonalElevation = 6.dp) {
            Column(
                modifier = Modifier.padding(20.dp),
                horizontalAlignment = Alignment.CenterHorizontally
            ) {
                Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                    IconButton(onClick = onDismiss, modifier = Modifier.size(28.dp)) {
                        Icon(Icons.Default.Close, contentDescription = "Close", tint = Color(0xFF64748B), modifier = Modifier.size(18.dp))
                    }
                }
                Icon(Icons.Default.BatteryChargingFull, contentDescription = null, tint = BrandPurple, modifier = Modifier.size(44.dp))
                Spacer(Modifier.height(10.dp))
                Text(
                    text = "Keepalive Settings",
                    fontWeight = FontWeight.Bold,
                    fontSize = 17.sp,
                    color = Color(0xFF0F172A)
                )
                Spacer(Modifier.height(10.dp))
                Text(
                    text = "1. Allow Child Guard to ignore battery optimizations.\n2. Enable Auto-start / Background running in system settings.\n3. Lock Child Guard in recent apps if your device supports it.",
                    fontSize = 13.sp,
                    lineHeight = 19.sp,
                    color = Color(0xFF334155)
                )
                Spacer(Modifier.height(18.dp))
                Button(
                    onClick = onOpenSettings,
                    modifier = Modifier.fillMaxWidth().height(46.dp),
                    shape = RoundedCornerShape(23.dp),
                    colors = ButtonDefaults.buttonColors(containerColor = BrandPurple)
                ) {
                    Text("Open Battery / App Settings", fontWeight = FontWeight.Bold)
                }
            }
        }
    }
}

@Composable
fun UsageSafetyScreen(
    storage: DeviceStorage,
    isFromDashboard: Boolean = false,
    onDone: () -> Unit
) {
    BackHandler(enabled = isFromDashboard) { onDone() }
    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current
    val coroutineScope = rememberCoroutineScope()
    val applicableItems = remember(context) { applicableUsageSafetyItems(context) }
    var grantedSet by remember {
        mutableStateOf(applicableItems.filter { it.isGranted(context) }.toSet())
    }
    var partialSet by remember {
        mutableStateOf(applicableItems.filter { it.grantStatus(context) == PermissionGrantStatus.PARTIAL }.toSet())
    }
    var activePerm by remember { mutableStateOf<UsageSafetyPermissionId?>(null) }
    var goEnableDialogPerm by remember { mutableStateOf<UsageSafetyPermissionId?>(null) }
    var settingsNotice by remember { mutableStateOf<String?>(null) }
    var requestStartedAtMs by remember { mutableLongStateOf(0L) }

    fun refreshGranted() {
        val updated = applicableItems.filter { it.isGranted(context) }.toSet()
        grantedSet = updated
        partialSet = applicableItems.filter { it.grantStatus(context) == PermissionGrantStatus.PARTIAL }.toSet()
        val grantedNames = updated.map { it.name }.toSet()
        val cleared = storage.skippedPermissions intersect grantedNames
        if (cleared.isNotEmpty()) {
            storage.skippedPermissions = storage.skippedPermissions - cleared
            storage.skipHistoryInitialized = true
            storage.pendingPermissionSync = true
        }
        coroutineScope.launch { syncPermissionsWithBackend(context, storage) }
    }

    LaunchedEffect(Unit) {
        if (!isFromDashboard) {
            storage.hasOpenedUsageSafety = true
        }
    }

    LaunchedEffect(grantedSet, isFromDashboard) {
        if (!isFromDashboard) {
            val allGranted = applicableItems.all { it in grantedSet }
            if (allGranted) {
                delay(350L)
                onDone()
            }
        }
    }

    DisposableEffect(lifecycleOwner) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) {
                refreshGranted()
                activePerm = null
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }

    val runtimeLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) {
        refreshGranted()
        val perm = activePerm
        activePerm = null
        if (perm != null && !perm.isGranted(context)) {
            val elapsed = System.currentTimeMillis() - requestStartedAtMs
            val key = "USAGE_${perm.name}"
            if (key in storage.deniedOncePermissions || elapsed < 350L) {
                goEnableDialogPerm = perm
            } else {
                storage.deniedOncePermissions = storage.deniedOncePermissions + key
            }
        }
    }

    fun openAppInfoFor(perm: UsageSafetyPermissionId) {
        activePerm = perm
        when (
            safeLaunchSettingsIntentResult(
                context,
                Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${context.packageName}"))
            )
        ) {
            SettingsLaunchOutcome.OPENED_REQUESTED,
            SettingsLaunchOutcome.OPENED_FALLBACK_APP_DETAILS -> Unit
            SettingsLaunchOutcome.UNAVAILABLE_ACTIVITY,
            SettingsLaunchOutcome.SECURITY_RESTRICTED -> {
                activePerm = null
                settingsNotice = "Unable to open App Info settings on this device."
            }
        }
    }

    fun onToggleClick(perm: UsageSafetyPermissionId) {
        if (perm in grantedSet) {
            val outcome = safeLaunchSettingsIntentResult(
                context,
                Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${context.packageName}"))
            )
            if (outcome == SettingsLaunchOutcome.UNAVAILABLE_ACTIVITY ||
                outcome == SettingsLaunchOutcome.SECURITY_RESTRICTED
            ) {
                settingsNotice = "Unable to open App Info settings on this device."
            }
            return
        }
        val key = "USAGE_${perm.name}"
        if (key in storage.deniedOncePermissions) {
            goEnableDialogPerm = perm
            return
        }
        activePerm = perm
        requestStartedAtMs = System.currentTimeMillis()
        runtimeLauncher.launch(perm.runtimePermissions(Build.VERSION.SDK_INT))
    }

    if (settingsNotice != null) {
        AlertDialog(
            onDismissRequest = { settingsNotice = null },
            title = { Text("Settings Navigation", fontWeight = FontWeight.Bold) },
            text = { Text(settingsNotice!!) },
            confirmButton = {
                TextButton(onClick = { settingsNotice = null }) {
                    Text("OK", color = BrandPurple)
                }
            }
        )
    }

    if (goEnableDialogPerm != null) {
        val perm = goEnableDialogPerm!!
        EnablePermissionGoDialog(
            title = "Enable ${perm.title}",
            onDismiss = { goEnableDialogPerm = null },
            onGo = {
                goEnableDialogPerm = null
                openAppInfoFor(perm)
            }
        )
    }

    @Composable
    fun safetyCard(
        title: String,
        subtitle: String,
        items: List<UsageSafetyPermissionId>
    ) {
        Surface(
            modifier = Modifier.fillMaxWidth(),
            shape = RoundedCornerShape(16.dp),
            color = Color.White,
            border = BorderStroke(1.dp, Color(0xFFF1F5F9))
        ) {
            Column(modifier = Modifier.padding(16.dp)) {
                Text(title, fontWeight = FontWeight.Bold, fontSize = 15.sp, color = Color(0xFF0F172A))
                Spacer(Modifier.height(4.dp))
                Text(subtitle, fontSize = 12.sp, lineHeight = 17.sp, color = Color(0xFF64748B))
                Spacer(Modifier.height(12.dp))
                items.forEach { item ->
                    val checked = item in grantedSet
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clickable { onToggleClick(item) }
                            .padding(vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Box(
                            modifier = Modifier
                                .size(30.dp)
                                .clip(RoundedCornerShape(8.dp))
                                .background(BrandPurple.copy(alpha = 0.12f)),
                            contentAlignment = Alignment.Center
                        ) {
                            Icon(item.icon, contentDescription = null, tint = BrandPurple, modifier = Modifier.size(18.dp))
                        }
                        Spacer(Modifier.width(12.dp))
                        Text(
                            text = if (item in partialSet) "${item.title} (Partial)" else item.title,
                            modifier = Modifier.weight(1f),
                            fontSize = 14.sp,
                            color = Color(0xFF1E293B)
                        )
                        Switch(
                            checked = checked,
                            onCheckedChange = { onToggleClick(item) },
                            colors = SwitchDefaults.colors(
                                checkedThumbColor = Color.White,
                                checkedTrackColor = BrandPurple,
                                uncheckedThumbColor = Color.White,
                                uncheckedTrackColor = Color(0xFFCBD5E1),
                                uncheckedBorderColor = Color.Transparent
                            )
                        )
                    }
                }
            }
        }
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(Color(0xFFF8FAFC))
            .systemBarsPadding()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 16.dp, vertical = 12.dp)
    ) {
        if (isFromDashboard) {
            Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                IconButton(onClick = onDone) {
                    Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "Back", tint = Color(0xFF0F172A))
                }
            }
        } else {
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                TextButton(onClick = onDone) {
                    Text("Skip", color = BrandPurple, fontSize = 15.sp, fontWeight = FontWeight.Medium)
                }
            }
        }
        Column(
            modifier = Modifier.fillMaxWidth(),
            horizontalAlignment = Alignment.CenterHorizontally
        ) {
            Box(
                modifier = Modifier
                    .size(56.dp)
                    .clip(RoundedCornerShape(16.dp))
                    .background(Color(0xFF10B981).copy(alpha = 0.15f)),
                contentAlignment = Alignment.Center
            ) {
                Icon(Icons.Default.VerifiedUser, contentDescription = null, tint = Color(0xFF10B981), modifier = Modifier.size(34.dp))
            }
            Spacer(Modifier.height(12.dp))
            Text("Usage Safety", fontWeight = FontWeight.Bold, fontSize = 20.sp, color = Color(0xFF0F172A))
        }
        Spacer(Modifier.height(10.dp))
        Text(
            text = "With the child's permission, activate more features to protect their safety.\n\nAfter activation, you must enable the same feature in the \"Child Guard for Parent\" app.",
            fontSize = 13.sp,
            lineHeight = 19.sp,
            color = Color(0xFF475569)
        )
        val callSafetyItems = listOf(
            UsageSafetyPermissionId.CALL_LOGS,
            UsageSafetyPermissionId.PHONE,
            UsageSafetyPermissionId.CONTACTS
        ).filter { it in applicableItems }
        if (callSafetyItems.isNotEmpty()) {
            Spacer(Modifier.height(16.dp))
            safetyCard(
                title = "Call Safety",
                subtitle = "After activation, you can block their calls and check the call logs of this device on the \"Child Guard for Parent\" app's notification page.",
                items = callSafetyItems
            )
        }
        val smsSafetyItems = listOf(UsageSafetyPermissionId.SMS).filter { it in applicableItems }
        if (smsSafetyItems.isNotEmpty()) {
            Spacer(Modifier.height(12.dp))
            safetyCard(
                title = "SMS Safety",
                subtitle = "After activation, you can check the SMS messages received and sent by this device on the \"Child Guard for Parent\" app's notification page.",
                items = smsSafetyItems
            )
        }
        val albumSafetyItems = listOf(UsageSafetyPermissionId.STORAGE).filter { it in applicableItems }
        if (albumSafetyItems.isNotEmpty()) {
            Spacer(Modifier.height(12.dp))
            safetyCard(
                title = "Albums Safety",
                subtitle = "After activation, if new images on this device are inappropriate, they will be detected, and you can check them on the \"Child Guard for Parent\" app's notification page.",
                items = albumSafetyItems
            )
        }
        Spacer(Modifier.height(24.dp))
    }
}
