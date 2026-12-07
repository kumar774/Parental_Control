package com.parentalcontrol.child.ui.setup

import android.Manifest
import android.app.admin.DevicePolicyManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.view.Gravity
import android.view.MotionEvent
import android.view.WindowManager
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.DeleteOutline
import androidx.compose.material.icons.filled.EditNote
import androidx.compose.material.icons.filled.Info
import androidx.compose.material.icons.filled.Language
import androidx.compose.material.icons.filled.LocationOn
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material.icons.filled.MoreHoriz
import androidx.compose.material.icons.filled.Security
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material.icons.filled.Warning
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.parentalcontrol.child.admin.ChildDeviceAdminReceiver
import com.parentalcontrol.child.permissions.*
import com.parentalcontrol.child.storage.DeviceStorage
import com.parentalcontrol.child.ui.pairing.BrandPurple
import com.parentalcontrol.child.ui.pairing.PermissionCheckHeroIllustration
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * Translucent floating guide activity shown over Android Accessibility Settings
 * (works without SYSTEM_ALERT_WINDOW / Display Over Other Apps).
 * Dismisses automatically on any outside touch/scroll or tap.
 */
class AccessibilityGuideActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.setBackgroundDrawable(android.graphics.drawable.ColorDrawable(android.graphics.Color.TRANSPARENT))
        window.addFlags(
            WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL or
                WindowManager.LayoutParams.FLAG_WATCH_OUTSIDE_TOUCH
        )
        val density = resources.displayMetrics.density
        val pad = (16 * density).toInt()
        val rowPadH = (12 * density).toInt()
        val rowPadV = (10 * density).toInt()

        fun pillRow(label: String, trailing: String, highlightTrailing: Boolean = false): LinearLayout =
            LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
                setPadding(rowPadH, rowPadV, rowPadH, rowPadV)
                gravity = Gravity.CENTER_VERTICAL
                background = android.graphics.drawable.GradientDrawable().apply {
                    setColor(android.graphics.Color.parseColor("#F5F3FF"))
                    cornerRadius = 10 * density
                }
                addView(TextView(this@AccessibilityGuideActivity).apply {
                    text = label
                    textSize = 13f
                    setTextColor(android.graphics.Color.parseColor("#1E293B"))
                    layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
                })
                addView(TextView(this@AccessibilityGuideActivity).apply {
                    text = trailing
                    textSize = 12f
                    if (highlightTrailing) {
                        setPadding((10 * density).toInt(), (3 * density).toInt(), (10 * density).toInt(), (3 * density).toInt())
                        setTextColor(android.graphics.Color.WHITE)
                        background = android.graphics.drawable.GradientDrawable().apply {
                            setColor(android.graphics.Color.parseColor("#6C5CE7"))
                            cornerRadius = 12 * density
                        }
                    } else {
                        setTextColor(android.graphics.Color.parseColor("#6C5CE7"))
                    }
                })
            }

        val card = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(pad, pad, pad, pad)
            background = android.graphics.drawable.GradientDrawable().apply {
                setColor(android.graphics.Color.WHITE)
                cornerRadius = 18 * density
                setStroke((1 * density).toInt(), android.graphics.Color.parseColor("#E2E8F0"))
            }
            elevation = 12 * density
            addView(TextView(this@AccessibilityGuideActivity).apply {
                text = "Step 1  Find \"Child Guard\" on this page or in Downloaded Apps or Installed Apps."
                textSize = 13f
                setTextColor(android.graphics.Color.parseColor("#0F172A"))
            })
            addView(pillRow("Child Guard", ">").apply {
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply { topMargin = (8 * density).toInt() }
            })
            addView(android.view.View(this@AccessibilityGuideActivity).apply {
                setBackgroundColor(android.graphics.Color.parseColor("#F1F5F9"))
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    (1 * density).toInt()
                ).apply {
                    topMargin = (12 * density).toInt()
                    bottomMargin = (12 * density).toInt()
                }
            })
            addView(TextView(this@AccessibilityGuideActivity).apply {
                text = "Step 2  Turn it on."
                textSize = 13f
                setPadding(0, 0, 0, (8 * density).toInt())
                setTextColor(android.graphics.Color.parseColor("#0F172A"))
            })
            addView(pillRow("Child Guard", "ON", highlightTrailing = true))
            setOnClickListener { finish() }
        }
        setContentView(card)
        window.setLayout((300 * density).toInt(), WindowManager.LayoutParams.WRAP_CONTENT)
        window.setGravity(Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL)
        window.attributes = window.attributes.apply { y = (44 * density).toInt() }
    }

    override fun onTouchEvent(event: MotionEvent?): Boolean {
        if (event?.action == MotionEvent.ACTION_OUTSIDE) {
            finish()
            return true
        }
        return super.onTouchEvent(event)
    }
}

private fun showAccessibilityFloatingGuide(context: Context) {
    Handler(Looper.getMainLooper()).postDelayed({
        runCatching {
            context.startActivity(
                Intent(context, AccessibilityGuideActivity::class.java)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            )
        }
    }, 350L)
}

@Composable
fun PermissionChecklistScreen(
    storage: DeviceStorage,
    isFromDashboard: Boolean = false,
    onAllConfirmed: () -> Unit
) {
    BackHandler(enabled = isFromDashboard) { onAllConfirmed() }
    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current
    val coroutineScope = rememberCoroutineScope()
    var audit by remember { mutableStateOf(auditChildPermissions(context, storage)) }
    var showHelpDialog by remember { mutableStateOf(false) }
    var showMoreMenu by remember { mutableStateOf(false) }
    var moreDialogType by remember { mutableStateOf<String?>(null) }
    var showAccessibilityPreDialog by remember { mutableStateOf(false) }
    var accessibilityCountdown by remember { mutableIntStateOf(5) }
    var showLocationPreDialog by remember { mutableStateOf(false) }
    var lastRequestedSpecial by remember { mutableStateOf<ChildPermissionId?>(null) }
    var watchSpecialPermission by remember { mutableStateOf<ChildPermissionId?>(null) }
    var goEnableDialogPerm by remember { mutableStateOf<ChildPermissionId?>(null) }
    var notEnabledPermission by remember { mutableStateOf<ChildPermissionId?>(null) }
    var restrictedSettingPerm by remember { mutableStateOf<ChildPermissionId?>(null) }
    var awaitingAutoStartConfirmation by remember { mutableStateOf(false) }
    var showAutoStartConfirmDialog by remember { mutableStateOf(false) }
    var settingsFallbackNotice by remember { mutableStateOf<String?>(null) }
    var autoRevokeWhitelisted by remember {
        mutableStateOf(com.parentalcontrol.child.permissions.isAutoRevokeWhitelisted(context))
    }
    val hasOemBgPopup = remember(context) {
        com.parentalcontrol.child.permissions.findOemBgPopupIntent(context) != null
    }
    val hasOemBatterySave = remember(context) {
        com.parentalcontrol.child.permissions.findOemBatterySaveIntent(context) != null
    }
    var oemBgPopupConfirmed by remember { mutableStateOf(false) }
    var oemBatterySaveConfirmed by remember { mutableStateOf(false) }
    var pendingOemExtra by remember { mutableStateOf<String?>(null) }
    var autoQueue by remember { mutableStateOf<List<ChildPermissionId>>(emptyList()) }
    var autoIndex by remember { mutableIntStateOf(-1) }
    var awaitingBgLocationInAuto by remember { mutableStateOf(false) }
    var runtimeRequestStartedAtMs by remember { mutableLongStateOf(0L) }
    var lastManualRuntimePermission by remember { mutableStateOf<ChildPermissionId?>(null) }

    LaunchedEffect(showAccessibilityPreDialog) {
        if (showAccessibilityPreDialog) {
            accessibilityCountdown = 5
            while (accessibilityCountdown > 0) {
                delay(1000L)
                accessibilityCountdown--
            }
        }
    }

    LaunchedEffect(watchSpecialPermission) {
        val target = watchSpecialPermission ?: return@LaunchedEffect
        val deadline = System.currentTimeMillis() + 120_000L
        while (watchSpecialPermission == target && System.currentTimeMillis() < deadline) {
            delay(400L)
            val updated = auditChildPermissions(context, storage)
            if (updated.isItemSatisfied(target)) {
                watchSpecialPermission = null
                lastRequestedSpecial = null
                audit = updated
                coroutineScope.launch { syncPermissionsWithBackend(context, storage) }
                val bringFront = Intent(context, com.parentalcontrol.child.ui.MainActivity::class.java).apply {
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_REORDER_TO_FRONT)
                }
                runCatching { context.startActivity(bringFront) }
                break
            }
        }
    }

    fun refreshAuditAndCheckReturn() {
        watchSpecialPermission = null
        autoRevokeWhitelisted = com.parentalcontrol.child.permissions.isAutoRevokeWhitelisted(context)
        when (pendingOemExtra) {
            "bg_popup" -> {
                oemBgPopupConfirmed = true
                pendingOemExtra = null
            }
            "battery_save" -> {
                oemBatterySaveConfirmed = true
                pendingOemExtra = null
            }
        }
        val updated = auditChildPermissions(context, storage)
        audit = updated
        coroutineScope.launch { syncPermissionsWithBackend(context, storage) }
        if (awaitingAutoStartConfirmation) {
            awaitingAutoStartConfirmation = false
            showAutoStartConfirmDialog = true
            return
        }
        val pending = lastRequestedSpecial
        if (pending != null) {
            lastRequestedSpecial = null
            if (!updated.isItemSatisfied(pending) && !isFromDashboard) {
                if ((pending == ChildPermissionId.ACCESSIBILITY || pending == ChildPermissionId.NOTIFICATIONS_ACCESS) &&
                    Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                ) {
                    restrictedSettingPerm = pending
                } else {
                    notEnabledPermission = pending
                }
            }
        }
    }

    DisposableEffect(lifecycleOwner) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) {
                refreshAuditAndCheckReturn()
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }

    val settingsLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) {
        refreshAuditAndCheckReturn()
    }

    fun openAppDetailsSettings(perm: ChildPermissionId) {
        lastRequestedSpecial = perm
        when (
            safeLaunchSettingsIntentResult(
                context,
                Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${context.packageName}"))
            ) { settingsLauncher.launch(it) }
        ) {
            SettingsLaunchOutcome.OPENED_REQUESTED,
            SettingsLaunchOutcome.OPENED_FALLBACK_APP_DETAILS -> Unit
            SettingsLaunchOutcome.UNAVAILABLE_ACTIVITY -> {
                lastRequestedSpecial = null
                settingsFallbackNotice = "Unable to open App Info settings on this device."
            }
            SettingsLaunchOutcome.SECURITY_RESTRICTED -> {
                lastRequestedSpecial = null
                settingsFallbackNotice = "Opening App Info settings was blocked by device security restrictions."
            }
        }
    }

    val runtimePermissionLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { results ->
        val updated = auditChildPermissions(context, storage)
        audit = updated
        coroutineScope.launch { syncPermissionsWithBackend(context, storage) }

        if (awaitingBgLocationInAuto) {
            awaitingBgLocationInAuto = false
            val bgGranted = Build.VERSION.SDK_INT < Build.VERSION_CODES.Q ||
                ContextCompat.checkSelfPermission(
                    context, Manifest.permission.ACCESS_BACKGROUND_LOCATION
                ) == PackageManager.PERMISSION_GRANTED
            if (autoIndex !in autoQueue.indices && !bgGranted) {
                goEnableDialogPerm = ChildPermissionId.LOCATION
                return@rememberLauncherForActivityResult
            }
            if (autoIndex in autoQueue.indices) autoIndex++
            return@rememberLauncherForActivityResult
        }

        val manualPerm = lastManualRuntimePermission
        lastManualRuntimePermission = null

        val needsBgLocation = results[Manifest.permission.ACCESS_FINE_LOCATION] == true &&
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q &&
            ContextCompat.checkSelfPermission(
                context, Manifest.permission.ACCESS_BACKGROUND_LOCATION
            ) != PackageManager.PERMISSION_GRANTED
        if (needsBgLocation) {
            awaitingBgLocationInAuto = true
            return@rememberLauncherForActivityResult
        }

        if (autoIndex !in autoQueue.indices) {
            if (manualPerm != null && !updated.isItemSatisfied(manualPerm)) {
                storage.deniedOncePermissions = storage.deniedOncePermissions + manualPerm.name
                goEnableDialogPerm = manualPerm
            }
            return@rememberLauncherForActivityResult
        }
        autoIndex++
    }

    fun launchSpecialSettings(id: ChildPermissionId, intent: Intent, watch: Boolean = false) {
        lastRequestedSpecial = id
        watchSpecialPermission = if (watch) id else null
        when (safeLaunchSettingsIntentResult(context, intent) { settingsLauncher.launch(it) }) {
            SettingsLaunchOutcome.OPENED_REQUESTED -> Unit
            SettingsLaunchOutcome.OPENED_FALLBACK_APP_DETAILS -> {
                watchSpecialPermission = null
                settingsFallbackNotice = "Direct ${id.title} settings are unavailable on this device. Opened App Info instead."
            }
            SettingsLaunchOutcome.UNAVAILABLE_ACTIVITY -> {
                lastRequestedSpecial = null
                watchSpecialPermission = null
                if (!isFromDashboard) notEnabledPermission = id
                settingsFallbackNotice = "${id.title} settings could not be opened on this device."
            }
            SettingsLaunchOutcome.SECURITY_RESTRICTED -> {
                lastRequestedSpecial = null
                watchSpecialPermission = null
                if (!isFromDashboard) notEnabledPermission = id
                settingsFallbackNotice = "Opening ${id.title} settings was restricted by the system."
            }
        }
    }

    fun launchPermissionSettings(id: ChildPermissionId) {
        when (id) {
            ChildPermissionId.ACCESSIBILITY -> {
                showAccessibilityFloatingGuide(context)
                launchSpecialSettings(id, Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS), watch = true)
            }
            ChildPermissionId.OVERLAY -> {
                launchSpecialSettings(
                    id,
                    Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:${context.packageName}")),
                    watch = true
                )
            }
            ChildPermissionId.CAMERA -> {
                if (autoIndex !in autoQueue.indices) lastManualRuntimePermission = id
                runtimeRequestStartedAtMs = System.currentTimeMillis()
                runtimePermissionLauncher.launch(arrayOf(Manifest.permission.CAMERA))
            }
            ChildPermissionId.MICROPHONE -> {
                if (autoIndex !in autoQueue.indices) lastManualRuntimePermission = id
                runtimeRequestStartedAtMs = System.currentTimeMillis()
                runtimePermissionLauncher.launch(arrayOf(Manifest.permission.RECORD_AUDIO))
            }
            ChildPermissionId.NOTIFICATIONS_ACCESS -> {
                launchSpecialSettings(id, Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS), watch = true)
            }
            ChildPermissionId.POST_NOTIFICATIONS -> {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    if (autoIndex !in autoQueue.indices) lastManualRuntimePermission = id
                    runtimeRequestStartedAtMs = System.currentTimeMillis()
                    runtimePermissionLauncher.launch(arrayOf(Manifest.permission.POST_NOTIFICATIONS))
                }
            }
            ChildPermissionId.LOCATION -> {
                if (autoIndex !in autoQueue.indices) lastManualRuntimePermission = id
                val hasFine = ContextCompat.checkSelfPermission(
                    context, Manifest.permission.ACCESS_FINE_LOCATION
                ) == PackageManager.PERMISSION_GRANTED
                runtimeRequestStartedAtMs = System.currentTimeMillis()
                if (!hasFine) {
                    runtimePermissionLauncher.launch(
                        arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION)
                    )
                } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    runtimePermissionLauncher.launch(arrayOf(Manifest.permission.ACCESS_BACKGROUND_LOCATION))
                }
            }
            ChildPermissionId.ACTIVITY_RECOGNITION ->
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    if (autoIndex !in autoQueue.indices) lastManualRuntimePermission = id
                    runtimeRequestStartedAtMs = System.currentTimeMillis()
                    runtimePermissionLauncher.launch(arrayOf(Manifest.permission.ACTIVITY_RECOGNITION))
                }
            ChildPermissionId.BATTERY_OPTIMIZATION -> {
                launchSpecialSettings(
                    id,
                    Intent(
                        Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                        Uri.parse("package:${context.packageName}")
                    )
                )
            }
            ChildPermissionId.AUTO_START -> {
                when (openOemAutoStartSettingsResult(context)) {
                    SettingsLaunchOutcome.OPENED_REQUESTED,
                    SettingsLaunchOutcome.OPENED_FALLBACK_APP_DETAILS -> {
                        awaitingAutoStartConfirmation = true
                    }
                    SettingsLaunchOutcome.UNAVAILABLE_ACTIVITY,
                    SettingsLaunchOutcome.SECURITY_RESTRICTED -> {
                        awaitingAutoStartConfirmation = false
                        if (!isFromDashboard) {
                            notEnabledPermission = ChildPermissionId.AUTO_START
                        }
                        settingsFallbackNotice = "Auto-Start settings could not be opened on this device."
                    }
                }
            }
            ChildPermissionId.DEVICE_ADMIN -> {
                val intent = Intent(DevicePolicyManager.ACTION_ADD_DEVICE_ADMIN).apply {
                    putExtra(
                        DevicePolicyManager.EXTRA_DEVICE_ADMIN,
                        ComponentName(context, ChildDeviceAdminReceiver::class.java)
                    )
                    putExtra(
                        DevicePolicyManager.EXTRA_ADD_EXPLANATION,
                        "Protects Child Guard from unauthorized removal."
                    )
                }
                launchSpecialSettings(id, intent)
            }
            ChildPermissionId.USAGE_ACCESS -> {
                launchSpecialSettings(id, Intent(Settings.ACTION_USAGE_ACCESS_SETTINGS))
            }
        }
    }

    fun triggerPermission(id: ChildPermissionId) {
        val isAuto = autoIndex in autoQueue.indices && autoQueue[autoIndex] == id
        if (!isAuto && id.name in storage.deniedOncePermissions && id != ChildPermissionId.LOCATION) {
            goEnableDialogPerm = id
            return
        }
        when (id) {
            ChildPermissionId.ACCESSIBILITY -> if (isFromDashboard) launchPermissionSettings(id) else showAccessibilityPreDialog = true
            ChildPermissionId.LOCATION -> showLocationPreDialog = true
            else -> launchPermissionSettings(id)
        }
    }

    LaunchedEffect(awaitingBgLocationInAuto) {
        if (awaitingBgLocationInAuto && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            runtimeRequestStartedAtMs = System.currentTimeMillis()
            runtimePermissionLauncher.launch(arrayOf(Manifest.permission.ACCESS_BACKGROUND_LOCATION))
        }
    }

    LaunchedEffect(Unit) {
        if (!isFromDashboard && !storage.hasRunAutoPrompts) {
            storage.hasRunAutoPrompts = true
            // Fresh install / clear-data onboarding must audit actual OS grants rather than hiding
            // permissions from a stale server skip history, and must not skip post-checklist setup.
            if (!storage.hasOpenedUsageSafety) {
                storage.hasCompletedBasicSetup = false
            }
            if (storage.skippedPermissions.isNotEmpty() || !storage.skipHistoryInitialized) {
                storage.skippedPermissions = emptySet()
                storage.skipHistoryInitialized = true
                storage.pendingPermissionSync = true
                audit = auditChildPermissions(context, storage)
                coroutineScope.launch { syncPermissionsWithBackend(context, storage) }
            }
            val queue = buildAutoPromptQueue(audit)
            if (queue.isNotEmpty()) {
                delay(300L)
                autoQueue = queue
                autoIndex = 0
            }
        }
    }

    LaunchedEffect(autoIndex, autoQueue) {
        if (autoIndex in autoQueue.indices) {
            triggerPermission(autoQueue[autoIndex])
        }
    }

    LaunchedEffect(audit.allRequiredHandled, isFromDashboard) {
        if (!isFromDashboard && audit.allRequiredHandled) {
            delay(350L)
            onAllConfirmed()
        }
    }

    if (settingsFallbackNotice != null) {
        AlertDialog(
            onDismissRequest = { settingsFallbackNotice = null },
            title = { Text("Settings Navigation", fontWeight = FontWeight.Bold) },
            text = { Text(settingsFallbackNotice!!) },
            confirmButton = {
                TextButton(onClick = { settingsFallbackNotice = null }) {
                    Text("OK", color = BrandPurple)
                }
            }
        )
    }

    val nonDismissible = DialogProperties(dismissOnClickOutside = false, dismissOnBackPress = false)

    if (showAutoStartConfirmDialog) {
        Dialog(onDismissRequest = { showAutoStartConfirmDialog = false }, properties = nonDismissible) {
            Surface(shape = RoundedCornerShape(22.dp), color = Color.White, tonalElevation = 6.dp) {
                Column(modifier = Modifier.padding(22.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                    Text(
                        text = "Auto-Start Settings",
                        fontWeight = FontWeight.Bold,
                        fontSize = 17.sp,
                        color = Color(0xFF0F172A)
                    )
                    Spacer(Modifier.height(10.dp))
                    Text(
                        text = "Did you enable Auto-Start / Background startup for Child Guard in system settings?",
                        fontSize = 13.sp,
                        lineHeight = 19.sp,
                        color = Color(0xFF334155),
                        textAlign = TextAlign.Center
                    )
                    Spacer(Modifier.height(18.dp))
                    Button(
                        onClick = {
                            showAutoStartConfirmDialog = false
                            storage.isAutoStartConfirmed = true
                            storage.pendingPermissionSync = true
                            audit = auditChildPermissions(context, storage)
                            coroutineScope.launch { syncPermissionsWithBackend(context, storage) }
                        },
                        modifier = Modifier.fillMaxWidth().height(46.dp),
                        shape = RoundedCornerShape(23.dp),
                        colors = ButtonDefaults.buttonColors(containerColor = BrandPurple)
                    ) {
                        Text("Yes, Enabled", fontWeight = FontWeight.Bold)
                    }
                    Spacer(Modifier.height(8.dp))
                    OutlinedButton(
                        onClick = {
                            showAutoStartConfirmDialog = false
                            audit = auditChildPermissions(context, storage)
                        },
                        modifier = Modifier.fillMaxWidth().height(44.dp),
                        shape = RoundedCornerShape(22.dp),
                        border = BorderStroke(1.dp, BrandPurple)
                    ) {
                        Text("Not yet", color = BrandPurple)
                    }
                }
            }
        }
    }

    if (showAccessibilityPreDialog) {
        Dialog(
            onDismissRequest = { showAccessibilityPreDialog = false },
            properties = nonDismissible
        ) {
            Surface(shape = RoundedCornerShape(22.dp), color = Color.White, tonalElevation = 6.dp) {
                Column(
                    modifier = Modifier.padding(22.dp),
                    horizontalAlignment = Alignment.CenterHorizontally
                ) {
                    Text(
                        text = "Enable Accessibility Permissions",
                        fontWeight = FontWeight.Bold,
                        fontSize = 17.sp,
                        color = Color(0xFF0F172A),
                        textAlign = TextAlign.Center
                    )
                    Spacer(Modifier.height(14.dp))
                    Text(
                        text = "Several steps need to be completed to enable accessibility permissions. Follow the step-by-step guide on the next screen to enable it on this device.",
                        fontSize = 13.sp,
                        lineHeight = 19.sp,
                        color = Color(0xFF334155)
                    )
                    Spacer(Modifier.height(12.dp))
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.Top
                    ) {
                        Icon(
                            imageVector = Icons.Default.Info,
                            contentDescription = null,
                            tint = BrandPurple,
                            modifier = Modifier.size(16.dp).padding(top = 2.dp)
                        )
                        Spacer(Modifier.width(6.dp))
                        Text(
                            text = "Tip: Find \"Child Guard\" under Installed / Downloaded Apps and turn the service on.",
                            fontSize = 12.sp,
                            lineHeight = 17.sp,
                            color = Color(0xFF64748B)
                        )
                    }
                    Spacer(Modifier.height(18.dp))
                    Button(
                        onClick = {
                            showAccessibilityPreDialog = false
                            launchPermissionSettings(ChildPermissionId.ACCESSIBILITY)
                        },
                        enabled = accessibilityCountdown == 0,
                        modifier = Modifier.fillMaxWidth().height(46.dp),
                        shape = RoundedCornerShape(23.dp),
                        colors = ButtonDefaults.buttonColors(
                            containerColor = BrandPurple,
                            disabledContainerColor = BrandPurple.copy(alpha = 0.4f),
                            disabledContentColor = Color.White
                        )
                    ) {
                        Text(
                            text = if (accessibilityCountdown > 0) "Got it (${accessibilityCountdown}s)" else "Got it",
                            fontWeight = FontWeight.Bold
                        )
                    }
                }
            }
        }
    }

    if (showLocationPreDialog) {
        LocationGuideDialog(
            onDismiss = {
                showLocationPreDialog = false
                if (autoIndex in autoQueue.indices && autoQueue[autoIndex] == ChildPermissionId.LOCATION) {
                    autoIndex++
                }
            },
            onConfirm = {
                showLocationPreDialog = false
                launchPermissionSettings(ChildPermissionId.LOCATION)
            }
        )
    }

    if (goEnableDialogPerm != null) {
        val perm = goEnableDialogPerm!!
        EnablePermissionGoDialog(
            title = "Enable ${perm.title}",
            onDismiss = {
                goEnableDialogPerm = null
                if (!isFromDashboard) notEnabledPermission = perm
            },
            onGo = {
                goEnableDialogPerm = null
                openAppDetailsSettings(perm)
            }
        )
    }

    if (notEnabledPermission != null) {
        val perm = notEnabledPermission!!
        PermissionNotEnabledDialog(
            onDismiss = { notEnabledPermission = null },
            onContinue = {
                notEnabledPermission = null
                if (perm in setOf(
                        ChildPermissionId.CAMERA,
                        ChildPermissionId.MICROPHONE,
                        ChildPermissionId.ACTIVITY_RECOGNITION,
                        ChildPermissionId.LOCATION
                    )
                ) {
                    goEnableDialogPerm = perm
                } else {
                    launchPermissionSettings(perm)
                }
            },
            onNotNow = {
                notEnabledPermission = null
                storage.skippedPermissions = storage.skippedPermissions + perm.name
                storage.skipHistoryInitialized = true
                storage.pendingPermissionSync = true
                audit = auditChildPermissions(context, storage)
                coroutineScope.launch { syncPermissionsWithBackend(context, storage) }
            }
        )
    }

    if (showHelpDialog || restrictedSettingPerm != null) {
        val perm = restrictedSettingPerm
        Dialog(
            onDismissRequest = {
                restrictedSettingPerm = null
                showHelpDialog = false
                if (perm != null && !isFromDashboard) notEnabledPermission = perm
            },
            properties = nonDismissible
        ) {
            Surface(shape = RoundedCornerShape(22.dp), color = Color.White, tonalElevation = 6.dp) {
                Column(
                    modifier = Modifier.padding(20.dp),
                    horizontalAlignment = Alignment.CenterHorizontally
                ) {
                    Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                        IconButton(
                            onClick = {
                                restrictedSettingPerm = null
                                showHelpDialog = false
                                if (perm != null && !isFromDashboard) notEnabledPermission = perm
                            },
                            modifier = Modifier.size(28.dp)
                        ) {
                            Icon(Icons.Default.Close, contentDescription = "Close", tint = Color(0xFF64748B), modifier = Modifier.size(18.dp))
                        }
                    }
                    Text(
                        text = "Devices running Android 13 or later may encounter a \"Restricted settings\" pop-up when granting permission.\nYou need to cancel the restriction and then grant the permission.",
                        fontSize = 13.sp,
                        lineHeight = 19.sp,
                        color = Color(0xFF0F172A)
                    )
                    Spacer(Modifier.height(14.dp))
                    Surface(
                        modifier = Modifier.fillMaxWidth(),
                        shape = RoundedCornerShape(14.dp),
                        color = Color.White,
                        shadowElevation = 4.dp,
                        border = BorderStroke(1.dp, Color(0xFFE2E8F0))
                    ) {
                        Column(
                            modifier = Modifier.padding(14.dp),
                            horizontalAlignment = Alignment.CenterHorizontally
                        ) {
                            Icon(Icons.Default.Lock, contentDescription = null, tint = Color(0xFF475569), modifier = Modifier.size(20.dp))
                            Spacer(Modifier.height(6.dp))
                            Text("Restricted setting", fontWeight = FontWeight.SemiBold, fontSize = 14.sp, color = Color(0xFF0F172A))
                            Spacer(Modifier.height(4.dp))
                            Text(
                                "For your security, this setting is currently unavailable.",
                                fontSize = 11.sp,
                                color = Color(0xFF64748B),
                                textAlign = TextAlign.Center
                            )
                            Spacer(Modifier.height(10.dp))
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.SpaceBetween
                            ) {
                                Text("Learn more", fontSize = 11.sp, color = Color(0xFF475569), fontWeight = FontWeight.Medium)
                                Text("OK", fontSize = 11.sp, color = Color(0xFF475569), fontWeight = FontWeight.Medium)
                            }
                        }
                    }
                    Spacer(Modifier.height(18.dp))
                    Button(
                        onClick = {
                            restrictedSettingPerm = null
                            showHelpDialog = false
                            context.startActivity(
                                Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${context.packageName}"))
                                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                            )
                        },
                        modifier = Modifier.fillMaxWidth().height(46.dp),
                        shape = RoundedCornerShape(23.dp),
                        colors = ButtonDefaults.buttonColors(containerColor = BrandPurple)
                    ) {
                        Text("How to solve it?", fontWeight = FontWeight.Bold)
                    }
                    Spacer(Modifier.height(10.dp))
                    OutlinedButton(
                        onClick = {
                            restrictedSettingPerm = null
                            showHelpDialog = false
                            if (perm != null) launchPermissionSettings(perm)
                        },
                        modifier = Modifier.fillMaxWidth().height(44.dp),
                        shape = RoundedCornerShape(22.dp),
                        border = BorderStroke(1.dp, BrandPurple)
                    ) {
                        Text("The restriction has been lifted", color = BrandPurple, fontSize = 13.sp)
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
    ) {
        if (isFromDashboard) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(Color.White)
                    .padding(horizontal = 8.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                IconButton(onClick = onAllConfirmed) {
                    Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "Back", tint = Color(0xFF0F172A))
                }
                Text(
                    text = "Basic permissions",
                    fontWeight = FontWeight.Bold,
                    fontSize = 18.sp,
                    color = Color(0xFF0F172A)
                )
            }
            HorizontalDivider(color = Color(0xFFE2E8F0))
        } else {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 12.dp, vertical = 4.dp),
                horizontalArrangement = Arrangement.End
            ) {
                Box {
                    IconButton(onClick = { showMoreMenu = true }) {
                        Icon(Icons.Default.MoreHoriz, contentDescription = "More", tint = BrandPurple)
                    }
                    DropdownMenu(
                        expanded = showMoreMenu,
                        onDismissRequest = { showMoreMenu = false },
                        containerColor = Color.White,
                        shape = RoundedCornerShape(16.dp)
                    ) {
                        DropdownMenuItem(
                            text = { Text("Language", color = Color(0xFF0F172A)) },
                            leadingIcon = { Icon(Icons.Default.Language, contentDescription = null, tint = BrandPurple) },
                            onClick = { showMoreMenu = false; moreDialogType = "Language" }
                        )
                        DropdownMenuItem(
                            text = { Text("About", color = Color(0xFF0F172A)) },
                            leadingIcon = { Icon(Icons.Default.Info, contentDescription = null, tint = Color(0xFF334155)) },
                            onClick = { showMoreMenu = false; moreDialogType = "About" }
                        )
                        DropdownMenuItem(
                            text = { Text("Feedback", color = Color(0xFF0F172A)) },
                            leadingIcon = { Icon(Icons.Default.EditNote, contentDescription = null, tint = Color(0xFF334155)) },
                            onClick = { showMoreMenu = false; moreDialogType = "Feedback" }
                        )
                        DropdownMenuItem(
                            text = { Text("Uninstall", color = Color(0xFF0F172A)) },
                            leadingIcon = { Icon(Icons.Default.DeleteOutline, contentDescription = null, tint = Color(0xFF334155)) },
                            onClick = { showMoreMenu = false; moreDialogType = "Uninstall" }
                        )
                    }
                }
            }
        }

        if (moreDialogType != null) {
            val activeMenu = moreDialogType!!
            var feedbackText by remember { mutableStateOf("") }
            Dialog(onDismissRequest = { moreDialogType = null }, properties = nonDismissible) {
                Surface(shape = RoundedCornerShape(22.dp), color = Color.White, tonalElevation = 6.dp) {
                    Column(modifier = Modifier.padding(20.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                        Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                            IconButton(onClick = { moreDialogType = null }, modifier = Modifier.size(28.dp)) {
                                Icon(Icons.Default.Close, contentDescription = "Close", tint = Color(0xFF64748B), modifier = Modifier.size(18.dp))
                            }
                        }
                        Text(activeMenu, fontWeight = FontWeight.Bold, fontSize = 17.sp, color = Color(0xFF0F172A))
                        Spacer(Modifier.height(10.dp))
                        when (activeMenu) {
                            "Language" -> {
                                Text(
                                    "Current language: ${java.util.Locale.getDefault().displayLanguage}. You can change the app language in Android System Settings.",
                                    fontSize = 13.sp,
                                    color = Color(0xFF475569),
                                    textAlign = TextAlign.Center
                                )
                                Spacer(Modifier.height(16.dp))
                                Button(
                                    onClick = {
                                        moreDialogType = null
                                        runCatching {
                                            context.startActivity(
                                                Intent(Settings.ACTION_LOCALE_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                                            )
                                        }
                                    },
                                    modifier = Modifier.fillMaxWidth().height(44.dp),
                                    shape = RoundedCornerShape(22.dp),
                                    colors = ButtonDefaults.buttonColors(containerColor = BrandPurple)
                                ) { Text("Open Language Settings", fontWeight = FontWeight.Bold) }
                            }
                            "About" -> {
                                Text(
                                    "Child Guard (${com.parentalcontrol.child.BuildConfig.VERSION_NAME})\nDevice: ${Build.MANUFACTURER} ${Build.MODEL} (Android ${Build.VERSION.RELEASE})",
                                    fontSize = 13.sp,
                                    lineHeight = 20.sp,
                                    color = Color(0xFF475569),
                                    textAlign = TextAlign.Center
                                )
                                Spacer(Modifier.height(16.dp))
                                Button(
                                    onClick = { moreDialogType = null },
                                    modifier = Modifier.fillMaxWidth().height(44.dp),
                                    shape = RoundedCornerShape(22.dp),
                                    colors = ButtonDefaults.buttonColors(containerColor = BrandPurple)
                                ) { Text("OK", fontWeight = FontWeight.Bold) }
                            }
                            "Feedback" -> {
                                OutlinedTextField(
                                    value = feedbackText,
                                    onValueChange = { feedbackText = it },
                                    placeholder = { Text("Describe any issue or feedback...") },
                                    modifier = Modifier.fillMaxWidth(),
                                    minLines = 3
                                )
                                Spacer(Modifier.height(14.dp))
                                Button(
                                    onClick = {
                                        moreDialogType = null
                                        android.widget.Toast.makeText(context, "Thank you for your feedback.", android.widget.Toast.LENGTH_SHORT).show()
                                    },
                                    enabled = feedbackText.isNotBlank(),
                                    modifier = Modifier.fillMaxWidth().height(44.dp),
                                    shape = RoundedCornerShape(22.dp),
                                    colors = ButtonDefaults.buttonColors(containerColor = BrandPurple)
                                ) { Text("Submit", fontWeight = FontWeight.Bold) }
                            }
                            "Uninstall" -> {
                                Text(
                                    "Uninstalling Child Guard will stop parental protection on this device. Device Admin (if active) will be removed first.",
                                    fontSize = 13.sp,
                                    color = Color(0xFF475569),
                                    textAlign = TextAlign.Center
                                )
                                Spacer(Modifier.height(16.dp))
                                Button(
                                    onClick = {
                                        moreDialogType = null
                                        val dpm = context.getSystemService(Context.DEVICE_POLICY_SERVICE) as? DevicePolicyManager
                                        val admin = ComponentName(context, ChildDeviceAdminReceiver::class.java)
                                        if (dpm?.isAdminActive(admin) == true) {
                                            runCatching { dpm.removeActiveAdmin(admin) }
                                        }
                                        context.startActivity(
                                            Intent(Intent.ACTION_DELETE, Uri.parse("package:${context.packageName}"))
                                                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                                        )
                                    },
                                    modifier = Modifier.fillMaxWidth().height(44.dp),
                                    shape = RoundedCornerShape(22.dp),
                                    colors = ButtonDefaults.buttonColors(containerColor = Color(0xFFEF4444))
                                ) { Text("Uninstall App", fontWeight = FontWeight.Bold) }
                            }
                        }
                    }
                }
            }
        }

        Column(
            modifier = Modifier
                .weight(1f)
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp),
            horizontalAlignment = Alignment.CenterHorizontally
        ) {
            if (!isFromDashboard) {
                PermissionCheckHeroIllustration()
            }
            Spacer(Modifier.height(16.dp))
            Text(
                text = "To enable the following features of Child Guard to function correctly, please grant all the required permissions.",
                color = Color(0xFF1E293B),
                fontSize = 14.sp,
                lineHeight = 20.sp
            )
            Spacer(Modifier.height(16.dp))

            var hasAnyPendingCard = false
            PERMISSION_GROUPS.forEach { group ->
                val visibleGroupItems = filterChecklistGroupItems(group, audit, isFromDashboard)
                val showAutoRevokeRow = group.title == "Keep running in the background" &&
                    Build.VERSION.SDK_INT >= Build.VERSION_CODES.R &&
                    !autoRevokeWhitelisted
                val showOemBgPopupRow = group.title == "Usage Limits" &&
                    hasOemBgPopup &&
                    !oemBgPopupConfirmed
                val showOemBatterySaveRow = group.title == "Keep running in the background" &&
                    hasOemBatterySave &&
                    !oemBatterySaveConfirmed
                if (visibleGroupItems.isNotEmpty() || showAutoRevokeRow || showOemBgPopupRow || showOemBatterySaveRow) {
                    hasAnyPendingCard = true
                    Card(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(bottom = 14.dp),
                        shape = RoundedCornerShape(16.dp),
                        colors = CardDefaults.cardColors(containerColor = Color.White),
                        border = BorderStroke(1.dp, Color(0xFFE2E8F0))
                    ) {
                        Column(modifier = Modifier.padding(16.dp)) {
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Icon(
                                    imageVector = group.icon,
                                    contentDescription = null,
                                    tint = BrandPurple,
                                    modifier = Modifier.size(20.dp)
                                )
                                Spacer(Modifier.width(8.dp))
                                Text(
                                    text = group.title,
                                    fontWeight = FontWeight.Bold,
                                    fontSize = 15.sp,
                                    color = Color(0xFF0F172A)
                                )
                            }
                            Spacer(Modifier.height(6.dp))
                            Text(
                                text = group.description,
                                fontSize = 12.sp,
                                lineHeight = 17.sp,
                                color = Color(0xFF64748B)
                            )
                            Spacer(Modifier.height(8.dp))
                            HorizontalDivider(color = Color(0xFFF1F5F9))

                            visibleGroupItems.forEach { item ->
                                val isUnknownAutoStart = item == ChildPermissionId.AUTO_START &&
                                    audit.autoStartStatus == AutoStartStatus.UNKNOWN
                                val isUnavailable = item !in audit.visibleItems && !isUnknownAutoStart
                                val isGranted = !isUnavailable && !isUnknownAutoStart && audit.isItemSatisfied(item)
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .clickable(enabled = !isGranted) {
                                            if (isUnavailable) {
                                                settingsFallbackNotice = "Usage Access will be enabled when screen-time limits are activated."
                                            } else {
                                                triggerPermission(item)
                                            }
                                        }
                                        .padding(vertical = 10.dp),
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                    verticalAlignment = Alignment.CenterVertically
                                ) {
                                    Column(modifier = Modifier.weight(1f)) {
                                        Text(
                                            text = item.title,
                                            fontSize = 14.sp,
                                            color = if (isUnavailable) Color(0xFF64748B) else Color(0xFF1E293B)
                                        )
                                        if (isUnavailable) {
                                            Text(
                                                text = "Not yet active",
                                                fontSize = 12.sp,
                                                color = Color(0xFF94A3B8)
                                            )
                                        } else if (isUnknownAutoStart) {
                                            Text(
                                                text = "Unknown / Unverified — check device settings",
                                                fontSize = 12.sp,
                                                color = Color(0xFF64748B)
                                            )
                                        }
                                    }
                                    Switch(
                                        checked = isGranted,
                                        enabled = !isUnavailable,
                                        onCheckedChange = if (isUnavailable) {
                                            null
                                        } else {
                                            { if (!isGranted) triggerPermission(item) }
                                        },
                                        colors = SwitchDefaults.colors(
                                            checkedThumbColor = Color.White,
                                            checkedTrackColor = BrandPurple
                                        )
                                    )
                                }
                            }
                            if (showOemBgPopupRow) {
                                ChecklistExtraToggleRow(
                                    title = "Allow pop-ups in the background",
                                    onClick = {
                                        val intent = com.parentalcontrol.child.permissions.findOemBgPopupIntent(context)
                                        if (intent != null) {
                                            pendingOemExtra = "bg_popup"
                                            com.parentalcontrol.child.permissions.safeLaunchSettingsIntentResult(context, intent)
                                        }
                                    }
                                )
                            }
                            if (showOemBatterySaveRow) {
                                ChecklistExtraToggleRow(
                                    title = "Disable power-saving mode",
                                    onClick = {
                                        val intent = com.parentalcontrol.child.permissions.findOemBatterySaveIntent(context)
                                        if (intent != null) {
                                            pendingOemExtra = "battery_save"
                                            com.parentalcontrol.child.permissions.safeLaunchSettingsIntentResult(context, intent)
                                        }
                                    }
                                )
                            }
                            if (showAutoRevokeRow) {
                                ChecklistExtraToggleRow(
                                    title = "Keep Permissions On When in No Use",
                                    onClick = {
                                        com.parentalcontrol.child.permissions.openAutoRevokeSettingsResult(context)
                                    }
                                )
                            }
                        }
                    }
                }
            }
            if (isFromDashboard && !hasAnyPendingCard) {
                Card(
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(16.dp),
                    colors = CardDefaults.cardColors(containerColor = Color.White),
                    border = BorderStroke(1.dp, Color(0xFFE2E8F0))
                ) {
                    Column(
                        modifier = Modifier.fillMaxWidth().padding(24.dp),
                        horizontalAlignment = Alignment.CenterHorizontally
                    ) {
                        Icon(Icons.Default.CheckCircle, contentDescription = null, tint = Color(0xFF10B981), modifier = Modifier.size(44.dp))
                        Spacer(Modifier.height(10.dp))
                        Text("All basic permissions are enabled", fontWeight = FontWeight.Bold, fontSize = 15.sp, color = Color(0xFF0F172A))
                    }
                }
            }
            Spacer(Modifier.height(8.dp))
        }

        if (!isFromDashboard) {
            Surface(color = Color.White, shadowElevation = 4.dp) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 20.dp, vertical = 14.dp)
                ) {
                    Button(
                        onClick = onAllConfirmed,
                        enabled = audit.allRequiredHandled,
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(50.dp),
                        shape = RoundedCornerShape(25.dp),
                        colors = ButtonDefaults.buttonColors(
                            containerColor = BrandPurple,
                            disabledContainerColor = BrandPurple.copy(alpha = 0.35f),
                            disabledContentColor = Color.White.copy(alpha = 0.85f)
                        )
                    ) {
                        Text("Confirm all permissions", fontSize = 15.sp, fontWeight = FontWeight.Bold)
                    }
                }
            }
        }
    }
}

@Composable
private fun LocationGuideDialog(onDismiss: () -> Unit, onConfirm: () -> Unit) {
    val highlightAmber = Color(0xFFF59E0B)
    val badgeGreen = Color(0xFF22C55E)
    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(dismissOnClickOutside = false, dismissOnBackPress = false)
    ) {
        Surface(shape = RoundedCornerShape(22.dp), color = Color.White, tonalElevation = 6.dp) {
            Column(
                modifier = Modifier.padding(20.dp),
                horizontalAlignment = Alignment.CenterHorizontally
            ) {
                Text(
                    text = "In order to track this device at any time, please click options except for \"Deny\", then click \"Allow all the time\". Or you can go to \"Settings-Permissions-Location\" and turn on \"Allow all the time\" later",
                    fontSize = 13.sp,
                    fontWeight = FontWeight.SemiBold,
                    lineHeight = 19.sp,
                    color = Color(0xFF0F172A),
                    textAlign = TextAlign.Center
                )
                Spacer(Modifier.height(16.dp))
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(10.dp)
                ) {
                    Box(modifier = Modifier.weight(1f)) {
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(top = 8.dp)
                                .clip(RoundedCornerShape(12.dp))
                                .border(1.dp, Color(0xFFE2E8F0), RoundedCornerShape(12.dp))
                                .background(Color(0xFFFCFCFD))
                                .padding(8.dp),
                            horizontalAlignment = Alignment.CenterHorizontally
                        ) {
                            Icon(Icons.Default.LocationOn, contentDescription = null, tint = BrandPurple, modifier = Modifier.size(16.dp))
                            Spacer(Modifier.height(4.dp))
                            Text(
                                "Allow Child Guard to access this device's location?",
                                fontSize = 8.sp,
                                lineHeight = 10.sp,
                                textAlign = TextAlign.Center,
                                color = Color(0xFF334155)
                            )
                            Spacer(Modifier.height(6.dp))
                            Column(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clip(RoundedCornerShape(6.dp))
                                    .border(1.5.dp, highlightAmber, RoundedCornerShape(6.dp))
                                    .padding(vertical = 4.dp, horizontal = 4.dp),
                                horizontalAlignment = Alignment.CenterHorizontally
                            ) {
                                Text("While using the app", fontSize = 8.sp, color = Color(0xFF2563EB), fontWeight = FontWeight.Medium)
                                HorizontalDivider(modifier = Modifier.padding(vertical = 3.dp), color = Color(0xFFE2E8F0))
                                Text("Only this time", fontSize = 8.sp, color = Color(0xFF2563EB), fontWeight = FontWeight.Medium)
                            }
                            Spacer(Modifier.height(4.dp))
                            Text("Don't allow", fontSize = 7.sp, color = Color(0xFF94A3B8))
                        }
                        Box(
                            modifier = Modifier.size(20.dp).clip(CircleShape).background(badgeGreen),
                            contentAlignment = Alignment.Center
                        ) {
                            Text("1", color = Color.White, fontSize = 11.sp, fontWeight = FontWeight.Bold)
                        }
                    }

                    Box(modifier = Modifier.weight(1f)) {
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(top = 8.dp)
                                .clip(RoundedCornerShape(12.dp))
                                .border(1.dp, Color(0xFFE2E8F0), RoundedCornerShape(12.dp))
                                .background(Color(0xFFFCFCFD))
                                .padding(8.dp),
                            horizontalAlignment = Alignment.CenterHorizontally
                        ) {
                            Icon(Icons.Default.Security, contentDescription = null, tint = BrandPurple, modifier = Modifier.size(16.dp))
                            Spacer(Modifier.height(2.dp))
                            Text("Child Guard", fontSize = 9.sp, fontWeight = FontWeight.Bold, color = Color(0xFF0F172A))
                            Spacer(Modifier.height(6.dp))
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clip(RoundedCornerShape(6.dp))
                                    .border(1.5.dp, highlightAmber, RoundedCornerShape(6.dp))
                                    .padding(horizontal = 5.dp, vertical = 4.dp),
                                verticalAlignment = Alignment.CenterVertically
                            ) {
                                Box(modifier = Modifier.size(8.dp).clip(CircleShape).background(BrandPurple))
                                Spacer(Modifier.width(4.dp))
                                Text("Allow all the time", fontSize = 8.sp, fontWeight = FontWeight.Bold, color = Color(0xFF0F172A))
                            }
                            Spacer(Modifier.height(4.dp))
                            Text("Allow only while using app", fontSize = 7.sp, color = Color(0xFF94A3B8))
                            Text("Ask every time", fontSize = 7.sp, color = Color(0xFF94A3B8))
                            Text("Don't allow", fontSize = 7.sp, color = Color(0xFF94A3B8))
                        }
                        Box(
                            modifier = Modifier.size(20.dp).clip(CircleShape).background(badgeGreen),
                            contentAlignment = Alignment.Center
                        ) {
                            Text("2", color = Color.White, fontSize = 11.sp, fontWeight = FontWeight.Bold)
                        }
                    }
                }
                Spacer(Modifier.height(18.dp))
                Button(
                    onClick = onConfirm,
                    modifier = Modifier.fillMaxWidth().height(46.dp),
                    shape = RoundedCornerShape(23.dp),
                    colors = ButtonDefaults.buttonColors(containerColor = BrandPurple)
                ) {
                    Text("OK", fontSize = 15.sp, fontWeight = FontWeight.Bold)
                }
            }
        }
    }
}

@Composable
internal fun EnablePermissionGoDialog(
    title: String,
    onDismiss: () -> Unit,
    onGo: () -> Unit
) {
    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(dismissOnClickOutside = false, dismissOnBackPress = false)
    ) {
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
                Box(modifier = Modifier.size(90.dp), contentAlignment = Alignment.Center) {
                    Box(
                        modifier = Modifier
                            .size(54.dp, 74.dp)
                            .clip(RoundedCornerShape(10.dp))
                            .background(Color(0xFFF1F5F9))
                            .border(2.dp, Color(0xFF94A3B8), RoundedCornerShape(10.dp)),
                        contentAlignment = Alignment.Center
                    ) {
                        Icon(Icons.Default.Settings, contentDescription = null, tint = BrandPurple, modifier = Modifier.size(24.dp))
                    }
                    Box(
                        modifier = Modifier
                            .offset(x = 22.dp, y = 4.dp)
                            .size(34.dp)
                            .clip(RoundedCornerShape(10.dp))
                            .background(Color(0xFF10B981)),
                        contentAlignment = Alignment.Center
                    ) {
                        Icon(Icons.Default.Security, contentDescription = null, tint = Color.White, modifier = Modifier.size(18.dp))
                    }
                }
                Spacer(Modifier.height(14.dp))
                Text(title, fontWeight = FontWeight.Bold, fontSize = 17.sp, color = Color(0xFF0F172A), textAlign = TextAlign.Center)
                Spacer(Modifier.height(10.dp))
                Text(
                    text = "Tap \"Go\" to open the app details page in system settings, then enable it under \"Permissions.\"",
                    fontSize = 13.sp,
                    lineHeight = 19.sp,
                    color = Color(0xFF334155),
                    textAlign = TextAlign.Center
                )
                Spacer(Modifier.height(20.dp))
                Button(
                    onClick = onGo,
                    modifier = Modifier.fillMaxWidth().height(46.dp),
                    shape = RoundedCornerShape(23.dp),
                    colors = ButtonDefaults.buttonColors(containerColor = BrandPurple)
                ) {
                    Text("Go", fontSize = 15.sp, fontWeight = FontWeight.Bold)
                }
            }
        }
    }
}

@Composable
internal fun PermissionNotEnabledDialog(
    onDismiss: () -> Unit,
    onContinue: () -> Unit,
    onNotNow: () -> Unit
) {
    var countdown by remember { mutableIntStateOf(5) }
    LaunchedEffect(Unit) {
        while (countdown > 0) {
            delay(1000L)
            countdown--
        }
    }
    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(dismissOnClickOutside = false, dismissOnBackPress = false)
    ) {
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
                Box(modifier = Modifier.size(86.dp), contentAlignment = Alignment.Center) {
                    Box(
                        modifier = Modifier
                            .offset(x = (-8).dp)
                            .size(52.dp)
                            .clip(RoundedCornerShape(14.dp))
                            .background(BrandPurple.copy(alpha = 0.12f))
                            .border(1.5.dp, Color(0xFFCBD5E1), RoundedCornerShape(14.dp)),
                        contentAlignment = Alignment.Center
                    ) {
                        Icon(Icons.Default.Security, contentDescription = null, tint = BrandPurple, modifier = Modifier.size(28.dp))
                    }
                    Box(
                        modifier = Modifier
                            .offset(x = 20.dp, y = (-6).dp)
                            .size(28.dp)
                            .clip(RoundedCornerShape(8.dp))
                            .background(Color(0xFFFBBF24)),
                        contentAlignment = Alignment.Center
                    ) {
                        Icon(Icons.Default.Lock, contentDescription = null, tint = Color(0xFF78350F), modifier = Modifier.size(16.dp))
                    }
                    Box(
                        modifier = Modifier
                            .offset(x = 6.dp, y = 18.dp)
                            .size(26.dp)
                            .clip(CircleShape)
                            .background(Color(0xFFEF4444)),
                        contentAlignment = Alignment.Center
                    ) {
                        Icon(Icons.Default.Warning, contentDescription = null, tint = Color.White, modifier = Modifier.size(15.dp))
                    }
                }
                Spacer(Modifier.height(12.dp))
                Text("Permission Not Enabled", fontWeight = FontWeight.Bold, fontSize = 17.sp, color = Color(0xFF0F172A))
                Spacer(Modifier.height(10.dp))
                Text(
                    text = "Permission not enabled. Due to device or system differences, if you can't find or modify this permission, just tap [Not Now] to skip. This won't affect normal app usage.",
                    fontSize = 13.sp,
                    lineHeight = 19.sp,
                    color = Color(0xFF334155)
                )
                Spacer(Modifier.height(18.dp))
                Button(
                    onClick = onContinue,
                    modifier = Modifier.fillMaxWidth().height(46.dp),
                    shape = RoundedCornerShape(23.dp),
                    colors = ButtonDefaults.buttonColors(containerColor = BrandPurple)
                ) {
                    Text("Continue to Enable", fontWeight = FontWeight.Bold)
                }
                Spacer(Modifier.height(10.dp))
                OutlinedButton(
                    onClick = onNotNow,
                    enabled = countdown == 0,
                    modifier = Modifier.fillMaxWidth().height(44.dp),
                    shape = RoundedCornerShape(22.dp),
                    border = BorderStroke(1.dp, if (countdown == 0) BrandPurple else Color(0xFFCBD5E1))
                ) {
                    Text(
                        text = if (countdown > 0) "Not now (${countdown}s)" else "Not now",
                        color = if (countdown == 0) BrandPurple else Color(0xFF94A3B8)
                    )
                }
            }
        }
    }
}

@Composable
private fun ChecklistExtraToggleRow(
    title: String,
    onClick: () -> Unit
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onClick)
            .padding(vertical = 10.dp),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically
    ) {
        Text(
            text = title,
            fontSize = 14.sp,
            color = Color(0xFF1E293B),
            modifier = Modifier.weight(1f)
        )
        Switch(
            checked = false,
            onCheckedChange = { onClick() },
            colors = SwitchDefaults.colors(
                checkedThumbColor = Color.White,
                checkedTrackColor = BrandPurple
            )
        )
    }
}
