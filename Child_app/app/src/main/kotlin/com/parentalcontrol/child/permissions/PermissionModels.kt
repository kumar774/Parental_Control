package com.parentalcontrol.child.permissions

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.AccessibilityNew
import androidx.compose.material.icons.filled.BatteryChargingFull
import androidx.compose.material.icons.filled.Call
import androidx.compose.material.icons.filled.CameraAlt
import androidx.compose.material.icons.filled.Contacts
import androidx.compose.material.icons.filled.Headphones
import androidx.compose.material.icons.filled.Image
import androidx.compose.material.icons.filled.LocationOn
import androidx.compose.material.icons.filled.NotificationsActive
import androidx.compose.material.icons.filled.Sms
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.core.content.ContextCompat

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

enum class UsageSafetyPermissionId(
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

data class PermissionGroupSpec(
    val title: String,
    val description: String,
    val icon: ImageVector,
    val items: List<ChildPermissionId>
)

data class PermissionAuditResult(
    val visibleItems: Set<ChildPermissionId>,
    val grantedItems: Set<ChildPermissionId>,
    val skippedItems: Set<ChildPermissionId> = emptySet(),
    val autoStartStatus: AutoStartStatus = AutoStartStatus.NOT_APPLICABLE
) {
    val isAutoStartHandled: Boolean
        get() = autoStartStatus == AutoStartStatus.MANUALLY_CONFIRMED ||
            autoStartStatus == AutoStartStatus.VERIFIED_ENABLED

    fun isItemSatisfied(id: ChildPermissionId): Boolean =
        id in grantedItems || (id == ChildPermissionId.AUTO_START && isAutoStartHandled)

    val allRequiredHandled: Boolean
        get() = visibleItems.all { isItemSatisfied(it) || it in skippedItems }

    // Preserved alias for existing callers and tests.
    val allVisibleGranted: Boolean
        get() = allRequiredHandled
}

enum class AutoStartStatus {
    NOT_APPLICABLE,
    UNKNOWN,
    AVAILABLE_UNVERIFIABLE,
    MANUALLY_CONFIRMED,
    VERIFIED_ENABLED,
    VERIFIED_DISABLED
}

enum class PermissionApplicability {
    APPLICABLE,
    NOT_APPLICABLE,
    UNKNOWN
}

enum class PermissionGrantStatus {
    GRANTED,
    DENIED,
    UNKNOWN,
    MANUALLY_CONFIRMED
}

enum class PermissionVerificationType {
    ANDROID_SYSTEM,
    OEM_SETTINGS,
    MANUAL_CONFIRMATION,
    NOT_APPLICABLE,
    UNKNOWN
}

data class PermissionReportEntry(
    val permission: String,
    val applicability: PermissionApplicability,
    val grantStatus: PermissionGrantStatus,
    val skippedDuringSetup: Boolean,
    val verificationType: PermissionVerificationType
)

internal val PERMISSION_GROUPS = listOf(
    PermissionGroupSpec(
        title = "Usage Limits",
        description = "Limit the screen and app usage time for this device.",
        icon = Icons.Default.AccessibilityNew,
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

internal fun computeBasicPermissionsStatus(audit: PermissionAuditResult): String {
    val satisfiedCount = audit.visibleItems.count { audit.isItemSatisfied(it) }
    val totalCount = audit.visibleItems.size
    return when {
        satisfiedCount <= 0 -> "Not enabled"
        satisfiedCount >= totalCount -> "All enabled"
        else -> "Partially enabled"
    }
}

internal fun computeUsageSafetyStatus(grantedCount: Int, totalCount: Int): String = when {
    grantedCount <= 0 -> "Not enabled"
    grantedCount >= totalCount -> "All enabled"
    else -> "Partially enabled"
}
