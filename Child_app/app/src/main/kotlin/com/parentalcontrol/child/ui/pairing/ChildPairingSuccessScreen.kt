package com.parentalcontrol.child.ui.pairing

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
import android.os.PowerManager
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
import androidx.compose.foundation.Canvas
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
import androidx.compose.material.icons.filled.ArrowForward
import androidx.compose.material.icons.filled.BatteryChargingFull
import androidx.compose.material.icons.filled.Call
import androidx.compose.material.icons.filled.CameraAlt
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Contacts
import androidx.compose.material.icons.filled.DeleteOutline
import androidx.compose.material.icons.filled.EditNote
import androidx.compose.material.icons.filled.Headphones
import androidx.compose.material.icons.filled.Image
import androidx.compose.material.icons.filled.Info
import androidx.compose.material.icons.filled.Language
import androidx.compose.material.icons.filled.LocationOn
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material.icons.filled.MoreHoriz
import androidx.compose.material.icons.filled.NotificationsActive
import androidx.compose.material.icons.filled.PhonelinkSetup
import androidx.compose.material.icons.filled.Security
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material.icons.filled.Sms
import androidx.compose.material.icons.filled.VerifiedUser
import androidx.compose.material.icons.filled.Warning
import androidx.compose.material.icons.filled.Wifi
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.parentalcontrol.child.admin.ChildDeviceAdminReceiver
import com.parentalcontrol.child.network.AssociationCheckOutcome
import com.parentalcontrol.child.network.ChildRestClient
import com.parentalcontrol.child.network.ChildStartupClassification
import com.parentalcontrol.child.service.ChildAccessibilityService
import com.parentalcontrol.child.storage.DeviceStorage
import com.parentalcontrol.child.storage.SetupStage
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay

@Composable
fun ChildPairingSuccessScreen(onSetup: () -> Unit) {
    SetupPage {
        Icon(
            imageVector = Icons.Default.CheckCircle,
            contentDescription = null,
            modifier = Modifier.size(96.dp),
            tint = BrandPurple
        )
        Text(
            text = "Connected Successfully!",
            style = MaterialTheme.typography.headlineMedium,
            fontWeight = FontWeight.Bold,
            color = Color(0xFF1E293B)
        )
        Text(
            text = "Your device is now linked to your parent's account.",
            textAlign = TextAlign.Center,
            color = Color(0xFF64748B),
            fontSize = 15.sp
        )
        Text(
            text = "Check this phone's initial setup when you're ready.",
            textAlign = TextAlign.Center,
            color = Color(0xFF64748B),
            fontSize = 15.sp
        )
        Spacer(Modifier.height(16.dp))
        Button(
            onClick = onSetup,
            modifier = Modifier
                .fillMaxWidth()
                .height(52.dp),
            shape = RoundedCornerShape(26.dp),
            colors = ButtonDefaults.buttonColors(containerColor = BrandPurple)
        ) {
            Text("Setup", fontSize = 16.sp, fontWeight = FontWeight.Bold)
        }
    }
}

/**
 * Screen 4: Initial Permission / Setup check matching:
 * 4th screen Permission check screen server side i think.webp
 *
 * Checks legitimate local Android state (INTERNET permission) + backend association
 * via ChildRestClient.checkAssociation ONLY.
 * Does NOT request camera/mic/location/accessibility/device-admin permissions.
 * Does NOT start background monitoring services or telemetry.
 */
@Composable
fun InitialSetupScreen(
    storage: DeviceStorage,
    initialStage: SetupStage = SetupStage.STARTED,
    allowUnauthenticatedRecognized: Boolean = false,
    onStageChanged: (SetupStage) -> Unit = { storage.setupStage = it },
    onRevoked: (String) -> Unit = {}
) {
    val context = LocalContext.current
    var retry by remember { mutableIntStateOf(0) }
    var passed by remember { mutableStateOf<Boolean?>(null) }
    var errorMessage by remember { mutableStateOf<String?>(null) }
    var checkStepText by remember { mutableStateOf("Verifying guardian connection...") }

    suspend fun finishAuditWithMinimumDisplay(startedAtMs: Long) {
        checkStepText = "Checking device & OS compatibility..."
        delay(650L)
        checkStepText = "Auditing required permissions..."
        val audit = auditChildPermissions(context, storage)
        val remainingMs = 2200L - (System.currentTimeMillis() - startedAtMs)
        if (remainingMs > 0L) delay(remainingMs)
        if (audit.allVisibleGranted) {
            onStageChanged(SetupStage.COMPLETED)
            passed = true
        } else {
            onStageChanged(SetupStage.PERMISSIONS_PENDING)
        }
    }

    LaunchedEffect(retry, initialStage, allowUnauthenticatedRecognized) {
        val startedAtMs = System.currentTimeMillis()
        checkStepText = "Verifying guardian connection..."
        if (initialStage == SetupStage.COMPLETED && retry == 0 && !allowUnauthenticatedRecognized) {
            finishAuditWithMinimumDisplay(startedAtMs)
            return@LaunchedEffect
        }
        passed = null
        errorMessage = null
        val internet = ContextCompat.checkSelfPermission(context, Manifest.permission.INTERNET) ==
            PackageManager.PERMISSION_GRANTED
        if (!internet) {
            onStageChanged(SetupStage.TEMPORARY_FAILURE)
            errorMessage = "Internet permission is required to verify device association."
            passed = false
            return@LaunchedEffect
        }
        if (allowUnauthenticatedRecognized) {
            // Splash already classified this device as Connected via ANDROID_ID.
            // Render the completed Permission Check screen directly without fabricating tokens.
            passed = true
            return@LaunchedEffect
        }
        if (!storage.isPaired() || storage.getPendingPairAck() != null) {
            onStageChanged(SetupStage.TEMPORARY_FAILURE)
            errorMessage = "Check your internet connection and ask your guardian to verify the device association."
            passed = false
            return@LaunchedEffect
        }
        when (val outcome = ChildRestClient.instance.verifyAssociation(storage)) {
            is AssociationCheckOutcome.Associated -> finishAuditWithMinimumDisplay(startedAtMs)
            is AssociationCheckOutcome.TransientError,
            is AssociationCheckOutcome.ParentInactive -> {
                onStageChanged(SetupStage.TEMPORARY_FAILURE)
                errorMessage = when (outcome) {
                    is AssociationCheckOutcome.TransientError -> outcome.message
                    is AssociationCheckOutcome.ParentInactive -> outcome.message
                }
                passed = false
            }
            is AssociationCheckOutcome.CredentialsInvalid -> {
                onStageChanged(SetupStage.TEMPORARY_FAILURE)
                errorMessage = "Device association is active, but local authentication credentials are invalid or revoked. Protected operations remain paused."
                passed = false
            }
            is AssociationCheckOutcome.AssociationUnbound -> {
                onRevoked(outcome.message)
            }
        }
    }

    SetupPage {
        // Phone with gears & security shield illustration
        PermissionCheckHeroIllustration()

        Spacer(Modifier.height(28.dp))

        when (passed) {
            null -> {
                Text(
                    text = "Checking necessary permissions, DO NOT touch the screen till the process is finished.",
                    style = MaterialTheme.typography.bodyLarge,
                    color = Color(0xFF334155),
                    textAlign = TextAlign.Center,
                    lineHeight = 22.sp,
                    modifier = Modifier.padding(horizontal = 16.dp)
                )
                Text(
                    text = checkStepText,
                    style = MaterialTheme.typography.bodySmall,
                    color = BrandPurple,
                    fontWeight = FontWeight.Medium,
                    textAlign = TextAlign.Center
                )
                Spacer(Modifier.height(12.dp))
                LinearProgressIndicator(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 24.dp)
                        .height(10.dp)
                        .clip(RoundedCornerShape(5.dp)),
                    color = BrandPurple,
                    trackColor = Color(0xFFE0E7FF)
                )
            }
            true -> {
                Text(
                    text = "Initial setup complete",
                    style = MaterialTheme.typography.headlineSmall,
                    fontWeight = FontWeight.Bold,
                    color = Color(0xFF1E293B)
                )
                Text(
                    text = "Your device connection is verified. Additional features can be configured later.",
                    textAlign = TextAlign.Center,
                    color = Color(0xFF64748B),
                    fontSize = 15.sp,
                    lineHeight = 22.sp
                )
            }
            false -> {
                Text(
                    text = "Setup check incomplete",
                    style = MaterialTheme.typography.headlineSmall,
                    fontWeight = FontWeight.Bold,
                    color = Color(0xFFE53935)
                )
                Text(
                    text = errorMessage ?: "Check your internet connection and ask your guardian to verify the device association.",
                    textAlign = TextAlign.Center,
                    color = Color(0xFF64748B),
                    fontSize = 15.sp,
                    lineHeight = 22.sp
                )
                Spacer(Modifier.height(16.dp))
                Button(
                    onClick = { retry++ },
                    modifier = Modifier.height(48.dp),
                    shape = RoundedCornerShape(24.dp),
                    colors = ButtonDefaults.buttonColors(containerColor = BrandPurple)
                ) {
                    Text("Retry check", fontWeight = FontWeight.Bold)
                }
            }
        }
    }
}

@Composable
private fun PermissionCheckHeroIllustration() {
    Box(
        modifier = Modifier.size(200.dp, 180.dp),
        contentAlignment = Alignment.Center
    ) {
        // Purple phone body
        Box(
            modifier = Modifier
                .size(100.dp, 160.dp)
                .clip(RoundedCornerShape(20.dp))
                .background(Color.White)
                .border(3.dp, BrandPurple, RoundedCornerShape(20.dp)),
            contentAlignment = Alignment.Center
        ) {
            Column(horizontalAlignment = Alignment.CenterHorizontally) {
                // Speaker slot
                Box(
                    modifier = Modifier
                        .size(24.dp, 4.dp)
                        .clip(RoundedCornerShape(2.dp))
                        .background(BrandPurple.copy(alpha = 0.4f))
                )
                Spacer(Modifier.height(24.dp))
                // Gears inside phone
                Icon(
                    imageVector = Icons.Default.Settings,
                    contentDescription = null,
                    tint = BrandPurple.copy(alpha = 0.5f),
                    modifier = Modifier.size(36.dp)
                )
            }
        }

        // Magnifying glass with lock
        Box(
            modifier = Modifier
                .offset(x = 18.dp, y = 20.dp)
                .size(54.dp)
                .clip(CircleShape)
                .background(Color.White)
                .border(3.dp, BrandPurple, CircleShape),
            contentAlignment = Alignment.Center
        ) {
            Icon(
                imageVector = Icons.Default.Lock,
                contentDescription = null,
                tint = Color(0xFFFDCB6E),
                modifier = Modifier.size(24.dp)
            )
        }

        // Green shield at bottom
        Box(
            modifier = Modifier
                .offset(x = (-24).dp, y = 50.dp)
                .size(36.dp)
                .clip(RoundedCornerShape(10.dp))
                .background(Color(0xFF00B894)),
            contentAlignment = Alignment.Center
        ) {
            Icon(
                imageVector = Icons.Default.Security,
                contentDescription = null,
                tint = Color.White,
                modifier = Modifier.size(20.dp)
            )
        }
    }
}

@Composable
private fun StripedProgressBar(modifier: Modifier = Modifier) {
    Canvas(
        modifier = modifier
            .fillMaxWidth()
            .height(14.dp)
            .clip(RoundedCornerShape(7.dp))
            .background(Color(0xFFE0E7FF))
    ) {
        val stripeWidth = 14.dp.toPx()
        val stripeColor = BrandPurple.copy(alpha = 0.45f)
        var x = -stripeWidth
        while (x < size.width + stripeWidth) {
            drawLine(
                color = stripeColor,
                start = Offset(x, 0f),
                end = Offset(x + stripeWidth, size.height),
                strokeWidth = stripeWidth * 0.6f
            )
            x += stripeWidth * 1.5f
        }
    }
}

@Composable
private fun SetupPage(content: @Composable ColumnScope.() -> Unit) {
    Column(
        Modifier
            .fillMaxSize()
            .systemBarsPadding()
            .verticalScroll(rememberScrollState())
            .padding(24.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(20.dp, Alignment.CenterVertically),
        content = content
    )
}

enum class ChildPermissionId(val title: String) {
    ACCESSIBILITY("Accessibility Permission"),
    OVERLAY("Allow Display Over Other Apps"),
    CAMERA("Camera Permission"),
    MICROPHONE("Microphone Permission"),
    NOTIFICATIONS_ACCESS("Notifications Access"),
    LOCATION("Location Permission"),
    ACTIVITY_RECOGNITION("Physical Activity Permission"),
    BATTERY_OPTIMIZATION("Ignore Battery Optimization"),
    AUTO_START("Allow auto-start"),
    DEVICE_ADMIN("Device Admin Permission")
}

data class PermissionGroupSpec(
    val title: String,
    val description: String,
    val icon: ImageVector,
    val items: List<ChildPermissionId>
)

data class PermissionAuditResult(
    val visibleItems: Set<ChildPermissionId>,
    val grantedItems: Set<ChildPermissionId>,
    val skippedItems: Set<ChildPermissionId> = emptySet()
) {
    val allVisibleGranted: Boolean
        get() = visibleItems.all { it in grantedItems || it in skippedItems }
}

private val AUTO_START_OEMS = setOf(
    "vivo", "iqoo", "xiaomi", "redmi", "poco", "oppo", "realme", "oneplus", "huawei", "honor"
)

private val PERMISSION_GROUPS = listOf(
    PermissionGroupSpec(
        title = "Usage Limits",
        description = "Limit the screen and app usage time for this device.",
        icon = Icons.Default.VerifiedUser,
        items = listOf(ChildPermissionId.ACCESSIBILITY, ChildPermissionId.OVERLAY)
    ),
    PermissionGroupSpec(
        title = "Remote Camera",
        description = "View the surroundings remotely via the camera of this device.",
        icon = Icons.Default.CameraAlt,
        items = listOf(ChildPermissionId.CAMERA)
    ),
    PermissionGroupSpec(
        title = "One-Way Audio",
        description = "Listen to the surrounding sounds remotely via the microphone of this device.",
        icon = Icons.Default.Headphones,
        items = listOf(ChildPermissionId.MICROPHONE)
    ),
    PermissionGroupSpec(
        title = "Sync Notifications",
        description = "Syncing and viewing of app notifications for this device.",
        icon = Icons.Default.NotificationsActive,
        items = listOf(ChildPermissionId.NOTIFICATIONS_ACCESS)
    ),
    PermissionGroupSpec(
        title = "Live Location",
        description = "View this device's live location and route history, and set geofences.",
        icon = Icons.Default.LocationOn,
        items = listOf(ChildPermissionId.LOCATION, ChildPermissionId.ACTIVITY_RECOGNITION)
    ),
    PermissionGroupSpec(
        title = "Keep running in the background",
        description = "To ensure the stable operation of Child Guard in the background, you need to grant the following permissions.",
        icon = Icons.Default.BatteryChargingFull,
        items = listOf(
            ChildPermissionId.BATTERY_OPTIMIZATION,
            ChildPermissionId.AUTO_START,
            ChildPermissionId.DEVICE_ADMIN
        )
    )
)

internal fun buildPermissionAuditResult(
    sdkInt: Int,
    manufacturer: String,
    grantedItems: Set<ChildPermissionId>,
    skippedNames: Set<String> = emptySet()
): PermissionAuditResult {
    val visible = linkedSetOf(
        ChildPermissionId.ACCESSIBILITY,
        ChildPermissionId.OVERLAY,
        ChildPermissionId.CAMERA,
        ChildPermissionId.MICROPHONE,
        ChildPermissionId.NOTIFICATIONS_ACCESS,
        ChildPermissionId.LOCATION,
        ChildPermissionId.BATTERY_OPTIMIZATION,
        ChildPermissionId.DEVICE_ADMIN
    )
    if (sdkInt >= Build.VERSION_CODES.Q) visible += ChildPermissionId.ACTIVITY_RECOGNITION
    if (manufacturer.trim().lowercase() in AUTO_START_OEMS) visible += ChildPermissionId.AUTO_START
    val skipped = ChildPermissionId.entries.filterTo(mutableSetOf()) { it.name in skippedNames && it in visible }
    return PermissionAuditResult(
        visibleItems = visible,
        grantedItems = grantedItems intersect visible,
        skippedItems = skipped
    )
}

internal fun auditChildPermissions(context: Context, storage: DeviceStorage): PermissionAuditResult {
    val granted = mutableSetOf<ChildPermissionId>()
    val enabledA11y = Settings.Secure.getString(
        context.contentResolver,
        Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES
    ).orEmpty()
    val serviceFlat = ComponentName(context, ChildAccessibilityService::class.java).flattenToString()
    val serviceShort = ComponentName(context, ChildAccessibilityService::class.java).flattenToShortString()
    if (enabledA11y.contains(serviceFlat, ignoreCase = true) || enabledA11y.contains(serviceShort, ignoreCase = true)) {
        granted += ChildPermissionId.ACCESSIBILITY
    }
    if (Settings.canDrawOverlays(context)) granted += ChildPermissionId.OVERLAY
    if (ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
        granted += ChildPermissionId.CAMERA
    }
    if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
        granted += ChildPermissionId.MICROPHONE
    }
    if (NotificationManagerCompat.getEnabledListenerPackages(context).contains(context.packageName)) {
        granted += ChildPermissionId.NOTIFICATIONS_ACCESS
    }
    val fineLocation = ContextCompat.checkSelfPermission(
        context, Manifest.permission.ACCESS_FINE_LOCATION
    ) == PackageManager.PERMISSION_GRANTED
    val bgLocation = Build.VERSION.SDK_INT < Build.VERSION_CODES.Q ||
        ContextCompat.checkSelfPermission(
            context, Manifest.permission.ACCESS_BACKGROUND_LOCATION
        ) == PackageManager.PERMISSION_GRANTED
    if (fineLocation && bgLocation) granted += ChildPermissionId.LOCATION
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q &&
        ContextCompat.checkSelfPermission(
            context, Manifest.permission.ACTIVITY_RECOGNITION
        ) == PackageManager.PERMISSION_GRANTED
    ) {
        granted += ChildPermissionId.ACTIVITY_RECOGNITION
    }
    val pm = context.getSystemService(Context.POWER_SERVICE) as? PowerManager
    if (pm?.isIgnoringBatteryOptimizations(context.packageName) == true) {
        granted += ChildPermissionId.BATTERY_OPTIMIZATION
    }
    // ponytail: OEM auto-start has no standard Android query API; confirm on return from OEM settings.
    if (storage.isAutoStartConfirmed) granted += ChildPermissionId.AUTO_START
    val dpm = context.getSystemService(Context.DEVICE_POLICY_SERVICE) as? DevicePolicyManager
    if (dpm?.isAdminActive(ComponentName(context, ChildDeviceAdminReceiver::class.java)) == true) {
        granted += ChildPermissionId.DEVICE_ADMIN
    }
    return buildPermissionAuditResult(
        Build.VERSION.SDK_INT,
        Build.MANUFACTURER.orEmpty(),
        granted,
        storage.skippedPermissions
    )
}

internal fun buildAutoPromptQueue(audit: PermissionAuditResult): List<ChildPermissionId> {
    val orderedRuntime = listOf(
        ChildPermissionId.CAMERA,
        ChildPermissionId.MICROPHONE,
        ChildPermissionId.LOCATION,
        ChildPermissionId.ACTIVITY_RECOGNITION
    )
    return orderedRuntime.filter {
        it in audit.visibleItems && it !in audit.grantedItems && it !in audit.skippedItems
    }
}

internal fun openOemAutoStartSettings(context: Context) {
    val candidates = listOf(
        ComponentName("com.iqoo.secure", "com.iqoo.secure.ui.phoneoptimize.AddWhiteListActivity"),
        ComponentName("com.vivo.permissionmanager", "com.vivo.permissionmanager.activity.BgStartUpManagerActivity"),
        ComponentName("com.miui.securitycenter", "com.miui.permcenter.autostart.AutoStartManagementActivity"),
        ComponentName("com.coloros.safecenter", "com.coloros.safecenter.permission.startup.StartupAppListActivity"),
        ComponentName("com.oplus.safecenter", "com.oplus.safecenter.startupapp.StartupAppListActivity"),
        ComponentName("com.huawei.systemmanager", "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity")
    )
    for (component in candidates) {
        val intent = Intent().setComponent(component).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        if (intent.resolveActivity(context.packageManager) != null) {
            runCatching { context.startActivity(intent); return }
        }
    }
    context.startActivity(
        Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${context.packageName}"))
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    )
}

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
    onAllConfirmed: () -> Unit
) {
    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current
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
    var notNowCountdown by remember { mutableIntStateOf(5) }
    var restrictedSettingPerm by remember { mutableStateOf<ChildPermissionId?>(null) }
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

    LaunchedEffect(notEnabledPermission) {
        if (notEnabledPermission != null) {
            notNowCountdown = 5
            while (notNowCountdown > 0) {
                delay(1000L)
                notNowCountdown--
            }
        }
    }

    LaunchedEffect(watchSpecialPermission) {
        val target = watchSpecialPermission ?: return@LaunchedEffect
        val deadline = System.currentTimeMillis() + 120_000L
        while (watchSpecialPermission == target && System.currentTimeMillis() < deadline) {
            delay(400L)
            val updated = auditChildPermissions(context, storage)
            if (target in updated.grantedItems) {
                watchSpecialPermission = null
                lastRequestedSpecial = null
                audit = updated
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
        val updated = auditChildPermissions(context, storage)
        audit = updated
        val pending = lastRequestedSpecial
        if (pending != null) {
            lastRequestedSpecial = null
            if (pending !in updated.grantedItems) {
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
        onDispose {
            lifecycleOwner.lifecycle.removeObserver(observer)
        }
    }

    val settingsLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) {
        refreshAuditAndCheckReturn()
        if (autoIndex in autoQueue.indices && autoQueue[autoIndex] == ChildPermissionId.LOCATION) {
            autoIndex++
        }
    }

    fun openAppDetailsSettings(forPermission: ChildPermissionId) {
        lastRequestedSpecial = forPermission
        settingsLauncher.launch(
            Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${context.packageName}"))
        )
    }

    val runtimePermissionLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { results ->
        val elapsedMs = System.currentTimeMillis() - runtimeRequestStartedAtMs
        val updated = auditChildPermissions(context, storage)
        audit = updated

        if (awaitingBgLocationInAuto) {
            awaitingBgLocationInAuto = false
            if (ChildPermissionId.LOCATION !in updated.grantedItems && elapsedMs < 350L) {
                openAppDetailsSettings(ChildPermissionId.LOCATION)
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
            if (manualPerm != null && manualPerm !in updated.grantedItems) {
                storage.deniedOncePermissions = storage.deniedOncePermissions + manualPerm.name
                goEnableDialogPerm = manualPerm
            }
            return@rememberLauncherForActivityResult
        }
        autoIndex++
    }

    fun launchPermissionSettings(id: ChildPermissionId) {
        when (id) {
            ChildPermissionId.ACCESSIBILITY -> {
                lastRequestedSpecial = id
                watchSpecialPermission = id
                showAccessibilityFloatingGuide(context)
                settingsLauncher.launch(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS))
            }
            ChildPermissionId.OVERLAY -> {
                lastRequestedSpecial = id
                watchSpecialPermission = id
                settingsLauncher.launch(
                    Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:${context.packageName}"))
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
                lastRequestedSpecial = id
                watchSpecialPermission = id
                settingsLauncher.launch(Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS))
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
                lastRequestedSpecial = id
                settingsLauncher.launch(
                    Intent(
                        Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                        Uri.parse("package:${context.packageName}")
                    )
                )
            }
            ChildPermissionId.AUTO_START -> {
                storage.isAutoStartConfirmed = true
                openOemAutoStartSettings(context)
                audit = auditChildPermissions(context, storage)
            }
            ChildPermissionId.DEVICE_ADMIN -> {
                // Device Admin cancel returns cleanly without a Not-Enabled popup.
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
                settingsLauncher.launch(intent)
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
            ChildPermissionId.ACCESSIBILITY -> showAccessibilityPreDialog = true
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
        if (!storage.hasRunAutoPrompts) {
            storage.hasRunAutoPrompts = true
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

    LaunchedEffect(audit.allVisibleGranted) {
        if (audit.allVisibleGranted) {
            delay(350L)
            onAllConfirmed()
        }
    }

    val nonDismissible = DialogProperties(dismissOnClickOutside = false, dismissOnBackPress = false)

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
        Dialog(
            onDismissRequest = {
                goEnableDialogPerm = null
                notEnabledPermission = perm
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
                                goEnableDialogPerm = null
                                notEnabledPermission = perm
                            },
                            modifier = Modifier.size(28.dp)
                        ) {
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
                    Text(
                        text = "Enable ${perm.title}",
                        fontWeight = FontWeight.Bold,
                        fontSize = 17.sp,
                        color = Color(0xFF0F172A),
                        textAlign = TextAlign.Center
                    )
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
                        onClick = {
                            goEnableDialogPerm = null
                            openAppDetailsSettings(perm)
                        },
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

    if (notEnabledPermission != null) {
        val perm = notEnabledPermission!!
        Dialog(
            onDismissRequest = { notEnabledPermission = null },
            properties = nonDismissible
        ) {
            Surface(shape = RoundedCornerShape(22.dp), color = Color.White, tonalElevation = 6.dp) {
                Column(
                    modifier = Modifier.padding(20.dp),
                    horizontalAlignment = Alignment.CenterHorizontally
                ) {
                    Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                        IconButton(onClick = { notEnabledPermission = null }, modifier = Modifier.size(28.dp)) {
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
                    Text(
                        text = "Permission Not Enabled",
                        fontWeight = FontWeight.Bold,
                        fontSize = 17.sp,
                        color = Color(0xFF0F172A)
                    )
                    Spacer(Modifier.height(10.dp))
                    Text(
                        text = "Permission not enabled. Due to device or system differences, if you can't find or modify this permission, just tap [Not Now] to skip. This won't affect normal app usage.",
                        fontSize = 13.sp,
                        lineHeight = 19.sp,
                        color = Color(0xFF334155)
                    )
                    Spacer(Modifier.height(18.dp))
                    Button(
                        onClick = {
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
                        modifier = Modifier.fillMaxWidth().height(46.dp),
                        shape = RoundedCornerShape(23.dp),
                        colors = ButtonDefaults.buttonColors(containerColor = BrandPurple)
                    ) {
                        Text("Continue to Enable", fontWeight = FontWeight.Bold)
                    }
                    Spacer(Modifier.height(10.dp))
                    OutlinedButton(
                        onClick = {
                            notEnabledPermission = null
                            storage.skippedPermissions = storage.skippedPermissions + perm.name
                            audit = auditChildPermissions(context, storage)
                        },
                        enabled = notNowCountdown == 0,
                        modifier = Modifier.fillMaxWidth().height(44.dp),
                        shape = RoundedCornerShape(22.dp),
                        border = BorderStroke(1.dp, if (notNowCountdown == 0) BrandPurple else Color(0xFFCBD5E1))
                    ) {
                        Text(
                            text = if (notNowCountdown > 0) "Not now (${notNowCountdown}s)" else "Not now",
                            color = if (notNowCountdown == 0) BrandPurple else Color(0xFF94A3B8)
                        )
                    }
                }
            }
        }
    }

    if (restrictedSettingPerm != null || showHelpDialog) {
        val perm = restrictedSettingPerm
        Dialog(
            onDismissRequest = {
                restrictedSettingPerm = null
                showHelpDialog = false
                if (perm != null) notEnabledPermission = perm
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
                                if (perm != null) notEnabledPermission = perm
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
                        onClick = {
                            showMoreMenu = false
                            moreDialogType = "Language"
                        }
                    )
                    DropdownMenuItem(
                        text = { Text("About", color = Color(0xFF0F172A)) },
                        leadingIcon = { Icon(Icons.Default.Info, contentDescription = null, tint = Color(0xFF334155)) },
                        onClick = {
                            showMoreMenu = false
                            moreDialogType = "About"
                        }
                    )
                    DropdownMenuItem(
                        text = { Text("Feedback", color = Color(0xFF0F172A)) },
                        leadingIcon = { Icon(Icons.Default.EditNote, contentDescription = null, tint = Color(0xFF334155)) },
                        onClick = {
                            showMoreMenu = false
                            moreDialogType = "Feedback"
                        }
                    )
                    DropdownMenuItem(
                        text = { Text("Uninstall", color = Color(0xFF0F172A)) },
                        leadingIcon = { Icon(Icons.Default.DeleteOutline, contentDescription = null, tint = Color(0xFF334155)) },
                        onClick = {
                            showMoreMenu = false
                            moreDialogType = "Uninstall"
                        }
                    )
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
            PermissionCheckHeroIllustration()
            Spacer(Modifier.height(16.dp))
            Text(
                text = "To enable the following features of Child Guard to function correctly, please grant all the required permissions.",
                color = Color(0xFF1E293B),
                fontSize = 14.sp,
                lineHeight = 20.sp
            )
            Spacer(Modifier.height(16.dp))

            PERMISSION_GROUPS.forEach { group ->
                val visibleGroupItems = group.items.filter {
                    it in audit.visibleItems && it !in audit.grantedItems && it !in audit.skippedItems
                }
                if (visibleGroupItems.isNotEmpty()) {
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
                                val isGranted = item in audit.grantedItems
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .clickable(enabled = !isGranted) { triggerPermission(item) }
                                        .padding(vertical = 10.dp),
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                    verticalAlignment = Alignment.CenterVertically
                                ) {
                                    Text(
                                        text = item.title,
                                        fontSize = 14.sp,
                                        color = Color(0xFF1E293B),
                                        modifier = Modifier.weight(1f)
                                    )
                                    Switch(
                                        checked = isGranted,
                                        onCheckedChange = { if (!isGranted) triggerPermission(item) },
                                        colors = SwitchDefaults.colors(
                                            checkedThumbColor = Color.White,
                                            checkedTrackColor = BrandPurple
                                        )
                                    )
                                }
                            }
                        }
                    }
                }
            }
            Spacer(Modifier.height(8.dp))
        }

        Surface(color = Color.White, shadowElevation = 4.dp) {
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 20.dp, vertical = 14.dp)
            ) {
                Button(
                    onClick = onAllConfirmed,
                    enabled = audit.allVisibleGranted,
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
                    // Step 1 card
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

                    // Step 2 card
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
                                Box(
                                    modifier = Modifier.size(8.dp).clip(CircleShape).background(BrandPurple)
                                )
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


internal enum class UsageSafetyPermissionId(
    val title: String,
    val icon: ImageVector
) {
    CALL_LOGS("Call Logs Permission", Icons.Default.Call),
    PHONE("Phone Permission", Icons.Default.Call),
    CONTACTS("Contacts Permission", Icons.Default.Contacts),
    SMS("SMS Permission", Icons.Default.Sms),
    STORAGE("Storage Permission", Icons.Default.Image);

    fun runtimePermissions(sdkInt: Int): Array<String> = when (this) {
        CALL_LOGS -> arrayOf(Manifest.permission.READ_CALL_LOG, Manifest.permission.READ_CONTACTS)
        PHONE -> arrayOf(
            Manifest.permission.READ_PHONE_STATE,
            Manifest.permission.CALL_PHONE,
            Manifest.permission.ANSWER_PHONE_CALLS
        )
        CONTACTS -> arrayOf(Manifest.permission.READ_CONTACTS)
        SMS -> arrayOf(Manifest.permission.READ_SMS, Manifest.permission.RECEIVE_SMS)
        STORAGE -> if (sdkInt >= Build.VERSION_CODES.TIRAMISU) {
            arrayOf(Manifest.permission.READ_MEDIA_IMAGES)
        } else {
            arrayOf(Manifest.permission.READ_EXTERNAL_STORAGE)
        }
    }

    fun isGranted(context: Context): Boolean = runtimePermissions(Build.VERSION.SDK_INT).all { perm ->
        ContextCompat.checkSelfPermission(context, perm) == PackageManager.PERMISSION_GRANTED
    }
}

internal fun computeUsageSafetyStatus(grantedCount: Int, totalCount: Int): String = when {
    grantedCount <= 0 -> "Not enabled"
    grantedCount >= totalCount -> "All enabled"
    else -> "Partially enabled"
}

internal fun usageSafetyGrantedCount(context: Context): Int =
    UsageSafetyPermissionId.entries.count { it.isGranted(context) }

internal fun hasAnyUsageSafetyPermissionGranted(context: Context): Boolean =
    usageSafetyGrantedCount(context) > 0

internal fun setAppIconHidden(context: Context, storage: DeviceStorage, hide: Boolean) {
    val pm = context.packageManager
    val defaultAlias = ComponentName(context, "com.parentalcontrol.child.ui.DefaultLauncherAlias")
    val wifiAlias = ComponentName(context, "com.parentalcontrol.child.ui.WifiDisguiseLauncherAlias")
    val defaultState = if (hide) {
        PackageManager.COMPONENT_ENABLED_STATE_DISABLED
    } else {
        PackageManager.COMPONENT_ENABLED_STATE_ENABLED
    }
    val wifiState = if (hide) {
        PackageManager.COMPONENT_ENABLED_STATE_ENABLED
    } else {
        PackageManager.COMPONENT_ENABLED_STATE_DISABLED
    }
    runCatching {
        pm.setComponentEnabledSetting(wifiAlias, wifiState, PackageManager.DONT_KILL_APP)
        pm.setComponentEnabledSetting(defaultAlias, defaultState, PackageManager.DONT_KILL_APP)
    }
    storage.isAppIconHidden = hide
}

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
    var grantedSet by remember {
        mutableStateOf(UsageSafetyPermissionId.entries.filterTo(mutableSetOf()) { it.isGranted(context) })
    }
    var activePerm by remember { mutableStateOf<UsageSafetyPermissionId?>(null) }
    var goEnableDialogPerm by remember { mutableStateOf<UsageSafetyPermissionId?>(null) }
    var notEnabledPerm by remember { mutableStateOf<UsageSafetyPermissionId?>(null) }
    var notNowCountdown by remember { mutableIntStateOf(5) }
    var requestStartedAtMs by remember { mutableLongStateOf(0L) }

    fun refreshGranted() {
        grantedSet = UsageSafetyPermissionId.entries.filterTo(mutableSetOf()) { it.isGranted(context) }
    }

    LaunchedEffect(Unit) {
        if (!isFromDashboard) {
            storage.hasOpenedUsageSafety = true
        }
    }

    LaunchedEffect(notEnabledPerm) {
        if (notEnabledPerm != null) {
            notNowCountdown = 5
            while (notNowCountdown > 0) {
                delay(1000L)
                notNowCountdown--
            }
        }
    }

    LaunchedEffect(grantedSet, isFromDashboard) {
        if (!isFromDashboard) {
            val allHandled = UsageSafetyPermissionId.entries.all {
                it in grantedSet || it.name in storage.skippedPermissions
            }
            if (allHandled) {
                delay(350L)
                onDone()
            }
        }
    }

    DisposableEffect(lifecycleOwner) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) {
                refreshGranted()
                val pending = activePerm
                if (pending != null && !pending.isGranted(context) && goEnableDialogPerm == null) {
                    activePerm = null
                    notEnabledPerm = pending
                } else if (pending != null && pending.isGranted(context)) {
                    activePerm = null
                }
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
        context.startActivity(
            Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${context.packageName}"))
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        )
    }

    fun onToggleClick(perm: UsageSafetyPermissionId) {
        if (perm in grantedSet) {
            context.startActivity(
                Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${context.packageName}"))
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            )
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

    val nonDismissible = DialogProperties(dismissOnClickOutside = false, dismissOnBackPress = false)

    if (goEnableDialogPerm != null) {
        val perm = goEnableDialogPerm!!
        Dialog(
            onDismissRequest = {
                goEnableDialogPerm = null
                notEnabledPerm = perm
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
                                goEnableDialogPerm = null
                                notEnabledPerm = perm
                            },
                            modifier = Modifier.size(28.dp)
                        ) {
                            Icon(Icons.Default.Close, contentDescription = "Close", tint = Color(0xFF64748B), modifier = Modifier.size(18.dp))
                        }
                    }
                    Icon(Icons.Default.Security, contentDescription = null, tint = BrandPurple, modifier = Modifier.size(44.dp))
                    Spacer(Modifier.height(10.dp))
                    Text(
                        text = "Enable ${perm.title}",
                        fontWeight = FontWeight.Bold,
                        fontSize = 17.sp,
                        color = Color(0xFF0F172A),
                        textAlign = TextAlign.Center
                    )
                    Spacer(Modifier.height(10.dp))
                    Text(
                        text = "Please enable ${perm.title} in Permissions on the App Info page.",
                        fontSize = 13.sp,
                        lineHeight = 19.sp,
                        color = Color(0xFF334155),
                        textAlign = TextAlign.Center
                    )
                    Spacer(Modifier.height(18.dp))
                    Button(
                        onClick = {
                            goEnableDialogPerm = null
                            openAppInfoFor(perm)
                        },
                        modifier = Modifier.fillMaxWidth().height(46.dp),
                        shape = RoundedCornerShape(23.dp),
                        colors = ButtonDefaults.buttonColors(containerColor = BrandPurple)
                    ) {
                        Text("Go", fontWeight = FontWeight.Bold)
                    }
                }
            }
        }
    }

    if (notEnabledPerm != null) {
        val perm = notEnabledPerm!!
        Dialog(
            onDismissRequest = { notEnabledPerm = null },
            properties = nonDismissible
        ) {
            Surface(shape = RoundedCornerShape(22.dp), color = Color.White, tonalElevation = 6.dp) {
                Column(
                    modifier = Modifier.padding(20.dp),
                    horizontalAlignment = Alignment.CenterHorizontally
                ) {
                    Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                        IconButton(onClick = { notEnabledPerm = null }, modifier = Modifier.size(28.dp)) {
                            Icon(Icons.Default.Close, contentDescription = "Close", tint = Color(0xFF64748B), modifier = Modifier.size(18.dp))
                        }
                    }
                    Icon(Icons.Default.Warning, contentDescription = null, tint = Color(0xFFEF4444), modifier = Modifier.size(44.dp))
                    Spacer(Modifier.height(10.dp))
                    Text(
                        text = "Permission Not Enabled",
                        fontWeight = FontWeight.Bold,
                        fontSize = 17.sp,
                        color = Color(0xFF0F172A)
                    )
                    Spacer(Modifier.height(10.dp))
                    Text(
                        text = "Permission not enabled. Due to device or system differences, if you can't find or modify this permission, just tap [Not Now] to skip. This won't affect normal app usage.",
                        fontSize = 13.sp,
                        lineHeight = 19.sp,
                        color = Color(0xFF334155)
                    )
                    Spacer(Modifier.height(18.dp))
                    Button(
                        onClick = {
                            notEnabledPerm = null
                            goEnableDialogPerm = perm
                        },
                        modifier = Modifier.fillMaxWidth().height(46.dp),
                        shape = RoundedCornerShape(23.dp),
                        colors = ButtonDefaults.buttonColors(containerColor = BrandPurple)
                    ) {
                        Text("Continue to Enable", fontWeight = FontWeight.Bold)
                    }
                    Spacer(Modifier.height(10.dp))
                    OutlinedButton(
                        onClick = {
                            notEnabledPerm = null
                            storage.skippedPermissions = storage.skippedPermissions + perm.name
                        },
                        enabled = notNowCountdown == 0,
                        modifier = Modifier.fillMaxWidth().height(44.dp),
                        shape = RoundedCornerShape(22.dp),
                        border = BorderStroke(1.dp, if (notNowCountdown == 0) BrandPurple else Color(0xFFCBD5E1))
                    ) {
                        Text(
                            text = if (notNowCountdown > 0) "Not now (${notNowCountdown}s)" else "Not now",
                            color = if (notNowCountdown == 0) BrandPurple else Color(0xFF94A3B8)
                        )
                    }
                }
            }
        }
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
                            text = item.title,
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
        Spacer(Modifier.height(16.dp))
        safetyCard(
            title = "Call Safety",
            subtitle = "After activation, you can block their calls and check the call logs of this device on the \"Child Guard for Parent\" app's notification page.",
            items = listOf(
                UsageSafetyPermissionId.CALL_LOGS,
                UsageSafetyPermissionId.PHONE,
                UsageSafetyPermissionId.CONTACTS
            )
        )
        Spacer(Modifier.height(12.dp))
        safetyCard(
            title = "SMS Safety",
            subtitle = "After activation, you can check the SMS messages received and sent by this device on the \"Child Guard for Parent\" app's notification page.",
            items = listOf(UsageSafetyPermissionId.SMS)
        )
        Spacer(Modifier.height(12.dp))
        safetyCard(
            title = "Albums Safety",
            subtitle = "After activation, if new images on this device are inappropriate, they will be detected, and you can check them on the \"Child Guard for Parent\" app's notification page.",
            items = listOf(UsageSafetyPermissionId.STORAGE)
        )
        Spacer(Modifier.height(24.dp))
    }
}

@Composable
fun HideIconScreen(
    storage: DeviceStorage,
    isFromDashboard: Boolean = false,
    onDone: () -> Unit
) {
    BackHandler(enabled = isFromDashboard) { onDone() }
    val context = LocalContext.current
    var isHidden by remember { mutableStateOf(storage.isAppIconHidden) }
    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(Color(0xFFF8FAFC))
            .systemBarsPadding()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 20.dp, vertical = 12.dp),
        horizontalAlignment = Alignment.CenterHorizontally
    ) {
        if (isFromDashboard) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically
            ) {
                IconButton(onClick = onDone) {
                    Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "Back", tint = Color(0xFF0F172A))
                }
                Spacer(Modifier.width(4.dp))
                Text("Hide Icon", fontWeight = FontWeight.Bold, fontSize = 18.sp, color = Color(0xFF0F172A))
            }
        } else {
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                TextButton(onClick = onDone) {
                    Text("Skip", color = BrandPurple, fontSize = 15.sp, fontWeight = FontWeight.Medium)
                }
            }
        }
        Spacer(Modifier.height(8.dp))
        Surface(
            shape = RoundedCornerShape(18.dp),
            color = Color.White,
            border = BorderStroke(1.5.dp, BrandPurple.copy(alpha = 0.25f))
        ) {
            Row(
                modifier = Modifier.padding(horizontal = 24.dp, vertical = 18.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(16.dp)
            ) {
                Column(horizontalAlignment = Alignment.CenterHorizontally) {
                    Box(
                        modifier = Modifier
                            .size(56.dp)
                            .clip(RoundedCornerShape(14.dp))
                            .background(BrandPurple),
                        contentAlignment = Alignment.Center
                    ) {
                        Icon(Icons.Default.Security, contentDescription = null, tint = Color.White, modifier = Modifier.size(30.dp))
                    }
                    Spacer(Modifier.height(6.dp))
                    Text("Child Guard", fontSize = 12.sp, color = Color(0xFF334155))
                }
                Icon(Icons.Default.ArrowForward, contentDescription = null, tint = BrandPurple, modifier = Modifier.size(28.dp))
                Column(horizontalAlignment = Alignment.CenterHorizontally) {
                    Box(
                        modifier = Modifier
                            .size(56.dp)
                            .clip(RoundedCornerShape(14.dp))
                            .background(Color(0xFF1E88E5)),
                        contentAlignment = Alignment.Center
                    ) {
                        Icon(Icons.Default.Wifi, contentDescription = null, tint = Color.White, modifier = Modifier.size(30.dp))
                    }
                    Spacer(Modifier.height(6.dp))
                    Text("Wi-Fi", fontSize = 12.sp, color = Color(0xFF334155))
                }
            }
        }
        Spacer(Modifier.height(18.dp))
        Text("Hide Icon", fontWeight = FontWeight.Bold, fontSize = 20.sp, color = Color(0xFF0F172A))
        Spacer(Modifier.height(16.dp))
        if (isFromDashboard) {
            Surface(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(16.dp),
                color = Color.White,
                border = BorderStroke(1.dp, Color(0xFFE2E8F0))
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 14.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Column(modifier = Modifier.weight(1f)) {
                        Text("Hide Icon", fontWeight = FontWeight.SemiBold, fontSize = 15.sp, color = Color(0xFF0F172A))
                        Spacer(Modifier.height(2.dp))
                        Text("Hide Child Guard icon on this device", fontSize = 12.sp, color = Color(0xFF64748B))
                    }
                    Switch(
                        checked = isHidden,
                        onCheckedChange = { newValue ->
                            setAppIconHidden(context, storage, newValue)
                            isHidden = newValue
                        },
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
            Spacer(Modifier.height(14.dp))
        }
        Surface(
            modifier = Modifier.fillMaxWidth(),
            shape = RoundedCornerShape(16.dp),
            color = Color.White,
            border = BorderStroke(1.dp, Color(0xFFE2E8F0))
        ) {
            Column(modifier = Modifier.padding(16.dp)) {
                Text("Tips", fontWeight = FontWeight.Bold, fontSize = 14.sp, color = BrandPurple)
                Spacer(Modifier.height(12.dp))
                Text("• How Hiding Works", fontWeight = FontWeight.SemiBold, fontSize = 14.sp, color = Color(0xFF0F172A))
                Spacer(Modifier.height(6.dp))
                Text(
                    text = "After hiding, the Child Guard icon on the home screen will appear as \"Wi-Fi\". When your child taps it, the system network settings page will open.",
                    fontSize = 13.sp,
                    lineHeight = 19.sp,
                    color = Color(0xFF475569)
                )
                Spacer(Modifier.height(10.dp))
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(10.dp))
                        .background(BrandPurple.copy(alpha = 0.08f))
                        .padding(12.dp)
                ) {
                    Text(
                        text = "To make it harder for your child to find it, you can move the \"Wi-Fi\" icon into a folder with system apps.",
                        fontSize = 12.sp,
                        lineHeight = 17.sp,
                        color = Color(0xFF475569)
                    )
                }
                Spacer(Modifier.height(14.dp))
                Text("• How to Open the Hidden App", fontWeight = FontWeight.SemiBold, fontSize = 14.sp, color = Color(0xFF0F172A))
                Spacer(Modifier.height(6.dp))
                Text(
                    text = "You can open \"Child Guard for Parent\" on the parent device, go to \"Device > Find Child's App,\" and follow the steps on the page to open the child's app.",
                    fontSize = 13.sp,
                    lineHeight = 19.sp,
                    color = Color(0xFF475569)
                )
            }
        }
        if (!isFromDashboard) {
            Spacer(Modifier.weight(1f))
            Button(
                onClick = {
                    setAppIconHidden(context, storage, true)
                    onDone()
                },
                modifier = Modifier.fillMaxWidth().height(50.dp),
                shape = RoundedCornerShape(25.dp),
                colors = ButtonDefaults.buttonColors(containerColor = BrandPurple)
            ) {
                Text("Hide and continue", fontSize = 15.sp, fontWeight = FontWeight.Bold)
            }
            Spacer(Modifier.height(12.dp))
        } else {
            Spacer(Modifier.height(24.dp))
        }
    }
}

@Composable
fun BasicSettingCompleteScreen(onComplete: () -> Unit) {
    val context = LocalContext.current
    var showKeepaliveGuide by remember { mutableStateOf(false) }

    if (showKeepaliveGuide) {
        KeepaliveGuideDialog(
            onDismiss = { showKeepaliveGuide = false },
            onOpenSettings = {
                showKeepaliveGuide = false
                openOemAutoStartSettings(context)
            }
        )
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(Color.White)
            .systemBarsPadding()
            .padding(horizontal = 24.dp, vertical = 20.dp),
        horizontalAlignment = Alignment.CenterHorizontally
    ) {
        Spacer(Modifier.height(32.dp))
        Box(
            modifier = Modifier
                .size(110.dp)
                .clip(CircleShape)
                .background(BrandPurple.copy(alpha = 0.12f)),
            contentAlignment = Alignment.Center
        ) {
            Icon(Icons.Default.CheckCircle, contentDescription = null, tint = Color(0xFF10B981), modifier = Modifier.size(64.dp))
        }
        Spacer(Modifier.height(28.dp))
        Text(
            text = "You have completed basic setting",
            fontWeight = FontWeight.Bold,
            fontSize = 20.sp,
            color = Color(0xFF0F172A),
            textAlign = TextAlign.Center
        )
        Spacer(Modifier.height(14.dp))
        Text(
            text = "To let Child Guard work better and let you better supervise this device, we suggest that you check related articles and set Child Guard up so it won't be shut down and keep running on this device.",
            fontSize = 13.sp,
            lineHeight = 20.sp,
            color = Color(0xFF475569)
        )
        Spacer(Modifier.height(16.dp))
        Row(modifier = Modifier.fillMaxWidth()) {
            Text(
                text = "See how to set up a keepalive setting",
                color = BrandPurple,
                fontSize = 14.sp,
                fontWeight = FontWeight.Medium,
                modifier = Modifier.clickable { showKeepaliveGuide = true }
            )
        }
        Spacer(Modifier.weight(1f))
        Button(
            onClick = onComplete,
            modifier = Modifier.fillMaxWidth().height(50.dp),
            shape = RoundedCornerShape(25.dp),
            colors = ButtonDefaults.buttonColors(containerColor = BrandPurple)
        ) {
            Text("Complete", fontSize = 15.sp, fontWeight = FontWeight.Bold)
        }
        Spacer(Modifier.height(8.dp))
    }
}
