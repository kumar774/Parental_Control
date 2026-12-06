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
    POST_NOTIFICATIONS("Allow Notifications"),
    LOCATION("Location Permission"),
    ACTIVITY_RECOGNITION("Physical Activity Permission"),
    BATTERY_OPTIMIZATION("Ignore Battery Optimization"),
    AUTO_START("Allow auto-start"),
    DEVICE_ADMIN("Device Admin Permission"),
    USAGE_ACCESS("Usage Access Permission")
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
        STORAGE -> when {
            sdkInt >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE -> arrayOf(
                Manifest.permission.READ_MEDIA_IMAGES,
                Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED
            )
            sdkInt >= Build.VERSION_CODES.TIRAMISU -> arrayOf(Manifest.permission.READ_MEDIA_IMAGES)
            else -> arrayOf(Manifest.permission.READ_EXTERNAL_STORAGE)
        }
    }

    internal fun isApplicable(profile: DeviceCompatibilityProfile): Boolean = when (this) {
        CALL_LOGS, PHONE -> profile.hasTelephony && profile.hasVoiceCalling
        SMS -> profile.hasTelephony && profile.hasSmsCapability
        CONTACTS, STORAGE -> true
    }

    fun grantStatus(context: Context): PermissionGrantStatus {
        if (this == STORAGE && Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            val fullImages = ContextCompat.checkSelfPermission(
                context, Manifest.permission.READ_MEDIA_IMAGES
            ) == PackageManager.PERMISSION_GRANTED
            if (fullImages) return PermissionGrantStatus.GRANTED
            val partialSelected = ContextCompat.checkSelfPermission(
                context, Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED
            ) == PackageManager.PERMISSION_GRANTED
            return if (partialSelected) PermissionGrantStatus.PARTIAL else PermissionGrantStatus.DENIED
        }
        return if (isGranted(context)) PermissionGrantStatus.GRANTED else PermissionGrantStatus.DENIED
    }

    fun isGranted(context: Context): Boolean {
        if (this == STORAGE && Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            return ContextCompat.checkSelfPermission(
                context, Manifest.permission.READ_MEDIA_IMAGES
            ) == PackageManager.PERMISSION_GRANTED
        }
        return runtimePermissions(Build.VERSION.SDK_INT).all { perm ->
            ContextCompat.checkSelfPermission(context, perm) == PackageManager.PERMISSION_GRANTED
        }
    }
}

internal data class DeviceCompatibilityProfile(
    val sdkInt: Int = Build.VERSION.SDK_INT,
    val targetSdk: Int = Build.VERSION_CODES.VANILLA_ICE_CREAM,
    val manufacturer: String = Build.MANUFACTURER.orEmpty(),
    val hasCamera: Boolean = true,
    val hasMicrophone: Boolean = true,
    val hasLocationHardware: Boolean = true,
    val hasTelephony: Boolean = true,
    val hasVoiceCalling: Boolean = true,
    val hasSmsCapability: Boolean = true,
    val isLowRamDevice: Boolean = false,
    val hasAutoStartSetting: Boolean = false,
    val isUsageAccessFeatureEnabled: Boolean = true,
    val isUsageAccessAuthorized: Boolean = false,
    val isCameraFeatureEnabled: Boolean = false,
    val isMicrophoneFeatureEnabled: Boolean = false,
    val isLocationFeatureEnabled: Boolean = false,
    val isActivityRecognitionFeatureEnabled: Boolean = false,
    val isOwnNotificationRequired: Boolean = false
)

internal sealed interface DailyScreenTimeState {
    data object Inactive : DailyScreenTimeState
    data object PermissionDenied : DailyScreenTimeState
    data object VerificationUnavailable : DailyScreenTimeState
    data object Loading : DailyScreenTimeState
    data object DataUnavailable : DailyScreenTimeState
    data object QueryFailed : DailyScreenTimeState
    data class Available(
        val totalAppForegroundMinutesToday: Long,
        val activeAppsToday: Int
    ) : DailyScreenTimeState
}

internal enum class SettingsLaunchOutcome {
    OPENED_REQUESTED,
    OPENED_FALLBACK_APP_DETAILS,
    UNAVAILABLE_ACTIVITY,
    SECURITY_RESTRICTED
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
    val autoStartStatus: AutoStartStatus = AutoStartStatus.NOT_APPLICABLE,
    val requiredItems: Set<ChildPermissionId> = visibleItems
) {
    val isAutoStartHandled: Boolean
        get() = autoStartStatus == AutoStartStatus.MANUALLY_CONFIRMED ||
            autoStartStatus == AutoStartStatus.VERIFIED_ENABLED

    fun isItemSatisfied(id: ChildPermissionId): Boolean =
        id in grantedItems || (id == ChildPermissionId.AUTO_START && isAutoStartHandled)

    val allRequiredHandled: Boolean
        get() = requiredItems.all { isItemSatisfied(it) || it in skippedItems }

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
    PARTIAL,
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
        items = listOf(
            ChildPermissionId.ACCESSIBILITY,
            ChildPermissionId.OVERLAY,
            ChildPermissionId.USAGE_ACCESS
        )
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
    val targetItems = audit.requiredItems
    if (targetItems.isEmpty()) return "All enabled"
    val satisfiedCount = targetItems.count { audit.isItemSatisfied(it) }
    val totalCount = targetItems.size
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
