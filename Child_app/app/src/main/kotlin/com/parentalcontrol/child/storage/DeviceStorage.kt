package com.parentalcontrol.child.storage

import android.content.Context
import android.content.SharedPreferences
import android.util.Log
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey

data class Enrollment(
    val requestId: String,
    val code: String?,
    val sessionId: String? = null,
    val pollingToken: String? = null,
    val expiresAt: Long = 0L,
    val qr: String? = null,
    val maskedEmail: String? = null,
    val confirmed: Boolean = false
)

enum class PairingStatus {
    UNPAIRED,
    PAIRED,
    PAIRING_REQUIRES_REPAIR
}

enum class SetupStage {
    NOT_STARTED,
    STARTED,
    PERMISSIONS_PENDING,
    USAGE_SAFETY_PENDING,
    HIDE_ICON_PENDING,
    BASIC_COMPLETE_PENDING,
    COMPLETED,
    TEMPORARY_FAILURE
}

data class DeviceSession(
    val deviceId: String?,
    val deviceToken: String?,
    val refreshToken: String? = null,
    val parentId: String?,
    val childName: String?,
    val status: PairingStatus,
    val pairedAtEpochMs: Long
)

class DeviceStorage internal constructor(
    private val prefs: SharedPreferences,
    private val appContext: Context? = null
) {
    private val uuidRegex = Regex("^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")

    fun getHardwareId(): String {
        val ctx = appContext
        if (ctx != null) {
            val aid = android.provider.Settings.Secure.getString(
                ctx.contentResolver,
                android.provider.Settings.Secure.ANDROID_ID
            )?.takeIf { it.isNotBlank() && it != "9774d56d682e549c" && !it.equals("unknown", ignoreCase = true) }
            if (aid != null) {
                return "AnID$aid"
            }
            throw IllegalStateException("Valid Android ID is required for device identity")
        }
        val existing = prefs.getString("installation", null)
        if (existing != null) return existing
        val testAid = prefs.getString("test_android_id", null)
        if (testAid != null) return "AnID$testAid"
        throw IllegalStateException("Context or configured test ID required to obtain hardware device identity")
    }

    fun getHardwareUuid(): String {
        return java.util.UUID.nameUUIDFromBytes(getHardwareId().toByteArray(Charsets.UTF_8)).toString()
    }

    /**
     * Hardware-backed Widevine MediaDrm unique device identifier (SHA-256 hex).
     * Persists across app uninstall/reinstall and requires no runtime permissions.
     * Safely returns null if Widevine DRM is unavailable or in unit test environments.
     */
    fun getWidevineDeviceId(): String? {
        val wid = java.util.UUID(-0x121074568629b532L, -0x5c37d8232ae2de13L)
        var mediaDrm: android.media.MediaDrm? = null
        return try {
            mediaDrm = android.media.MediaDrm(wid)
            val bytes = mediaDrm.getPropertyByteArray(android.media.MediaDrm.PROPERTY_DEVICE_UNIQUE_ID)
            if (bytes.isEmpty()) return null
            val digest = java.security.MessageDigest.getInstance("SHA-256").digest(bytes)
            digest.joinToString("") { "%02x".format(it) }
        } catch (_: Throwable) {
            null
        } finally {
            try {
                if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.P) {
                    mediaDrm?.close()
                } else {
                    @Suppress("DEPRECATION")
                    mediaDrm?.release()
                }
            } catch (_: Throwable) {}
        }
    }

    fun acceptPolicy() {
        val hid = if (appContext != null) getHardwareUuid() else (installationId ?: java.util.UUID.randomUUID().toString())
        check(prefs.edit().putString("policy", POLICY_VERSION)
            .putString("acceptedAt", java.time.Instant.now().toString())
            .putString("installation", hid)
            .commit())
    }

    fun restoreVerifiedPolicy(policyVersion: String, consentedAt: String) {
        require(policyVersion == POLICY_VERSION)
        val parsedAt = java.time.Instant.parse(consentedAt)
        require(parsedAt.toEpochMilli() <= System.currentTimeMillis() + 300_000)
        val hid = if (appContext != null) getHardwareUuid() else (installationId ?: return)
        check(prefs.edit().putString("policy", policyVersion)
            .putString("acceptedAt", parsedAt.toString())
            .putString("installation", hid).commit())
    }

    val installationId: String? get() = prefs.getString("installation", null) ?: appContext?.let { getHardwareUuid() }
    val acceptedAt: String? get() = prefs.getString("acceptedAt", null)
    val hasConsent: Boolean get() = prefs.getString("policy", null) == POLICY_VERSION &&
        acceptedAt != null && installationId != null

    var setupStage: SetupStage
        get() {
            val raw = prefs.getString(KEY_SETUP_STAGE, null)
            if (raw != null) {
                return try {
                    SetupStage.valueOf(raw)
                } catch (_: Exception) {
                    SetupStage.NOT_STARTED
                }
            }
            return if (prefs.getBoolean("setupStarted", false)) SetupStage.STARTED else SetupStage.NOT_STARTED
        }
        set(value) {
            check(
                prefs.edit()
                    .putString(KEY_SETUP_STAGE, value.name)
                    .putBoolean("setupStarted", value != SetupStage.NOT_STARTED)
                    .commit()
            )
        }

    var setupStarted: Boolean
        get() = setupStage != SetupStage.NOT_STARTED
        set(value) {
            setupStage = if (value) {
                if (setupStage == SetupStage.NOT_STARTED) SetupStage.STARTED else setupStage
            } else {
                SetupStage.NOT_STARTED
            }
        }

    fun enrollment(): Enrollment? {
        val id = prefs.getString("requestId", null) ?: return null
        return Enrollment(id, prefs.getString("code", null), prefs.getString("sid", null),
            prefs.getString("poll", null), prefs.getLong("expiry", 0),
            prefs.getString("qr", null), prefs.getString("email", null), prefs.getBoolean("confirmed", false))
    }

    fun saveEnrollment(value: Enrollment) {
        check(hasConsent)
        check(prefs.edit().putString("requestId", value.requestId)
            .putString("code", value.code).putString("sid", value.sessionId)
            .putString("poll", value.pollingToken).putLong("expiry", value.expiresAt)
            .putString("qr", value.qr).putString("email", value.maskedEmail)
            .putBoolean("confirmed", value.confirmed).commit())
    }

    // Persist only the temporary enrollment capability in encrypted preferences.
    // It is removed atomically when credentials are stored or enrollment is canceled.
    @Synchronized
    fun getOrCreateQrClaimToken(): String =
        prefs.getString("qr_claim_token", null) ?: rotateQrClaimToken()

    @Synchronized
    fun rotateQrClaimToken(): String {
        val token = (java.util.UUID.randomUUID().toString() + java.util.UUID.randomUUID().toString()).replace("-", "")
        check(prefs.edit().putString("qr_claim_token", token).commit())
        return token
    }

    private fun SharedPreferences.Editor.removeEnrollment() = remove("requestId").remove("qr_claim_token")
        .remove("code").remove("sid").remove("poll").remove("expiry").remove("qr")
        .remove("email").remove("confirmed")

    fun clearEnrollment() { check(prefs.edit().removeEnrollment().commit()) }

    fun isValidUuid(value: String?): Boolean {
        return !value.isNullOrBlank() && uuidRegex.matches(value)
    }

    @Synchronized
    fun savePairingSession(
        deviceId: String,
        deviceToken: String,
        parentId: String,
        childName: String,
        refreshToken: String? = null,
        sessionId: String? = null
    ) {
        val prevDeviceId = prefs.getString(KEY_DEVICE_ID, null)
        val prevParentId = prefs.getString(KEY_PARENT_ID, null)
        val associationChanged = (prevDeviceId != null && prevDeviceId != deviceId) ||
            (prevParentId != null && prevParentId != parentId)
        val editor = prefs.edit().removeEnrollment().remove("setupStarted").remove(KEY_SETUP_STAGE)
            .putString(KEY_DEVICE_ID, deviceId)
            .putString(KEY_DEVICE_TOKEN, deviceToken)
            .putString(KEY_PARENT_ID, parentId)
            .putString(KEY_CHILD_NAME, childName)
            .putString(KEY_STATUS, PairingStatus.PAIRED.name)
            .putLong(KEY_PAIRED_AT, System.currentTimeMillis())

        if (associationChanged) {
            editor.remove(KEY_PARENT_EMAIL)
                .remove(KEY_COMPLETED_BASIC_SETUP)
                .remove(KEY_BASIC_SETUP_SERVER_CONFIRMED)
                .remove(KEY_PENDING_SETUP_COMPLETE_SYNC)
                .remove(KEY_OPENED_USAGE_SAFETY)
                .remove(KEY_AUTO_PROMPTS_DONE)
                .remove(KEY_SKIPPED_PERMISSIONS)
                .remove(KEY_SKIP_HISTORY_INITIALIZED)
                .remove(KEY_DENIED_ONCE_PERMISSIONS)
                .remove(KEY_AUTO_START_CONFIRMED)
            .remove(KEY_USAGE_ACCESS_AUTHORIZED)
                .remove(KEY_VIEWED_KEEP_RUNNING_GUIDE)
                .remove(KEY_PENDING_PERMISSION_SYNC)
                .remove(KEY_LAST_SYNCED_PERMISSION_HASH)
                .remove(KEY_LAST_SYNCED_PERMISSION_REVISION)
        }

        if (!refreshToken.isNullOrBlank()) {
            editor.putString(KEY_REFRESH_TOKEN, refreshToken)
        }
        if (!sessionId.isNullOrBlank()) editor.putString(KEY_ACTIVE_SESSION_ID, sessionId)
        else editor.remove(KEY_ACTIVE_SESSION_ID)
        check(editor.commit())
    }

    fun updateTokens(deviceToken: String, refreshToken: String? = null) {
        val editor = prefs.edit().putString(KEY_DEVICE_TOKEN, deviceToken)
        if (!refreshToken.isNullOrBlank()) {
            editor.putString(KEY_REFRESH_TOKEN, refreshToken)
        }
        check(editor.commit())
    }

    fun getSession(): DeviceSession {
        val statusStr = prefs.getString(KEY_STATUS, PairingStatus.UNPAIRED.name)
        val status = try {
            PairingStatus.valueOf(statusStr ?: PairingStatus.UNPAIRED.name)
        } catch (_: Exception) {
            PairingStatus.UNPAIRED
        }

        return DeviceSession(
            deviceId = prefs.getString(KEY_DEVICE_ID, null),
            deviceToken = prefs.getString(KEY_DEVICE_TOKEN, null),
            refreshToken = prefs.getString(KEY_REFRESH_TOKEN, null),
            parentId = prefs.getString(KEY_PARENT_ID, null),
            childName = prefs.getString(KEY_CHILD_NAME, null),
            status = status,
            pairedAtEpochMs = prefs.getLong(KEY_PAIRED_AT, 0L)
        )
    }

    /**
     * Validates that stored session meets strict production pairing criteria:
     * status == PAIRED, valid UUID deviceId, valid UUID parentId, non-blank deviceToken (access token),
     * and non-blank refreshToken.
     * If status is PAIRED but any field is missing or corrupt, atomically resets credentials
     * to PAIRING_REQUIRES_REPAIR and returns false.
     */
    fun isPaired(): Boolean {
        val session = getSession()
        if (session.status != PairingStatus.PAIRED) {
            return false
        }

        val hasValidDeviceId = isValidUuid(session.deviceId)
        val hasValidParentId = isValidUuid(session.parentId)
        val hasValidToken = !session.deviceToken.isNullOrBlank()
        val hasValidRefreshToken = !session.refreshToken.isNullOrBlank()

        if (!hasValidDeviceId || !hasValidParentId || !hasValidToken || !hasValidRefreshToken) {
            Log.w(TAG, "Corrupt or incomplete paired session detected (validDeviceId=$hasValidDeviceId, validParentId=$hasValidParentId, hasToken=$hasValidToken, hasRefreshToken=$hasValidRefreshToken). Resetting to PAIRING_REQUIRES_REPAIR.")
            markPairingRequiresRepair()
            return false
        }

        return true
    }

    /**
     * Determines whether the pairing is fully finalized with the backend.
     * True only if isPaired() is true AND no acknowledgment is pending.
     */
    fun isPairingFinalized(): Boolean {
        return isPaired() && getPendingPairAck() == null
    }

    @Synchronized
    fun savePairingSessionWithPendingAck(
        deviceId: String,
        deviceToken: String,
        parentId: String,
        childName: String,
        sessionId: String,
        pollingToken: String? = null,
        refreshToken: String? = null
    ) {
        val editor = prefs.edit().removeEnrollment().remove("setupStarted").remove(KEY_SETUP_STAGE)
            .remove(KEY_PARENT_EMAIL)
            .remove(KEY_COMPLETED_BASIC_SETUP)
            .remove(KEY_BASIC_SETUP_SERVER_CONFIRMED)
            .remove(KEY_PENDING_SETUP_COMPLETE_SYNC)
            .remove(KEY_OPENED_USAGE_SAFETY)
            .remove(KEY_AUTO_PROMPTS_DONE)
            .remove(KEY_SKIPPED_PERMISSIONS)
            .remove(KEY_SKIP_HISTORY_INITIALIZED)
            .remove(KEY_DENIED_ONCE_PERMISSIONS)
            .remove(KEY_AUTO_START_CONFIRMED)
            .remove(KEY_USAGE_ACCESS_AUTHORIZED)
            .remove(KEY_VIEWED_KEEP_RUNNING_GUIDE)
            .remove(KEY_PENDING_PERMISSION_SYNC)
            .remove(KEY_LAST_SYNCED_PERMISSION_HASH)
            .remove(KEY_LAST_SYNCED_PERMISSION_REVISION)
            .putString(KEY_DEVICE_ID, deviceId)
            .putString(KEY_DEVICE_TOKEN, deviceToken)
            .putString(KEY_PARENT_ID, parentId)
            .putString(KEY_CHILD_NAME, childName)
            .putString(KEY_STATUS, PairingStatus.PAIRED.name)
            .putLong(KEY_PAIRED_AT, System.currentTimeMillis())
            .putString(KEY_ACTIVE_SESSION_ID, sessionId)
            .putString(KEY_PENDING_ACK_SESSION_ID, sessionId)

        if (!pollingToken.isNullOrBlank()) {
            editor.putString(KEY_PENDING_ACK_POLLING_TOKEN, pollingToken)
        } else {
            editor.remove(KEY_PENDING_ACK_POLLING_TOKEN)
        }

        if (!refreshToken.isNullOrBlank()) {
            editor.putString(KEY_REFRESH_TOKEN, refreshToken)
        }
        check(editor.commit())
    }

    @Synchronized
    fun clearPairingSession() {
        prefs.edit().removeEnrollment().remove("setupStarted").remove(KEY_SETUP_STAGE)
            .remove("policy").remove("acceptedAt").remove(KEY_AUTO_PROMPTS_DONE)
            .remove(KEY_SKIPPED_PERMISSIONS).remove(KEY_SKIP_HISTORY_INITIALIZED).remove(KEY_DENIED_ONCE_PERMISSIONS)
            .remove(KEY_PARENT_EMAIL)
            .remove(KEY_COMPLETED_BASIC_SETUP)
            .remove(KEY_BASIC_SETUP_SERVER_CONFIRMED)
            .remove(KEY_PENDING_SETUP_COMPLETE_SYNC)
            .remove(KEY_OPENED_USAGE_SAFETY)
            .remove(KEY_AUTO_START_CONFIRMED)
            .remove(KEY_USAGE_ACCESS_AUTHORIZED)
            .remove(KEY_VIEWED_KEEP_RUNNING_GUIDE)
            .remove(KEY_PENDING_PERMISSION_SYNC)
            .remove(KEY_LAST_SYNCED_PERMISSION_HASH)
            .remove(KEY_LAST_SYNCED_PERMISSION_REVISION)
            .remove(KEY_DEVICE_ID)
            .remove(KEY_DEVICE_TOKEN)
            .remove(KEY_REFRESH_TOKEN)
            .remove(KEY_PARENT_ID)
            .remove(KEY_CHILD_NAME)
            .remove(KEY_STATUS)
            .remove(KEY_PAIRED_AT)
            .remove(KEY_PENDING_ACK_SESSION_ID)
            .remove(KEY_PENDING_ACK_POLLING_TOKEN)
            .remove(KEY_ACTIVE_SESSION_ID)
            .apply()
    }

    /**
     * Atomically clears invalid credentials and marks local state as PAIRING_REQUIRES_REPAIR
     * upon terminal ACK rejection or corrupted session discovery so the child device does not
     * remain falsely paired.
     */
    @Synchronized
    fun markPairingRequiresRepair() {
        prefs.edit().removeEnrollment().remove("setupStarted").remove(KEY_SETUP_STAGE)
            .remove("policy").remove("acceptedAt").remove(KEY_AUTO_PROMPTS_DONE)
            .remove(KEY_SKIPPED_PERMISSIONS).remove(KEY_SKIP_HISTORY_INITIALIZED).remove(KEY_DENIED_ONCE_PERMISSIONS)
            .remove(KEY_PARENT_EMAIL)
            .remove(KEY_COMPLETED_BASIC_SETUP)
            .remove(KEY_BASIC_SETUP_SERVER_CONFIRMED)
            .remove(KEY_PENDING_SETUP_COMPLETE_SYNC)
            .remove(KEY_OPENED_USAGE_SAFETY)
            .remove(KEY_AUTO_START_CONFIRMED)
            .remove(KEY_USAGE_ACCESS_AUTHORIZED)
            .remove(KEY_VIEWED_KEEP_RUNNING_GUIDE)
            .remove(KEY_PENDING_PERMISSION_SYNC)
            .remove(KEY_LAST_SYNCED_PERMISSION_HASH)
            .remove(KEY_LAST_SYNCED_PERMISSION_REVISION)
            .remove(KEY_DEVICE_ID)
            .remove(KEY_DEVICE_TOKEN)
            .remove(KEY_REFRESH_TOKEN)
            .remove(KEY_PARENT_ID)
            .remove(KEY_PENDING_ACK_SESSION_ID)
            .remove(KEY_PENDING_ACK_POLLING_TOKEN)
            .putString(KEY_STATUS, PairingStatus.PAIRING_REQUIRES_REPAIR.name)
            .apply()
    }

    @Synchronized
    fun savePendingPairAck(sessionId: String, pollingToken: String? = null) {
        val editor = prefs.edit().putString(KEY_PENDING_ACK_SESSION_ID, sessionId).putString(KEY_ACTIVE_SESSION_ID, sessionId)
        if (!pollingToken.isNullOrBlank()) {
            editor.putString(KEY_PENDING_ACK_POLLING_TOKEN, pollingToken)
        } else {
            editor.remove(KEY_PENDING_ACK_POLLING_TOKEN)
        }
        editor.apply()
    }

    @Synchronized
    fun getPendingPairAck(): Pair<String, String?>? {
        val sid = prefs.getString(KEY_PENDING_ACK_SESSION_ID, null)
        val token = prefs.getString(KEY_PENDING_ACK_POLLING_TOKEN, null)
        return if (!sid.isNullOrBlank()) Pair(sid, token) else null
    }

    fun getPendingPairAckSessionId(): String? {
        val sid = prefs.getString(KEY_PENDING_ACK_SESSION_ID, null)
        return if (!sid.isNullOrBlank()) sid else null
    }

    @Synchronized
    fun clearPendingPairAck() {
        check(prefs.edit()
            .remove(KEY_PENDING_ACK_SESSION_ID)
            .remove(KEY_PENDING_ACK_POLLING_TOKEN)
            .commit())
    }

    @Synchronized
    fun activeSessionId(): String? = prefs.getString(KEY_ACTIVE_SESSION_ID, null)

    @Synchronized
    fun isPendingAckSession(sessionId: String): Boolean =
        prefs.getString(KEY_PENDING_ACK_SESSION_ID, null) == sessionId

    @Synchronized
    fun clearPendingPairAckIfSessionMatches(sessionId: String): Boolean {
        if (prefs.getString(KEY_PENDING_ACK_SESSION_ID, null) != sessionId) return false
        check(prefs.edit().remove(KEY_PENDING_ACK_SESSION_ID).remove(KEY_PENDING_ACK_POLLING_TOKEN).commit())
        return true
    }

    @Synchronized
    fun markPairingRequiresRepairIfPendingSessionMatches(sessionId: String): Boolean {
        if (prefs.getString(KEY_PENDING_ACK_SESSION_ID, null) != sessionId) return false
        markPairingRequiresRepair()
        return true
    }

    fun saveLastSeen(epochMs: Long) {
        prefs.edit().putLong(KEY_LAST_SEEN_AT, epochMs).apply()
    }

    fun getLastSeen(): Long {
        return prefs.getLong(KEY_LAST_SEEN_AT, 0L)
    }

    var isAutoStartConfirmed: Boolean
        get() = prefs.getBoolean(KEY_AUTO_START_CONFIRMED, false)
        set(value) {
            check(prefs.edit().putBoolean(KEY_AUTO_START_CONFIRMED, value).commit())
        }

    var isUsageAccessAuthorized: Boolean
        get() = prefs.getBoolean(KEY_USAGE_ACCESS_AUTHORIZED, false)
        set(value) {
            check(prefs.edit().putBoolean(KEY_USAGE_ACCESS_AUTHORIZED, value).commit())
        }

    var hasRunAutoPrompts: Boolean
        get() = prefs.getBoolean(KEY_AUTO_PROMPTS_DONE, false)
        set(value) {
            check(prefs.edit().putBoolean(KEY_AUTO_PROMPTS_DONE, value).commit())
        }

    var skippedPermissions: Set<String>
        get() = prefs.getStringSet(KEY_SKIPPED_PERMISSIONS, emptySet())?.toSet() ?: emptySet()
        set(value) {
            check(prefs.edit().putStringSet(KEY_SKIPPED_PERMISSIONS, value.toSet()).commit())
        }

    var deniedOncePermissions: Set<String>
        get() = prefs.getStringSet(KEY_DENIED_ONCE_PERMISSIONS, emptySet())?.toSet() ?: emptySet()
        set(value) {
            check(prefs.edit().putStringSet(KEY_DENIED_ONCE_PERMISSIONS, value.toSet()).commit())
        }

    var hasOpenedUsageSafety: Boolean
        get() = prefs.getBoolean(KEY_OPENED_USAGE_SAFETY, false)
        set(value) {
            check(prefs.edit().putBoolean(KEY_OPENED_USAGE_SAFETY, value).commit())
        }

    var isAppIconHidden: Boolean
        get() = prefs.getBoolean(KEY_APP_ICON_HIDDEN, false)
        set(value) {
            check(prefs.edit().putBoolean(KEY_APP_ICON_HIDDEN, value).commit())
        }

    var hasViewedKeepRunningGuide: Boolean
        get() = prefs.getBoolean(KEY_VIEWED_KEEP_RUNNING_GUIDE, false)
        set(value) {
            check(prefs.edit().putBoolean(KEY_VIEWED_KEEP_RUNNING_GUIDE, value).commit())
        }

    var parentEmail: String?
        get() = prefs.getString(KEY_PARENT_EMAIL, null)
        set(value) {
            check(prefs.edit().putString(KEY_PARENT_EMAIL, value).commit())
        }

    var hasCompletedBasicSetup: Boolean
        get() = prefs.getBoolean(KEY_COMPLETED_BASIC_SETUP, false) || setupStage == SetupStage.COMPLETED
        set(value) {
            check(prefs.edit().putBoolean(KEY_COMPLETED_BASIC_SETUP, value).commit())
        }

    var basicSetupCompletedServerConfirmed: Boolean
        get() = prefs.getBoolean(KEY_BASIC_SETUP_SERVER_CONFIRMED, false)
        set(value) {
            check(prefs.edit().putBoolean(KEY_BASIC_SETUP_SERVER_CONFIRMED, value).commit())
        }

    var pendingSetupCompleteSync: Boolean
        get() = prefs.getBoolean(KEY_PENDING_SETUP_COMPLETE_SYNC, false)
        set(value) {
            check(prefs.edit().putBoolean(KEY_PENDING_SETUP_COMPLETE_SYNC, value).commit())
        }

    var pendingPermissionSync: Boolean
        get() = prefs.getBoolean(KEY_PENDING_PERMISSION_SYNC, false)
        set(value) {
            check(prefs.edit().putBoolean(KEY_PENDING_PERMISSION_SYNC, value).commit())
        }

    var lastSyncedPermissionHash: String?
        get() = prefs.getString(KEY_LAST_SYNCED_PERMISSION_HASH, null)
        set(value) {
            check(prefs.edit().putString(KEY_LAST_SYNCED_PERMISSION_HASH, value).commit())
        }

    var lastSyncedPermissionRevision: Int
        get() = prefs.getInt(KEY_LAST_SYNCED_PERMISSION_REVISION, 0).coerceAtLeast(0)
        set(value) {
            check(prefs.edit().putInt(KEY_LAST_SYNCED_PERMISSION_REVISION, value.coerceAtLeast(0)).commit())
        }

    var skipHistoryInitialized: Boolean
        get() {
            if (prefs.contains(KEY_SKIP_HISTORY_INITIALIZED)) {
                return prefs.getBoolean(KEY_SKIP_HISTORY_INITIALIZED, false)
            }
            // Pre-upgrade compatibility: existing installations with stored skips or synced hash already initialized local state.
            return (prefs.getStringSet(KEY_SKIPPED_PERMISSIONS, null)?.isNotEmpty() == true) ||
                !prefs.getString(KEY_LAST_SYNCED_PERMISSION_HASH, null).isNullOrBlank()
        }
        set(value) {
            check(prefs.edit().putBoolean(KEY_SKIP_HISTORY_INITIALIZED, value).commit())
        }

    fun currentAssociationKey(): String? {
        val s = getSession()
        if (s.status != PairingStatus.PAIRED || s.deviceId.isNullOrBlank() || s.parentId.isNullOrBlank()) return null
        return "${s.deviceId}:${s.parentId}"
    }

    companion object {
        const val POLICY_VERSION = "v1.0"
        private const val TAG = "DeviceStorage"
        private const val PREFS_NAME = "child_device_secure_prefs"

        const val KEY_DEVICE_ID = "device_id"
        const val KEY_DEVICE_TOKEN = "device_token"
        const val KEY_REFRESH_TOKEN = "refresh_token"
        const val KEY_PARENT_ID = "parent_id"
        const val KEY_CHILD_NAME = "child_name"
        const val KEY_STATUS = "pairing_status"
        const val KEY_SETUP_STAGE = "setup_stage"
        const val KEY_PAIRED_AT = "paired_at_epoch_ms"
        const val KEY_PENDING_ACK_SESSION_ID = "pending_ack_session_id"
        const val KEY_PENDING_ACK_POLLING_TOKEN = "pending_ack_polling_token"
        const val KEY_ACTIVE_SESSION_ID = "active_pairing_session_id"
        const val KEY_LAST_SEEN_AT = "last_seen_at_epoch_ms"
        const val KEY_AUTO_START_CONFIRMED = "auto_start_confirmed"
        const val KEY_USAGE_ACCESS_AUTHORIZED = "usage_access_authorized"
        const val KEY_AUTO_PROMPTS_DONE = "auto_prompts_done"
        const val KEY_SKIPPED_PERMISSIONS = "skipped_permissions"
        const val KEY_DENIED_ONCE_PERMISSIONS = "denied_once_permissions"
        const val KEY_OPENED_USAGE_SAFETY = "opened_usage_safety"
        const val KEY_APP_ICON_HIDDEN = "app_icon_hidden"
        const val KEY_VIEWED_KEEP_RUNNING_GUIDE = "viewed_keep_running_guide"
        const val KEY_PARENT_EMAIL = "parent_email"
        const val KEY_COMPLETED_BASIC_SETUP = "completed_basic_setup"
        const val KEY_BASIC_SETUP_SERVER_CONFIRMED = "basic_setup_server_confirmed"
        const val KEY_PENDING_SETUP_COMPLETE_SYNC = "pending_setup_complete_sync"
        const val KEY_PENDING_PERMISSION_SYNC = "pending_permission_sync"
        const val KEY_LAST_SYNCED_PERMISSION_HASH = "last_synced_permission_hash"
        const val KEY_LAST_SYNCED_PERMISSION_REVISION = "last_synced_permission_revision"
        const val KEY_SKIP_HISTORY_INITIALIZED = "skip_history_initialized"

        @Volatile
        private var instance: DeviceStorage? = null

        fun getInstance(context: Context): DeviceStorage {
            return instance ?: synchronized(this) {
                instance ?: run {
                    val sp = createSecurePreferences(context.applicationContext)
                    DeviceStorage(sp, context.applicationContext).also { instance = it }
                }
            }
        }

        fun createForTesting(customPrefs: SharedPreferences): DeviceStorage {
            return DeviceStorage(customPrefs)
        }

        fun createSecurePreferences(context: Context): SharedPreferences {
            return try {
                val masterKey = MasterKey.Builder(context)
                    .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
                    .build()
                EncryptedSharedPreferences.create(
                    context,
                    PREFS_NAME,
                    masterKey,
                    EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                    EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM
                )
            } catch (e: Throwable) {
                Log.e(TAG, "Hardware Keystore EncryptedSharedPreferences initialization failed: ${e.message}", e)
                throw SecurityException("Failed to initialize hardware-backed EncryptedSharedPreferences. Plaintext storage is disallowed for security.", e)
            }
        }
    }
}
