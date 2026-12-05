package com.parentalcontrol.child.permissions

import android.Manifest
import android.app.admin.DevicePolicyManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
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

internal fun openOemAutoStartSettings(context: Context): Boolean {
    val oemIntent = findOemAutoStartIntent(context)
    if (oemIntent != null) {
        val launched = runCatching { context.startActivity(oemIntent); true }.getOrDefault(false)
        if (launched) return true
    }
    runCatching {
        context.startActivity(
            Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${context.packageName}"))
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        )
    }
    return false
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
    sdkInt: Int,
    manufacturer: String,
    grantedItems: Set<ChildPermissionId>,
    skippedNames: Set<String> = emptySet(),
    hasAutoStartSetting: Boolean = manufacturer.trim().lowercase() in AUTO_START_OEMS,
    isAutoStartConfirmed: Boolean = ChildPermissionId.AUTO_START in grantedItems,
    autoStartStatusOverride: AutoStartStatus? = null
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
    val autoStartStatus = autoStartStatusOverride ?: resolveAutoStartStatus(
        manufacturer = manufacturer,
        hasAutoStartSetting = hasAutoStartSetting,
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
    return PermissionAuditResult(
        visibleItems = visible,
        grantedItems = systemGranted,
        skippedItems = skipped,
        autoStartStatus = autoStartStatus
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
    val dpm = context.getSystemService(Context.DEVICE_POLICY_SERVICE) as? DevicePolicyManager
    if (dpm?.isAdminActive(ComponentName(context, ChildDeviceAdminReceiver::class.java)) == true) {
        granted += ChildPermissionId.DEVICE_ADMIN
    }

    val autoStartAvailable = hasOemAutoStartSetting(context)
    val autoStartConfirmed = autoStartAvailable && storage.isAutoStartConfirmed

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
        sdkInt = Build.VERSION.SDK_INT,
        manufacturer = Build.MANUFACTURER.orEmpty(),
        grantedItems = granted,
        skippedNames = storage.skippedPermissions,
        hasAutoStartSetting = autoStartAvailable,
        isAutoStartConfirmed = autoStartConfirmed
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

internal fun buildPermissionReportEntries(context: Context, storage: DeviceStorage): List<PermissionReportEntry> {
    val audit = auditChildPermissions(context, storage)
    val skipped = storage.skippedPermissions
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
        val isGranted = perm.isGranted(context)
        PermissionReportEntry(
            permission = perm.name,
            applicability = PermissionApplicability.APPLICABLE,
            grantStatus = if (isGranted) PermissionGrantStatus.GRANTED else PermissionGrantStatus.DENIED,
            skippedDuringSetup = !isGranted && perm.name in skipped,
            verificationType = PermissionVerificationType.ANDROID_SYSTEM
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
