package com.parentalcontrol.child.ui.home

import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.activity.compose.BackHandler
import androidx.core.content.ContextCompat
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectDragGestures
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.parentalcontrol.child.permissions.*
import com.parentalcontrol.child.service.ChildMonitoringService
import com.parentalcontrol.child.service.MonitoringState
import com.parentalcontrol.child.service.MonitoringStateManager
import com.parentalcontrol.child.storage.DeviceSession
import com.parentalcontrol.child.storage.DeviceStorage
import com.parentalcontrol.child.ui.pairing.BrandPurple
import com.parentalcontrol.child.ui.setup.KeepaliveGuideDialog
import com.parentalcontrol.child.worker.HeartbeatWorker
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

@Composable
fun ChildHomeScreen(
    session: DeviceSession,
    onNavigateToBasicPermissions: () -> Unit = {},
    onNavigateToUsageSafety: () -> Unit = {},
    onNavigateToHideIcon: () -> Unit = {},
    modifier: Modifier = Modifier
) {
    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current
    val storage = DeviceStorage.getInstance(context)
    val monitoringState by MonitoringStateManager.currentState.collectAsState()

    var showMoreMenu by remember { mutableStateOf(false) }
    var moreDialogType by remember { mutableStateOf<String?>(null) }
    var showKeepaliveGuide by remember { mutableStateOf(false) }
    var showLivePainting by remember { mutableStateOf(false) }
    var showScreenTimeDisclosure by remember { mutableStateOf(false) }
    var showScreenTimeManageDialog by remember { mutableStateOf(false) }
    var usageAccessNavNotice by remember { mutableStateOf<String?>(null) }

    var hasViewedKeepRunning by remember { mutableStateOf(storage.hasViewedKeepRunningGuide) }
    var isIconHidden by remember { mutableStateOf(storage.isAppIconHidden) }
    var basicAudit by remember { mutableStateOf(auditChildPermissions(context, storage)) }
    var ownNotificationsEnabled by remember { mutableStateOf(isOwnNotificationsEnabled(context)) }
    var usageAccessAuthorized by remember { mutableStateOf(storage.isUsageAccessAuthorized) }
    var screenTimeRefreshTick by remember { mutableIntStateOf(0) }
    var screenTimeState by remember {
        mutableStateOf<DailyScreenTimeState>(
            if (storage.isUsageAccessAuthorized) DailyScreenTimeState.Loading else DailyScreenTimeState.Inactive
        )
    }
    var usageSafetyGranted by remember { mutableIntStateOf(usageSafetyGrantedCount(context)) }
    val usageSafetyTotal = remember(context) { com.parentalcontrol.child.permissions.applicableUsageSafetyItems(context).size }

    val coroutineScope = rememberCoroutineScope()
    LaunchedEffect(Unit) {
        if (storage.isPairingFinalized()) {
            runCatching {
                ContextCompat.startForegroundService(context, Intent(context, ChildMonitoringService::class.java))
                HeartbeatWorker.schedulePeriodic(context)
            }
            syncPermissionsWithBackend(context, storage)
        }
    }

    LaunchedEffect(usageAccessAuthorized, screenTimeRefreshTick) {
        if (!usageAccessAuthorized) {
            screenTimeState = DailyScreenTimeState.Inactive
            return@LaunchedEffect
        }
        val activeAssociation = session.deviceId
        screenTimeState = DailyScreenTimeState.Loading
        val result = withContext(Dispatchers.IO) {
            queryDailyScreenTimeState(context, storage)
        }
        if (storage.isUsageAccessAuthorized && session.deviceId == activeAssociation) {
            screenTimeState = result
        }
    }

    fun launchUsageAccessSettings() {
        val outcome = safeLaunchSettingsIntentResult(context, Intent(Settings.ACTION_USAGE_ACCESS_SETTINGS))
        usageAccessNavNotice = when (outcome) {
            SettingsLaunchOutcome.OPENED_REQUESTED -> null
            SettingsLaunchOutcome.OPENED_FALLBACK_APP_DETAILS ->
                "Direct Usage Access settings could not be opened. Opened App Info instead."
            SettingsLaunchOutcome.UNAVAILABLE_ACTIVITY ->
                "Usage Access settings screen is unavailable on this device."
            SettingsLaunchOutcome.SECURITY_RESTRICTED ->
                "Android restricted opening Usage Access settings from this screen."
        }
    }

    DisposableEffect(lifecycleOwner) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) {
                basicAudit = auditChildPermissions(context, storage)
                ownNotificationsEnabled = isOwnNotificationsEnabled(context)
                val currentAuthorized = storage.isUsageAccessAuthorized
                usageAccessAuthorized = currentAuthorized
                if (!currentAuthorized) {
                    screenTimeState = DailyScreenTimeState.Inactive
                } else {
                    screenTimeRefreshTick++
                }
                usageSafetyGranted = usageSafetyGrantedCount(context)
                isIconHidden = storage.isAppIconHidden
                if (storage.isPairingFinalized()) {
                    coroutineScope.launch { syncPermissionsWithBackend(context, storage) }
                }
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }

    if (showLivePainting) {
        LivePaintingScreen(onBack = { showLivePainting = false })
        return
    }

    if (showKeepaliveGuide) {
        KeepaliveGuideScreen(onBack = { showKeepaliveGuide = false })
        return
    }

    if (showScreenTimeDisclosure) {
        AlertDialog(
            onDismissRequest = { showScreenTimeDisclosure = false },
            title = { Text("Enable Daily Screen Time", fontWeight = FontWeight.Bold) },
            text = {
                Text(
                    "Child Guard can calculate an aggregate app foreground total for today using Android Usage Access. " +
                        "Individual app names, browsing history, and personal content are not collected or uploaded."
                )
            },
            dismissButton = {
                TextButton(onClick = { showScreenTimeDisclosure = false }) {
                    Text("Cancel")
                }
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        showScreenTimeDisclosure = false
                        storage.isUsageAccessAuthorized = true
                        usageAccessAuthorized = true
                        basicAudit = auditChildPermissions(context, storage)
                        screenTimeRefreshTick++
                        if (storage.isPairingFinalized()) {
                            coroutineScope.launch { syncPermissionsWithBackend(context, storage) }
                        }
                        launchUsageAccessSettings()
                    }
                ) {
                    Text("Enable & Grant Access", color = BrandPurple)
                }
            }
        )
    }

    if (showScreenTimeManageDialog) {
        AlertDialog(
            onDismissRequest = { showScreenTimeManageDialog = false },
            title = { Text("Manage Daily Screen Time", fontWeight = FontWeight.Bold) },
            text = {
                Text(
                    "Aggregate app foreground summary is enabled. You can open Android Usage Access settings or withdraw authorization for this feature."
                )
            },
            dismissButton = {
                TextButton(
                    onClick = {
                        showScreenTimeManageDialog = false
                        withdrawUsageAccessAuthorization(storage)
                        usageAccessAuthorized = false
                        screenTimeState = DailyScreenTimeState.Inactive
                        basicAudit = auditChildPermissions(context, storage)
                        if (storage.isPairingFinalized()) {
                            coroutineScope.launch { syncPermissionsWithBackend(context, storage) }
                        }
                    }
                ) {
                    Text("Disable Feature", color = Color(0xFFB91C1C))
                }
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        showScreenTimeManageDialog = false
                        launchUsageAccessSettings()
                    }
                ) {
                    Text("Open Usage Access Settings", color = BrandPurple)
                }
            }
        )
    }

    if (usageAccessNavNotice != null) {
        AlertDialog(
            onDismissRequest = { usageAccessNavNotice = null },
            title = { Text("Usage Access Settings", fontWeight = FontWeight.Bold) },
            text = { Text(usageAccessNavNotice!!) },
            confirmButton = {
                TextButton(onClick = { usageAccessNavNotice = null }) {
                    Text("OK", color = BrandPurple)
                }
            }
        )
    }

    if (moreDialogType != null) {
        val title = when (moreDialogType) {
            "language" -> "Language"
            "about" -> "About Child Guard"
            "feedback" -> "Feedback"
            else -> "Uninstall Child Guard"
        }
        val body = when (moreDialogType) {
            "language" -> "Current language: English (Device default)."
            "about" -> "Child Guard keeps your child's device safe and connected to your parent account."
            "feedback" -> "Contact your parent administrator or support channel for assistance."
            else -> "To uninstall Child Guard, disable Device Admin in System Settings first or ask your parent."
        }
        AlertDialog(
            onDismissRequest = { moreDialogType = null },
            title = { Text(title, fontWeight = FontWeight.Bold) },
            text = { Text(body) },
            confirmButton = {
                TextButton(onClick = { moreDialogType = null }) {
                    Text("OK", color = BrandPurple)
                }
            }
        )
    }

    val boundLabel = storage.parentEmail?.takeIf { it.isNotBlank() } ?: "Parent Account"

    val basicPermissionsStatus = computeBasicPermissionsStatus(basicAudit)
    val allBasicEnabled = basicAudit.requiredItems.all { basicAudit.isItemSatisfied(it) }
    val (statusText, statusBg, statusFg) = when {
        monitoringState is MonitoringState.CredentialsRevoked ->
            Triple("Requires attention", Color(0xFFFEE2E2), Color(0xFFB91C1C))
        !allBasicEnabled ->
            Triple("Some functions are not enabled", Color(0xFFFEF3C7), Color(0xFFB45309))
        else ->
            Triple("Working normally", BrandPurple.copy(alpha = 0.10f), BrandPurple)
    }

    fun permissionStatusColors(status: String): Pair<Color, Color> = when (status) {
        "All enabled" -> Color(0xFFD1FAE5) to Color(0xFF047857)
        "Partially enabled" -> Color(0xFFFEF3C7) to Color(0xFFB45309)
        else -> Color(0xFFF1F5F9) to Color(0xFF64748B)
    }
    val (basicBadgeBg, basicBadgeFg) = permissionStatusColors(basicPermissionsStatus)
    val usageSafetyStatus = computeUsageSafetyStatus(usageSafetyGranted, usageSafetyTotal)
    val (usageSafetyBadgeBg, usageSafetyBadgeFg) = permissionStatusColors(usageSafetyStatus)

    Box(
        modifier = modifier
            .fillMaxSize()
            .background(Color(0xFFF8FAFC))
    ) {
        // Top purple gradient header backdrop
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(170.dp)
                .background(
                    Brush.verticalGradient(
                        colors = listOf(BrandPurple, BrandPurple.copy(alpha = 0.72f), Color(0xFFF8FAFC))
                    )
                )
        )

        Column(
            modifier = Modifier
                .fillMaxSize()
                .systemBarsPadding()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 16.dp, vertical = 10.dp)
        ) {
            // Top App Bar
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically
            ) {
                Text(
                    text = "Child Guard",
                    color = Color.White,
                    fontSize = 20.sp,
                    fontWeight = FontWeight.Bold,
                    modifier = Modifier.weight(1f)
                )
                Box {
                    IconButton(onClick = { showMoreMenu = true }) {
                        Icon(Icons.Default.MoreHoriz, contentDescription = "More", tint = Color.White)
                    }
                    DropdownMenu(
                        expanded = showMoreMenu,
                        onDismissRequest = { showMoreMenu = false },
                        containerColor = Color.White
                    ) {
                        DropdownMenuItem(
                            text = { Text("Language") },
                            leadingIcon = { Icon(Icons.Default.Language, contentDescription = null, tint = BrandPurple) },
                            onClick = { showMoreMenu = false; moreDialogType = "language" }
                        )
                        DropdownMenuItem(
                            text = { Text("About") },
                            leadingIcon = { Icon(Icons.Default.Info, contentDescription = null, tint = Color(0xFF0F172A)) },
                            onClick = { showMoreMenu = false; moreDialogType = "about" }
                        )
                        DropdownMenuItem(
                            text = { Text("Feedback") },
                            leadingIcon = { Icon(Icons.Default.EditNote, contentDescription = null, tint = Color(0xFF0F172A)) },
                            onClick = { showMoreMenu = false; moreDialogType = "feedback" }
                        )
                        DropdownMenuItem(
                            text = { Text("Uninstall") },
                            leadingIcon = { Icon(Icons.Default.DeleteOutline, contentDescription = null, tint = Color(0xFF0F172A)) },
                            onClick = { showMoreMenu = false; moreDialogType = "uninstall" }
                        )
                    }
                }
            }

            Spacer(Modifier.height(10.dp))

            // Bound Status Card
            DashboardSectionCard {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Box(
                        modifier = Modifier
                            .size(56.dp)
                            .clip(RoundedCornerShape(16.dp))
                            .background(BrandPurple.copy(alpha = 0.14f)),
                        contentAlignment = Alignment.Center
                    ) {
                        Icon(Icons.Default.VerifiedUser, contentDescription = null, tint = BrandPurple, modifier = Modifier.size(32.dp))
                    }
                    Spacer(Modifier.width(14.dp))
                    Column {
                        Text("Bound to", fontSize = 12.sp, color = Color(0xFF64748B))
                        Spacer(Modifier.height(2.dp))
                        Text(boundLabel, fontSize = 16.sp, fontWeight = FontWeight.SemiBold, color = Color(0xFF0F172A))
                        Spacer(Modifier.height(6.dp))
                        StatusPill(text = statusText, bg = statusBg, fg = statusFg)
                    }
                }
            }

            Spacer(Modifier.height(14.dp))

            // Important to-dos
            DashboardSectionCard(title = "Important to-dos") {
                DashboardRowItem(
                    icon = Icons.Default.Autorenew,
                    iconBg = Color(0xFF2563EB),
                    title = "Keep running in the background",
                    subtitle = if (hasViewedKeepRunning) "See more settings to keep this device running smoothly." else null,
                    badgeText = if (!hasViewedKeepRunning) "Not viewed" else null,
                    badgeBg = Color(0xFFFEF3C7),
                    badgeFg = Color(0xFFB45309),
                    onClick = {
                        storage.hasViewedKeepRunningGuide = true
                        hasViewedKeepRunning = true
                        showKeepaliveGuide = true
                    }
                )
                HorizontalDivider(color = Color(0xFFF1F5F9), modifier = Modifier.padding(vertical = 8.dp))
                DashboardRowItem(
                    icon = Icons.Default.RocketLaunch,
                    iconBg = Color(0xFF10B981),
                    title = "Allow auto-start",
                    subtitle = "Make sure the child app runs smoothly",
                    onClick = { openOemAutoStartSettings(context) }
                )
            }

            Spacer(Modifier.height(14.dp))

            // Manage permissions
            DashboardSectionCard(title = "Manage permissions") {
                DashboardRowItem(
                    icon = Icons.Default.VerifiedUser,
                    iconBg = Color(0xFF10B981),
                    title = "Basic permissions",
                    badgeText = basicPermissionsStatus,
                    badgeBg = basicBadgeBg,
                    badgeFg = basicBadgeFg,
                    onClick = onNavigateToBasicPermissions
                )
                HorizontalDivider(color = Color(0xFFF1F5F9), modifier = Modifier.padding(vertical = 8.dp))
                DashboardRowItem(
                    icon = Icons.Default.Shield,
                    iconBg = Color(0xFF2563EB),
                    title = "Usage safety access",
                    badgeText = usageSafetyStatus,
                    badgeBg = usageSafetyBadgeBg,
                    badgeFg = usageSafetyBadgeFg,
                    onClick = onNavigateToUsageSafety
                )
                HorizontalDivider(color = Color(0xFFF1F5F9), modifier = Modifier.padding(vertical = 8.dp))
                DashboardRowItem(
                    icon = Icons.Default.Notifications,
                    iconBg = Color(0xFF8B5CF6),
                    title = "App notifications",
                    subtitle = "Supervision status and setup alerts",
                    badgeText = if (ownNotificationsEnabled) "Enabled" else "Disabled",
                    badgeBg = if (ownNotificationsEnabled) Color(0xFFD1FAE5) else Color(0xFFF1F5F9),
                    badgeFg = if (ownNotificationsEnabled) Color(0xFF047857) else Color(0xFF64748B),
                    onClick = { openAppNotificationSettingsResult(context) }
                )
            }

            Spacer(Modifier.height(14.dp))

            // Hidden settings
            DashboardSectionCard(title = "Hidden settings") {
                DashboardRowItem(
                    icon = Icons.Default.Security,
                    iconBg = BrandPurple,
                    title = "Child Guard Icon",
                    badgeText = if (isIconHidden) "Hidden" else "Unhidden",
                    badgeBg = if (isIconHidden) Color(0xFFD1FAE5) else Color(0xFFFEF3C7),
                    badgeFg = if (isIconHidden) Color(0xFF047857) else Color(0xFFB45309),
                    onClick = onNavigateToHideIcon
                )
            }

            Spacer(Modifier.height(14.dp))

            // Extended features
            DashboardSectionCard(title = "Extended features") {
                DashboardRowItem(
                    icon = Icons.Default.Brush,
                    iconBg = BrandPurple,
                    title = "Live Painting",
                    onClick = { showLivePainting = true }
                )
                HorizontalDivider(color = Color(0xFFF1F5F9), modifier = Modifier.padding(vertical = 8.dp))
                val (screenTimeSubtitle, stBadge) = when (val st = screenTimeState) {
                    DailyScreenTimeState.Inactive ->
                        "Tap to review disclosure & enable aggregate summary" to
                            Triple("Off", Color(0xFFF1F5F9), Color(0xFF64748B))
                    DailyScreenTimeState.PermissionDenied ->
                        "Usage Access permission required in Settings" to
                            Triple("Permission required", Color(0xFFFEF3C7), Color(0xFFB45309))
                    DailyScreenTimeState.VerificationUnavailable ->
                        "Usage Access status could not be verified" to
                            Triple("Unavailable", Color(0xFFF1F5F9), Color(0xFF64748B))
                    DailyScreenTimeState.Loading ->
                        "Checking aggregate app foreground today..." to
                            Triple("Loading", Color(0xFFE0F2FE), Color(0xFF0369A1))
                    DailyScreenTimeState.DataUnavailable,
                    DailyScreenTimeState.QueryFailed ->
                        "Aggregate usage data is currently unavailable" to
                            Triple("Unavailable", Color(0xFFF1F5F9), Color(0xFF64748B))
                    is DailyScreenTimeState.Available -> {
                        val sub = if (st.totalAppForegroundMinutesToday == 0L) {
                            "App foreground today: 0 minutes (aggregate)"
                        } else {
                            "App foreground today: ${st.totalAppForegroundMinutesToday} min (${st.activeAppsToday} apps, aggregate)"
                        }
                        sub to Triple("Active", Color(0xFFD1FAE5), Color(0xFF047857))
                    }
                }
                val (stBadgeText, stBadgeBg, stBadgeFg) = stBadge
                DashboardRowItem(
                    icon = Icons.Default.AccessTime,
                    iconBg = Color(0xFF0EA5E9),
                    title = "Daily screen time",
                    subtitle = screenTimeSubtitle,
                    badgeText = stBadgeText,
                    badgeBg = stBadgeBg,
                    badgeFg = stBadgeFg,
                    onClick = {
                        if (!usageAccessAuthorized) {
                            showScreenTimeDisclosure = true
                        } else {
                            showScreenTimeManageDialog = true
                        }
                    }
                )
            }

            Spacer(Modifier.height(24.dp))
        }
    }
}

@Composable
private fun DashboardSectionCard(
    title: String? = null,
    content: @Composable ColumnScope.() -> Unit
) {
    Surface(
        modifier = Modifier.fillMaxWidth(),
        shape = RoundedCornerShape(16.dp),
        color = Color.White,
        border = BorderStroke(1.dp, Color(0xFFF1F5F9))
    ) {
        Column(modifier = Modifier.padding(16.dp)) {
            if (title != null) {
                Text(title, fontWeight = FontWeight.Bold, fontSize = 15.sp, color = Color(0xFF0F172A))
                Spacer(Modifier.height(12.dp))
            }
            content()
        }
    }
}

@Composable
private fun StatusPill(text: String, bg: Color, fg: Color) {
    Box(
        modifier = Modifier
            .clip(RoundedCornerShape(6.dp))
            .background(bg)
            .padding(horizontal = 8.dp, vertical = 3.dp)
    ) {
        Text(text = text, fontSize = 11.sp, fontWeight = FontWeight.Medium, color = fg)
    }
}

@Composable
private fun DashboardRowItem(
    icon: ImageVector,
    iconBg: Color,
    title: String,
    subtitle: String? = null,
    badgeText: String? = null,
    badgeBg: Color = Color(0xFFFEF3C7),
    badgeFg: Color = Color(0xFFB45309),
    onClick: () -> Unit
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onClick)
            .padding(vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Box(
            modifier = Modifier
                .size(34.dp)
                .clip(RoundedCornerShape(10.dp))
                .background(iconBg),
            contentAlignment = Alignment.Center
        ) {
            Icon(icon, contentDescription = null, tint = Color.White, modifier = Modifier.size(19.dp))
        }
        Spacer(Modifier.width(12.dp))
        Column(modifier = Modifier.weight(1f)) {
            Text(title, fontSize = 14.sp, fontWeight = FontWeight.Medium, color = Color(0xFF0F172A))
            if (subtitle != null) {
                Spacer(Modifier.height(2.dp))
                Text(subtitle, fontSize = 12.sp, color = Color(0xFF94A3B8))
            }
            if (badgeText != null) {
                Spacer(Modifier.height(4.dp))
                StatusPill(text = badgeText, bg = badgeBg, fg = badgeFg)
            }
        }
        Icon(
            imageVector = Icons.AutoMirrored.Filled.KeyboardArrowRight,
            contentDescription = null,
            tint = Color(0xFF94A3B8)
        )
    }
}

private data class PaintStroke(val points: List<Offset>, val color: Color)

@Composable
private fun LivePaintingScreen(onBack: () -> Unit) {
    val strokes = remember { mutableStateListOf<PaintStroke>() }
    var currentPoints by remember { mutableStateOf<List<Offset>>(emptyList()) }
    var activeColor by remember { mutableStateOf(BrandPurple) }
    val palette = listOf(BrandPurple, Color(0xFFEF4444), Color(0xFF10B981), Color(0xFF2563EB), Color(0xFFF59E0B))

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(Color(0xFFF8FAFC))
            .systemBarsPadding()
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .background(Color.White)
                .padding(horizontal = 8.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            IconButton(onClick = onBack) {
                Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "Back", tint = Color(0xFF0F172A))
            }
            Text(
                text = "Live Painting",
                fontWeight = FontWeight.Bold,
                fontSize = 18.sp,
                color = Color(0xFF0F172A),
                modifier = Modifier.weight(1f)
            )
            TextButton(onClick = { strokes.clear(); currentPoints = emptyList() }) {
                Text("Clear", color = BrandPurple, fontWeight = FontWeight.SemiBold)
            }
        }
        HorizontalDivider(color = Color(0xFFE2E8F0))
        Surface(
            modifier = Modifier
                .fillMaxWidth()
                .weight(1f)
                .padding(16.dp),
            shape = RoundedCornerShape(18.dp),
            color = Color.White,
            border = BorderStroke(1.dp, Color(0xFFE2E8F0))
        ) {
            Canvas(
                modifier = Modifier
                    .fillMaxSize()
                    .pointerInput(activeColor) {
                        detectDragGestures(
                            onDragStart = { offset -> currentPoints = listOf(offset) },
                            onDrag = { change, _ ->
                                change.consume()
                                currentPoints = currentPoints + change.position
                            },
                            onDragEnd = {
                                if (currentPoints.isNotEmpty()) {
                                    strokes.add(PaintStroke(currentPoints, activeColor))
                                    currentPoints = emptyList()
                                }
                            }
                        )
                    }
            ) {
                fun drawPoints(pts: List<Offset>, color: Color) {
                    if (pts.isEmpty()) return
                    val path = Path().apply {
                        moveTo(pts.first().x, pts.first().y)
                        pts.drop(1).forEach { lineTo(it.x, it.y) }
                    }
                    drawPath(
                        path = path,
                        color = color,
                        style = Stroke(width = 10f, cap = StrokeCap.Round, join = StrokeJoin.Round)
                    )
                }
                strokes.forEach { drawPoints(it.points, it.color) }
                drawPoints(currentPoints, activeColor)
            }
        }
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(bottom = 20.dp),
            horizontalArrangement = Arrangement.Center,
            verticalAlignment = Alignment.CenterVertically
        ) {
            palette.forEach { c ->
                val selected = c == activeColor
                Box(
                    modifier = Modifier
                        .padding(horizontal = 8.dp)
                        .size(if (selected) 34.dp else 28.dp)
                        .clip(CircleShape)
                        .background(c)
                        .clickable { activeColor = c }
                )
            }
        }
    }
}


@Composable
private fun KeepaliveGuideScreen(onBack: () -> Unit) {
    BackHandler(onBack = onBack)
    val context = LocalContext.current
    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(Color(0xFFF8FAFC))
            .systemBarsPadding()
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .background(Color.White)
                .padding(horizontal = 8.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            IconButton(onClick = onBack) {
                Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "Back", tint = Color(0xFF0F172A))
            }
            Text(
                text = "Keepalive Settings",
                fontWeight = FontWeight.Bold,
                fontSize = 18.sp,
                color = Color(0xFF0F172A)
            )
        }
        HorizontalDivider(color = Color(0xFFE2E8F0))
        Column(
            modifier = Modifier
                .fillMaxSize()
                .verticalScroll(rememberScrollState())
                .padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp)
        ) {
            DashboardSectionCard(title = "Keep running in the background") {
                Text(
                    text = "To prevent the system from stopping Child Guard in the background, complete these steps:",
                    fontSize = 13.sp,
                    lineHeight = 19.sp,
                    color = Color(0xFF475569)
                )
                Spacer(Modifier.height(12.dp))
                Text("1. Unrestricted Battery Usage", fontWeight = FontWeight.SemiBold, fontSize = 14.sp, color = Color(0xFF0F172A))
                Text(
                    text = "Set Child Guard battery usage to \"Unrestricted\" so background monitoring stays active.",
                    fontSize = 13.sp,
                    lineHeight = 18.sp,
                    color = Color(0xFF475569)
                )
                Spacer(Modifier.height(10.dp))
                Text("2. Allow Auto-Start", fontWeight = FontWeight.SemiBold, fontSize = 14.sp, color = Color(0xFF0F172A))
                Text(
                    text = "Enable Auto-start / Associated startup in device settings if your device provides it.",
                    fontSize = 13.sp,
                    lineHeight = 18.sp,
                    color = Color(0xFF475569)
                )
                Spacer(Modifier.height(10.dp))
                Text("3. Lock in Recent Apps", fontWeight = FontWeight.SemiBold, fontSize = 14.sp, color = Color(0xFF0F172A))
                Text(
                    text = "Open Recent Apps and lock Child Guard so clearing recents does not terminate protection.",
                    fontSize = 13.sp,
                    lineHeight = 18.sp,
                    color = Color(0xFF475569)
                )
            }
            Button(
                onClick = {
                    val intent = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                        Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:${context.packageName}"))
                    } else {
                        Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${context.packageName}"))
                    }
                    com.parentalcontrol.child.permissions.safeLaunchSettingsIntentResult(context, intent)
                },
                modifier = Modifier.fillMaxWidth().height(48.dp),
                shape = RoundedCornerShape(24.dp),
                colors = ButtonDefaults.buttonColors(containerColor = BrandPurple)
            ) {
                Text("Allow Unrestricted Battery", fontWeight = FontWeight.Bold)
            }
            OutlinedButton(
                onClick = { openOemAutoStartSettings(context) },
                modifier = Modifier.fillMaxWidth().height(48.dp),
                shape = RoundedCornerShape(24.dp),
                border = BorderStroke(1.dp, BrandPurple)
            ) {
                Text("Open Auto-Start / App Settings", color = BrandPurple, fontWeight = FontWeight.SemiBold)
            }
        }
    }
}
