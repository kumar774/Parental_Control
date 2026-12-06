package com.parentalcontrol.child.permissions

import android.Manifest
import android.app.ActivityManager
import android.app.AppOpsManager
import android.app.admin.DevicePolicyManager
import android.app.usage.UsageStatsManager
import android.content.ActivityNotFoundException
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.os.Process
import android.provider.Settings
import android.telephony.TelephonyManager
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import com.parentalcontrol.child.admin.ChildDeviceAdminReceiver
import com.parentalcontrol.child.network.ChildRestClient
import com.parentalcontrol.child.service.ChildAccessibilityService
import com.parentalcontrol.child.storage.DeviceStorage
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONArray
import org.json.JSONObject
import java.security.MessageDigest

private val permissionSyncMutex = Mutex()

internal val AUTO_START_OEMS = setOf("xiaomi", "redmi", "poco", "oppo", "realme", "oneplus", "vivo", "iqoo", "huawei", "honor")

private val OEM_AUTO_START_CANDIDATES = listOf(
    ComponentName("com.iqoo.secure", "com.iqoo.secure.ui.phoneoptimize.AddWhiteListActivity"),
    ComponentName("com.vivo.permissionmanager", "com.vivo.permissionmanager.activity.BgStartUpManagerActivity"),
    ComponentName("com.miui.securitycenter", "com.miui.permcenter.autostart.AutoStartManagementActivity"),
    ComponentName("com.coloros.safecenter", "com.coloros.safecenter.permission.startup.StartupAppListActivity"),
    ComponentName("com.oplus.safecenter", "com.oplus.safecenter.startupapp.StartupAppListActivity"),
    ComponentName("com.huawei.systemmanager", "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity")
)

internal fun findOemAutoStartIntent(context: Context): Intent? {
    for (component in OEM_AUTO_START_CANDIDATES) {
        val intent = Intent().setComponent(component).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        if (intent.resolveActivity(context.packageManager) != null) {
            return intent
        }
    }
    return null
}

internal fun hasOemAutoStartSetting(context: Context): Boolean = findOemAutoStartIntent(context) != null

internal fun safeLaunchSettingsIntentResult(
    context: Context,
    intent: Intent,
    launcher: ((Intent) -> Unit)? = null
): SettingsLaunchOutcome {
    val prepared = Intent(intent).apply {
        if (launcher == null) addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    }
    var primarySecurityError = false
    if (prepared.resolveActivity(context.packageManager) != null) {
        try {
            if (launcher != null) launcher(prepared) else context.startActivity(prepared)
            return SettingsLaunchOutcome.OPENED_REQUESTED
        } catch (_: SecurityException) {
            primarySecurityError = true
        } catch (_: ActivityNotFoundException) {
            // Fall through to App Details fallback
        }
    }
    val fallback = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${context.packageName}"))
        .apply { if (launcher == null) addFlags(Intent.FLAG_ACTIVITY_NEW_TASK) }
    if (fallback.resolveActivity(context.packageManager) != null) {
        val fallbackLaunched = try {
            if (launcher != null) launcher(fallback) else context.startActivity(fallback)
            true
        } catch (_: SecurityException) {
            return SettingsLaunchOutcome.SECURITY_RESTRICTED
        } catch (_: ActivityNotFoundException) {
            false
        }
        if (fallbackLaunched) return SettingsLaunchOutcome.OPENED_FALLBACK_APP_DETAILS
    }
    return if (primarySecurityError) {
        SettingsLaunchOutcome.SECURITY_RESTRICTED
    } else {
        SettingsLaunchOutcome.UNAVAILABLE_ACTIVITY
    }
}

internal fun safeLaunchSettingsIntent(
    context: Context,
    intent: Intent,
    launcher: ((Intent) -> Unit)? = null
): Boolean = safeLaunchSettingsIntentResult(context, intent, launcher) == SettingsLaunchOutcome.OPENED_REQUESTED

internal fun openOemAutoStartSettingsResult(context: Context): SettingsLaunchOutcome {
    val oemIntent = findOemAutoStartIntent(context)
    if (oemIntent != null) {
        return safeLaunchSettingsIntentResult(context, oemIntent)
    }
    return safeLaunchSettingsIntentResult(
        context,
        Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${context.packageName}"))
    ).let { outcome ->
        if (outcome == SettingsLaunchOutcome.OPENED_REQUESTED) {
            SettingsLaunchOutcome.OPENED_FALLBACK_APP_DETAILS
        } else {
            outcome
        }
    }
}

internal fun openOemAutoStartSettings(context: Context): Boolean =
    openOemAutoStartSettingsResult(context) == SettingsLaunchOutcome.OPENED_REQUESTED

internal fun isOwnNotificationsEnabled(context: Context): Boolean =
    NotificationManagerCompat.from(context).areNotificationsEnabled()

internal fun openAppNotificationSettingsResult(context: Context): SettingsLaunchOutcome {
    val intent = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
            putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
        }
    } else {
        Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${context.packageName}"))
    }
    return safeLaunchSettingsIntentResult(context, intent)
}

internal fun buildDeviceCompatibilityProfile(
    context: Context,
    storage: DeviceStorage? = null
): DeviceCompatibilityProfile {
    val pm = context.packageManager
    val hasTelephony = pm.hasSystemFeature(PackageManager.FEATURE_TELEPHONY)
    val tm = context.getSystemService(Context.TELEPHONY_SERVICE) as? TelephonyManager
    val hasVoiceCalling = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        pm.hasSystemFeature(PackageManager.FEATURE_TELEPHONY_CALLING) || (hasTelephony && (tm?.isVoiceCapable != false))
    } else {
        hasTelephony && (tm?.isVoiceCapable ?: true)
    }
    val hasSmsCapability = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        pm.hasSystemFeature(PackageManager.FEATURE_TELEPHONY_MESSAGING) || (hasTelephony && (tm?.isSmsCapable ?: true))
    } else {
        hasTelephony && (tm?.isSmsCapable ?: true)
    }
    val am = context.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager
    val targetSdk = runCatching { context.applicationInfo.targetSdkVersion }.getOrDefault(Build.VERSION_CODES.VANILLA_ICE_CREAM)
    val hasLocation = pm.hasSystemFeature(PackageManager.FEATURE_LOCATION) ||
        pm.hasSystemFeature(PackageManager.FEATURE_LOCATION_GPS) ||
        pm.hasSystemFeature(PackageManager.FEATURE_LOCATION_NETWORK)
    return DeviceCompatibilityProfile(
        sdkInt = Build.VERSION.SDK_INT,
        targetSdk = targetSdk,
        manufacturer = Build.MANUFACTURER.orEmpty(),
        hasCamera = pm.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY),
        hasMicrophone = pm.hasSystemFeature(PackageManager.FEATURE_MICROPHONE),
        hasLocationHardware = hasLocation,
        hasTelephony = hasTelephony,
        hasVoiceCalling = hasVoiceCalling,
        hasSmsCapability = hasSmsCapability,
        isLowRamDevice = am?.isLowRamDevice == true,
        hasAutoStartSetting = hasOemAutoStartSetting(context),
        isUsageAccessFeatureEnabled = true,
        isUsageAccessAuthorized = storage?.isUsageAccessAuthorized == true
    )
}

internal fun hasUsageAccessPermissionStatus(context: Context): PermissionGrantStatus {
    val appOps = context.getSystemService(Context.APP_OPS_SERVICE) as? AppOpsManager
        ?: return PermissionGrantStatus.UNKNOWN
    return try {
        val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            appOps.unsafeCheckOpNoThrow(AppOpsManager.OPSTR_GET_USAGE_STATS, Process.myUid(), context.packageName)
        } else {
            @Suppress("DEPRECATION")
            appOps.checkOpNoThrow(AppOpsManager.OPSTR_GET_USAGE_STATS, Process.myUid(), context.packageName)
        }
        val granted = if (mode == AppOpsManager.MODE_DEFAULT) {
            ContextCompat.checkSelfPermission(context, "android.permission.PACKAGE_USAGE_STATS") ==
                PackageManager.PERMISSION_GRANTED
        } else {
            mode == AppOpsManager.MODE_ALLOWED
        }
        if (granted) PermissionGrantStatus.GRANTED else PermissionGrantStatus.DENIED
    } catch (_: SecurityException) {
        PermissionGrantStatus.UNKNOWN
    }
}

internal fun hasUsageAccessPermission(context: Context): Boolean =
    hasUsageAccessPermissionStatus(context) == PermissionGrantStatus.GRANTED

internal fun withdrawUsageAccessAuthorization(storage: DeviceStorage) {
    storage.isUsageAccessAuthorized = false
    storage.pendingPermissionSync = true
}

/**
 * Aggregates app foreground durations from [UsageStatsManager.queryUsageStats] bucket entries.
 * Per Android docs, `INTERVAL_DAILY` returns system-bucketed intervals intersecting `[begin, end]`,
 * and summed app foreground durations represent aggregate app foreground time rather than exact
 * device screen-on time (e.g., split-screen or overlapping surfaces).
 */
internal fun aggregateDailyAppForegroundDurations(
    entries: List<Pair<String, Long>>?
): DailyScreenTimeState {
    if (entries == null) return DailyScreenTimeState.DataUnavailable
    val byPackage = LinkedHashMap<String, Long>()
    for ((pkg, durationMs) in entries) {
        if (durationMs > 0L) {
            byPackage[pkg] = (byPackage[pkg] ?: 0L) + durationMs
        }
    }
    val totalMinutes = byPackage.values.sum() / 60_000L
    return DailyScreenTimeState.Available(
        totalAppForegroundMinutesToday = totalMinutes,
        activeAppsToday = byPackage.size
    )
}

internal fun queryDailyScreenTimeState(
    context: Context?,
    storage: DeviceStorage,
    permissionStatusOverride: PermissionGrantStatus? = null,
    statsFetcher: ((Long, Long) -> List<Pair<String, Long>>?)? = null
): DailyScreenTimeState {
    if (!storage.isUsageAccessAuthorized) return DailyScreenTimeState.Inactive
    val effectiveStatus = permissionStatusOverride
        ?: hasUsageAccessPermissionStatus(requireNotNull(context))
    when (effectiveStatus) {
        PermissionGrantStatus.DENIED -> return DailyScreenTimeState.PermissionDenied
        PermissionGrantStatus.UNKNOWN -> return DailyScreenTimeState.VerificationUnavailable
        PermissionGrantStatus.GRANTED,
        PermissionGrantStatus.PARTIAL,
        PermissionGrantStatus.MANUALLY_CONFIRMED -> Unit
    }
    val nowMs = System.currentTimeMillis()
    val cal = java.util.Calendar.getInstance(java.util.TimeZone.getDefault()).apply {
        timeInMillis = nowMs
        set(java.util.Calendar.HOUR_OF_DAY, 0)
        set(java.util.Calendar.MINUTE, 0)
        set(java.util.Calendar.SECOND, 0)
        set(java.util.Calendar.MILLISECOND, 0)
    }
    val entries = try {
        if (statsFetcher != null) {
            statsFetcher(cal.timeInMillis, nowMs)
        } else {
            val usm = requireNotNull(context).getSystemService(Context.USAGE_STATS_SERVICE) as? UsageStatsManager
                ?: return DailyScreenTimeState.DataUnavailable
            usm.queryUsageStats(UsageStatsManager.INTERVAL_DAILY, cal.timeInMillis, nowMs)
                ?.map { it.packageName to it.totalTimeInForeground }
        }
    } catch (_: Throwable) {
        return DailyScreenTimeState.QueryFailed
    }
    return aggregateDailyAppForegroundDurations(entries)
}

internal fun resolveAutoStartStatus(
    manufacturer: String,
    hasAutoStartSetting: Boolean,
    isAutoStartConfirmed: Boolean
): AutoStartStatus = when {
    hasAutoStartSetting && isAutoStartConfirmed -> AutoStartStatus.MANUALLY_CONFIRMED
    hasAutoStartSetting -> AutoStartStatus.AVAILABLE_UNVERIFIABLE
    manufacturer.trim().lowercase() in AUTO_START_OEMS -> AutoStartStatus.UNKNOWN
    else -> AutoStartStatus.NOT_APPLICABLE
}

internal fun buildPermissionAuditResult(
    profile: DeviceCompatibilityProfile,
    grantedItems: Set<ChildPermissionId>,
    skippedNames: Set<String> = emptySet(),
    isAutoStartConfirmed: Boolean = ChildPermissionId.AUTO_START in grantedItems,
    autoStartStatusOverride: AutoStartStatus? = null
): PermissionAuditResult {
    val visible = linkedSetOf(
        ChildPermissionId.ACCESSIBILITY,
        ChildPermissionId.OVERLAY,
        ChildPermissionId.BATTERY_OPTIMIZATION,
        ChildPermissionId.DEVICE_ADMIN
    )
    if (profile.hasCamera && profile.isCameraFeatureEnabled) visible += ChildPermissionId.CAMERA
    if (profile.hasMicrophone && profile.isMicrophoneFeatureEnabled) visible += ChildPermissionId.MICROPHONE
    // Official Android docs: NotificationListenerService is restricted on low-RAM devices running Android 10 (Q) and earlier.
    if (!(profile.isLowRamDevice && profile.sdkInt <= Build.VERSION_CODES.Q)) {
        visible += ChildPermissionId.NOTIFICATIONS_ACCESS
    }
    if (profile.sdkInt >= Build.VERSION_CODES.TIRAMISU) {
        visible += ChildPermissionId.POST_NOTIFICATIONS
    }
    if (profile.hasLocationHardware && profile.isLocationFeatureEnabled) visible += ChildPermissionId.LOCATION
    if (profile.sdkInt >= Build.VERSION_CODES.Q && profile.isActivityRecognitionFeatureEnabled) {
        visible += ChildPermissionId.ACTIVITY_RECOGNITION
    }
    val usageAccessActive = profile.isUsageAccessFeatureEnabled && profile.isUsageAccessAuthorized
    if (usageAccessActive) visible += ChildPermissionId.USAGE_ACCESS

    val autoStartStatus = autoStartStatusOverride ?: resolveAutoStartStatus(
        manufacturer = profile.manufacturer,
        hasAutoStartSetting = profile.hasAutoStartSetting,
        isAutoStartConfirmed = isAutoStartConfirmed
    )
    val autoStartActionable = autoStartStatus in setOf(
        AutoStartStatus.AVAILABLE_UNVERIFIABLE,
        AutoStartStatus.MANUALLY_CONFIRMED,
        AutoStartStatus.VERIFIED_ENABLED,
        AutoStartStatus.VERIFIED_DISABLED
    )
    if (autoStartActionable) {
        visible += ChildPermissionId.AUTO_START
    }
    // Keep grantedItems strictly for genuine system-verified grants; manual auto-start confirmation stays in autoStartStatus.
    val systemGranted = buildSet {
        addAll((grantedItems - ChildPermissionId.AUTO_START) intersect visible)
        if (autoStartStatus == AutoStartStatus.VERIFIED_ENABLED) {
            add(ChildPermissionId.AUTO_START)
        }
    }
    val skipped = ChildPermissionId.entries.filterTo(mutableSetOf()) {
        it.name in skippedNames &&
            it in visible &&
            it !in systemGranted &&
            !(it == ChildPermissionId.AUTO_START && autoStartStatus == AutoStartStatus.MANUALLY_CONFIRMED)
    }
    val required = buildSet {
        addAll(visible)
        if (!profile.isOwnNotificationRequired) {
            remove(ChildPermissionId.POST_NOTIFICATIONS)
        }
    }
    return PermissionAuditResult(
        visibleItems = visible,
        grantedItems = systemGranted,
        skippedItems = skipped,
        autoStartStatus = autoStartStatus,
        requiredItems = required
    )
}

internal fun buildPermissionAuditResult(
    sdkInt: Int,
    manufacturer: String,
    grantedItems: Set<ChildPermissionId>,
    skippedNames: Set<String> = emptySet(),
    hasAutoStartSetting: Boolean = manufacturer.trim().lowercase() in AUTO_START_OEMS,
    isAutoStartConfirmed: Boolean = ChildPermissionId.AUTO_START in grantedItems,
    autoStartStatusOverride: AutoStartStatus? = null
): PermissionAuditResult = buildPermissionAuditResult(
    profile = DeviceCompatibilityProfile(
        sdkInt = sdkInt,
        manufacturer = manufacturer,
        hasAutoStartSetting = hasAutoStartSetting
    ),
    grantedItems = grantedItems,
    skippedNames = skippedNames,
    isAutoStartConfirmed = isAutoStartConfirmed,
    autoStartStatusOverride = autoStartStatusOverride
)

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
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
        ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
    ) {
        granted += ChildPermissionId.POST_NOTIFICATIONS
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
    val dpm = context.getSystemService(Context.DEVICE_POLICY_SERVICE) as? DevicePolicyManager
    if (dpm?.isAdminActive(ComponentName(context, ChildDeviceAdminReceiver::class.java)) == true) {
        granted += ChildPermissionId.DEVICE_ADMIN
    }

    val profile = buildDeviceCompatibilityProfile(context, storage)
    if (profile.isUsageAccessFeatureEnabled && profile.isUsageAccessAuthorized && hasUsageAccessPermission(context)) {
        granted += ChildPermissionId.USAGE_ACCESS
    }
    val autoStartConfirmed = profile.hasAutoStartSetting && storage.isAutoStartConfirmed

    // Clear stale skip entries only after actual audit confirms a genuine grant (or confirmed manual auto-start).
    val handledNames = buildSet {
        granted.forEach { add(it.name) }
        if (autoStartConfirmed) add(ChildPermissionId.AUTO_START.name)
    }
    val newlyClearedSkips = handledNames intersect storage.skippedPermissions
    if (newlyClearedSkips.isNotEmpty()) {
        storage.skippedPermissions = storage.skippedPermissions - newlyClearedSkips
        storage.skipHistoryInitialized = true
        storage.pendingPermissionSync = true
    }

    return buildPermissionAuditResult(
        profile = profile,
        grantedItems = granted,
        skippedNames = storage.skippedPermissions,
        isAutoStartConfirmed = autoStartConfirmed
    )
}

internal fun filterChecklistGroupItems(
    group: PermissionGroupSpec,
    audit: PermissionAuditResult,
    isFromDashboard: Boolean
): List<ChildPermissionId> = group.items.filter { item ->
    val inScope = if (isFromDashboard) item in audit.visibleItems else item in audit.requiredItems
    inScope && !audit.isItemSatisfied(item) && (isFromDashboard || item !in audit.skippedItems)
}

internal fun buildAutoPromptQueue(audit: PermissionAuditResult): List<ChildPermissionId> {
    val orderedRuntime = listOf(
        ChildPermissionId.CAMERA,
        ChildPermissionId.MICROPHONE,
        ChildPermissionId.LOCATION,
        ChildPermissionId.ACTIVITY_RECOGNITION,
        ChildPermissionId.POST_NOTIFICATIONS
    )
    return orderedRuntime.filter {
        it in audit.requiredItems && it !in audit.grantedItems && it !in audit.skippedItems
    }
}

internal fun applicableUsageSafetyItems(context: Context): List<UsageSafetyPermissionId> {
    val profile = buildDeviceCompatibilityProfile(context)
    return UsageSafetyPermissionId.entries.filter { it.isApplicable(profile) }
}

internal fun usageSafetyGrantedCount(context: Context): Int =
    applicableUsageSafetyItems(context).count { it.isGranted(context) }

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

internal fun buildPermissionReportEntries(context: Context, storage: DeviceStorage): List<PermissionReportEntry> {
    val profile = buildDeviceCompatibilityProfile(context, storage)
    val audit = auditChildPermissions(context, storage)
    val skipped = storage.skippedPermissions
    val hasPartialLocation = ChildPermissionId.LOCATION in audit.visibleItems &&
        ChildPermissionId.LOCATION !in audit.grantedItems &&
        (ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED ||
            ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED)
    val basicEntries = ChildPermissionId.entries.map { perm ->
        when (perm) {
            ChildPermissionId.AUTO_START -> when (audit.autoStartStatus) {
                AutoStartStatus.NOT_APPLICABLE -> PermissionReportEntry(
                    permission = perm.name,
                    applicability = PermissionApplicability.NOT_APPLICABLE,
                    grantStatus = PermissionGrantStatus.UNKNOWN,
                    skippedDuringSetup = false,
                    verificationType = PermissionVerificationType.NOT_APPLICABLE
                )
                AutoStartStatus.UNKNOWN -> PermissionReportEntry(
                    permission = perm.name,
                    applicability = PermissionApplicability.UNKNOWN,
                    grantStatus = PermissionGrantStatus.UNKNOWN,
                    skippedDuringSetup = false,
                    verificationType = PermissionVerificationType.UNKNOWN
                )
                AutoStartStatus.MANUALLY_CONFIRMED -> PermissionReportEntry(
                    permission = perm.name,
                    applicability = PermissionApplicability.APPLICABLE,
                    grantStatus = PermissionGrantStatus.MANUALLY_CONFIRMED,
                    skippedDuringSetup = false,
                    verificationType = PermissionVerificationType.MANUAL_CONFIRMATION
                )
                AutoStartStatus.AVAILABLE_UNVERIFIABLE -> PermissionReportEntry(
                    permission = perm.name,
                    applicability = PermissionApplicability.APPLICABLE,
                    grantStatus = PermissionGrantStatus.UNKNOWN,
                    skippedDuringSetup = perm.name in skipped,
                    verificationType = PermissionVerificationType.OEM_SETTINGS
                )
                AutoStartStatus.VERIFIED_ENABLED -> PermissionReportEntry(
                    permission = perm.name,
                    applicability = PermissionApplicability.APPLICABLE,
                    grantStatus = PermissionGrantStatus.GRANTED,
                    skippedDuringSetup = false,
                    verificationType = PermissionVerificationType.OEM_SETTINGS
                )
                AutoStartStatus.VERIFIED_DISABLED -> PermissionReportEntry(
                    permission = perm.name,
                    applicability = PermissionApplicability.APPLICABLE,
                    grantStatus = PermissionGrantStatus.DENIED,
                    skippedDuringSetup = perm.name in skipped,
                    verificationType = PermissionVerificationType.OEM_SETTINGS
                )
            }
            ChildPermissionId.LOCATION -> {
                val applicable = perm in audit.visibleItems
                val isGranted = perm in audit.grantedItems
                PermissionReportEntry(
                    permission = perm.name,
                    applicability = if (applicable) PermissionApplicability.APPLICABLE else PermissionApplicability.NOT_APPLICABLE,
                    grantStatus = when {
                        !applicable -> PermissionGrantStatus.UNKNOWN
                        isGranted -> PermissionGrantStatus.GRANTED
                        hasPartialLocation -> PermissionGrantStatus.PARTIAL
                        else -> PermissionGrantStatus.DENIED
                    },
                    skippedDuringSetup = applicable && !isGranted && perm.name in skipped,
                    verificationType = if (applicable) PermissionVerificationType.ANDROID_SYSTEM else PermissionVerificationType.NOT_APPLICABLE
                )
            }
            ChildPermissionId.USAGE_ACCESS -> {
                val applicable = perm in audit.visibleItems
                val status = if (!applicable) {
                    PermissionGrantStatus.UNKNOWN
                } else {
                    hasUsageAccessPermissionStatus(context)
                }
                PermissionReportEntry(
                    permission = perm.name,
                    applicability = if (applicable) PermissionApplicability.APPLICABLE else PermissionApplicability.NOT_APPLICABLE,
                    grantStatus = status,
                    skippedDuringSetup = applicable && status != PermissionGrantStatus.GRANTED && perm.name in skipped,
                    verificationType = if (applicable) PermissionVerificationType.ANDROID_SYSTEM else PermissionVerificationType.NOT_APPLICABLE
                )
            }
            else -> {
                val applicable = perm in audit.visibleItems
                val isGranted = perm in audit.grantedItems
                PermissionReportEntry(
                    permission = perm.name,
                    applicability = if (applicable) PermissionApplicability.APPLICABLE else PermissionApplicability.NOT_APPLICABLE,
                    grantStatus = when {
                        !applicable -> PermissionGrantStatus.UNKNOWN
                        isGranted -> PermissionGrantStatus.GRANTED
                        else -> PermissionGrantStatus.DENIED
                    },
                    skippedDuringSetup = applicable && !isGranted && perm.name in skipped,
                    verificationType = if (applicable) PermissionVerificationType.ANDROID_SYSTEM else PermissionVerificationType.NOT_APPLICABLE
                )
            }
        }
    }
    val usageEntries = UsageSafetyPermissionId.entries.map { perm ->
        val applicable = perm.isApplicable(profile)
        val status = if (applicable) perm.grantStatus(context) else PermissionGrantStatus.UNKNOWN
        PermissionReportEntry(
            permission = perm.name,
            applicability = if (applicable) PermissionApplicability.APPLICABLE else PermissionApplicability.NOT_APPLICABLE,
            grantStatus = status,
            skippedDuringSetup = applicable && status != PermissionGrantStatus.GRANTED && perm.name in skipped,
            verificationType = if (applicable) PermissionVerificationType.ANDROID_SYSTEM else PermissionVerificationType.NOT_APPLICABLE
        )
    }
    return (basicEntries + usageEntries).sortedBy { it.permission }
}

internal fun computePermissionSnapshotHash(
    entries: List<PermissionReportEntry>,
    skippedPermissions: Set<String>
): String {
    val canonical = buildString {
        entries.sortedBy { it.permission }.forEach {
            append(it.permission).append(':')
                .append(it.applicability.name).append(':')
                .append(it.grantStatus.name).append(':')
                .append(it.skippedDuringSetup).append(';')
        }
        append('|')
        append(skippedPermissions.sorted().joinToString(","))
    }
    val digest = MessageDigest.getInstance("SHA-256").digest(canonical.toByteArray(Charsets.UTF_8))
    return digest.joinToString("") { "%02x".format(it) }
}

internal suspend fun syncPermissionsWithBackend(context: Context, storage: DeviceStorage): Boolean =
    permissionSyncMutex.withLock {
        for (attempt in 0 until 2) {
            if (!storage.isPairingFinalized()) return@withLock false
            val startAssoc = storage.currentAssociationKey() ?: return@withLock false
            val entries = buildPermissionReportEntries(context, storage)
            val skipped = storage.skippedPermissions
            val hash = computePermissionSnapshotHash(entries, skipped)
            if (!storage.pendingPermissionSync && storage.lastSyncedPermissionHash == hash) {
                return@withLock true
            }
            val payload = JSONObject().apply {
                put("expectedRevision", storage.lastSyncedPermissionRevision)
                put("skippedPermissions", JSONArray(skipped.sorted()))
                put("permissions", JSONArray().apply {
                    entries.forEach { e ->
                        put(JSONObject().apply {
                            put("permission", e.permission)
                            put("applicability", e.applicability.name)
                            put("grantStatus", e.grantStatus.name)
                            put("skippedDuringSetup", e.skippedDuringSetup)
                            put("verificationType", e.verificationType.name)
                        })
                    }
                })
            }.toString()

            val outcome = ChildRestClient.instance.submitPermissionSnapshot(storage, payload)
            if (storage.currentAssociationKey() != startAssoc || !storage.isPairingFinalized()) {
                return@withLock false
            }
            when (outcome) {
                is ChildRestClient.PermissionSyncOutcome.Accepted -> {
                    if (outcome.revision >= 0) {
                        storage.lastSyncedPermissionRevision = outcome.revision
                    }
                    val latestEntries = buildPermissionReportEntries(context, storage)
                    val latestHash = computePermissionSnapshotHash(latestEntries, storage.skippedPermissions)
                    if (latestHash == hash) {
                        storage.lastSyncedPermissionHash = hash
                        storage.pendingPermissionSync = false
                        return@withLock true
                    } else {
                        storage.lastSyncedPermissionHash = hash
                        storage.pendingPermissionSync = true
                    }
                }
                is ChildRestClient.PermissionSyncOutcome.StaleConflict -> {
                    if (outcome.serverRevision != null &&
                        outcome.serverRevision > storage.lastSyncedPermissionRevision
                    ) {
                        storage.lastSyncedPermissionRevision = outcome.serverRevision
                    }
                    storage.pendingPermissionSync = true
                }
                ChildRestClient.PermissionSyncOutcome.RetryableError -> {
                    storage.pendingPermissionSync = true
                    return@withLock false
                }
                ChildRestClient.PermissionSyncOutcome.TerminalAuthError -> {
                    return@withLock false
                }
            }
        }
        false
    }
