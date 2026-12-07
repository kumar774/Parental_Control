package com.parentalcontrol.child.network

import android.os.Build
import com.parentalcontrol.child.storage.DeviceStorage
import com.parentalcontrol.child.storage.SetupStage
import com.parentalcontrol.child.storage.Enrollment
import java.io.IOException
import java.time.Instant
import android.util.Log
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.io.OutputStreamWriter
import java.net.HttpURLConnection
import java.net.URL

data class PairResult(
    val success: Boolean,
    val deviceId: String? = null,
    val deviceToken: String? = null,
    val refreshToken: String? = null,
    val parentId: String? = null,
    val childName: String? = null,
    val message: String? = null,
    val sessionId: String? = null,
    val alreadyConnected: Boolean = false
)

data class PairSessionResult(
    val success: Boolean,
    val sessionId: String? = null,
    val pairingCode: String? = null,
    val qrPayload: String? = null,
    val pollingToken: String? = null,
    val message: String? = null
)

data class PairStatusResult(
    val childConfirmed: Boolean = false,
    val maskedParentEmail: String? = null,
    val status: String, // "pending", "paired", "expired", "canceled", "not_found", "rate_limited", "unauthorized", "error"
    val deviceId: String? = null,
    val deviceToken: String? = null,
    val refreshToken: String? = null,
    val parentId: String? = null,
    val childName: String? = null,
    val message: String? = null,
    val retryAfterSeconds: Long? = null
)

data class RefreshTokenResult(
    val success: Boolean,
    val deviceToken: String? = null,
    val refreshToken: String? = null,
    val statusCode: Int = 0,
    val message: String? = null,
    val errorCode: String? = null
)

sealed class AckOutcome {
    data object Success : AckOutcome()
    data object AlreadyAcknowledged : AckOutcome()
    data class TransientFailure(
        val statusCode: Int?,
        val message: String,
        val retryAfterSeconds: Long? = null
    ) : AckOutcome()
    data class PermanentFailure(val statusCode: Int, val message: String) : AckOutcome()
}

sealed class AssociationCheckOutcome {
    data object Associated : AssociationCheckOutcome()
    data class TransientError(val statusCode: Int?, val message: String) : AssociationCheckOutcome()
    data class AssociationUnbound(val statusCode: Int, val message: String) : AssociationCheckOutcome()
    data class CredentialsInvalid(val statusCode: Int, val message: String) : AssociationCheckOutcome()
    data class ParentInactive(val statusCode: Int, val message: String) : AssociationCheckOutcome()
}

sealed class HeartbeatOutcome {
    data object Success : HeartbeatOutcome()
    data class TokenExpiredOrRevoked(val statusCode: Int, val message: String, val errorCode: String? = null) : HeartbeatOutcome()
    data class TransientError(val statusCode: Int?, val message: String) : HeartbeatOutcome()
}

sealed class QrWaitOutcome {
    data class Ready(val sessionId: String) : QrWaitOutcome()
    data object Waiting : QrWaitOutcome()
    data class Error(val statusCode: Int?, val message: String) : QrWaitOutcome()
}

sealed class ChildStartupClassification {
    data class Connected(val restored: ChildRestClient.RestoredBindingResult? = null) : ChildStartupClassification()
    data object NewDevice : ChildStartupClassification()
    data object UnboundDevice : ChildStartupClassification()
    data object IncompleteEnrollment : ChildStartupClassification()
    data object ParentInactive : ChildStartupClassification()
    data class NetworkFailure(val message: String) : ChildStartupClassification()
    data class InvalidResponse(val message: String) : ChildStartupClassification()
}

class ChildRestClient(
    var baseUrl: String = DEFAULT_BASE_URL
) {
    companion object {
        const val TAG = "ChildRestClient"
        val DEFAULT_BASE_URL = com.parentalcontrol.child.BuildConfig.API_ORIGIN
        private val DEBUG_ALLOWED_HOSTS = setOf(
            "127.0.0.1", "localhost", "10.0.2.2", "100.86.72.5", "192.168.31.178"
        )

        internal fun isAllowedOrigin(url: URL, debug: Boolean): Boolean {
            if (url.host.isBlank() || url.userInfo != null || url.query != null ||
                url.ref != null || url.path.trim('/').isNotEmpty()) return false
            if (url.protocol == "https") return true
            if (!debug || url.protocol != "http") return false
            val host = url.host
            return host in DEBUG_ALLOWED_HOSTS || host.startsWith("100.")
        }

        fun resolveCountryCode(context: android.content.Context? = null): String {
            if (context != null) {
                val tm = context.getSystemService(android.content.Context.TELEPHONY_SERVICE) as? android.telephony.TelephonyManager
                val networkIso = tm?.networkCountryIso?.trim()?.uppercase()
                if (!networkIso.isNullOrBlank() && networkIso.length == 2) return networkIso
                val simIso = tm?.simCountryIso?.trim()?.uppercase()
                if (!simIso.isNullOrBlank() && simIso.length == 2) return simIso
            }
            return java.util.Locale.getDefault().country.trim().uppercase()
        }

        val instance: ChildRestClient by lazy { ChildRestClient() }
    }

    /**
     * Creates a genuine server-registered pairing session for Child App's QR code.
     * Calls POST /api/v1/child/pair-session.
     */
    suspend fun startEnrollment(attempt: Enrollment, storage: DeviceStorage): Enrollment = withContext(Dispatchers.IO) {
        check(storage.hasConsent)
        val body = JSONObject().apply {
            put("requestId", attempt.requestId)
            put("installationId", storage.installationId)
            put("policyVersion", DeviceStorage.POLICY_VERSION)
            put("consentedAt", storage.acceptedAt)
            put("deviceModel", "${Build.MANUFACTURER} ${Build.MODEL}".trim())
            put("osVersion", "Android ${Build.VERSION.RELEASE}")
            put("appVersion", com.parentalcontrol.child.BuildConfig.VERSION_NAME)
            attempt.code?.let { put("pairingCode", it) }
        }
        val route = if (attempt.code == null) "pair-session" else "pair"
        val result = executeRequest("/api/v1/child/$route", "POST", body.toString())
        if (result.code !in 200..299) throw EnrollmentException(result.code, enrollmentMessage(result.code))
        val json = JSONObject(result.body)
        val sid = json.getString("sessionId")
        val token = json.getString("pollingToken")
        require(storage.isValidUuid(sid) && token.isNotBlank())
        val expiry = Instant.parse(json.getString("expiresAt"))
        val qr = if (attempt.code == null) {
            val payload = JSONObject(json.getString("qrPayload"))
            require(payload.getString("type") == "child_pair" && payload.getInt("version") == 1)
            require(payload.getString("sessionId") == sid && Instant.parse(payload.getString("expiresAt")) == expiry)
            require(payload.getString("code").matches(Regex("[0-9]{9}")))
            require(payload.keys().asSequence().toSet() == setOf("type", "version", "sessionId", "code", "expiresAt"))
            payload.toString()
        } else null
        attempt.copy(sessionId = sid, pollingToken = token, qr = qr,
            expiresAt = expiry.toEpochMilli(),
            maskedEmail = json.optionalText("maskedParentEmail"))
    }

    class EnrollmentException(val status: Int, message: String) : IOException(message)

    private fun JSONObject.optionalText(key: String) = if (isNull(key)) null else optString(key).takeIf { it.isNotBlank() }

    private fun HttpResponse.backendCode(): String? = backendErrorCode()

    private fun enrollmentMessage(status: Int) = when (status) {
        400, 404 -> "Check the code in the Parent App and try again."
        403 -> "Check guardian consent before pairing."
        409 -> "This pairing attempt is no longer available."
        410 -> "This code expired. Ask the parent to generate another one."
        429 -> "Too many attempts. Wait a moment and try again."
        else -> "Could not reach the pairing service. Please try again."
    }

    data class RestoredBindingResult(
        val restored: Boolean,
        val state: String? = null,
        val deviceId: String? = null,
        val parentId: String? = null,
        val childName: String? = null,
        val setupStep: Int? = null,
        val parentEmail: String? = null,
        val deviceToken: String? = null,
        val refreshToken: String? = null,
        val consentVerified: Boolean = false,
        val policyVersion: String? = null,
        val consentedAt: String? = null,
        val sessionId: String? = null,
        val message: String? = null
    )

    data class ProbeResult(
        val valid: Boolean,
        val parentEmail: String? = null,
        val parentName: String? = null,
        val message: String? = null
    )

    suspend fun probeHardwareCode(cdkey: String): ProbeResult = withContext(Dispatchers.IO) {
        val body = JSONObject().apply {
            put("Cdkey", cdkey.trim())
        }
        val res = executeRequest("/api/v1/child/systems/probe", "POST", body.toString())
        if (res.code in 200..299) {
            val json = JSONObject(res.body)
            val data = json.optJSONObject("data") ?: json
            ProbeResult(
                valid = true,
                parentEmail = data.optionalText("parentEmail"),
                parentName = data.optionalText("parentName")
            )
        } else {
            val msg = try {
                JSONObject(res.body).optString("message", "Invalid binding code")
            } catch (_: Exception) {
                "Invalid binding code (HTTP ${res.code})"
            }
            ProbeResult(valid = false, message = msg)
        }
    }

    suspend fun activateHardwareCode(
        cdkey: String,
        sn: String,
        brand: String = Build.BRAND,
        model: String = "${Build.MANUFACTURER} ${Build.MODEL}".trim(),
        operationToken: String? = null,
        countryCode: String = resolveCountryCode(),
        widevineId: String? = null
    ): PairResult = withContext(Dispatchers.IO) {
        val body = JSONObject().apply {
            put("SN", sn)
            put("Cdkey", cdkey)
            put("Brand", brand)
            put("Model", model)
            put("Manufacturer", Build.MANUFACTURER)
            put("MAC", "")
            put("OS", "Android ${Build.VERSION.RELEASE}")
            put("APP", com.parentalcontrol.child.BuildConfig.VERSION_NAME)
            put("MdmType", "GENERAL")
            put("Channel", "DIRECT")
            put("CN", countryCode)
            put("IsGuardUserActive", true)
            if (!widevineId.isNullOrBlank()) put("widevineId", widevineId)
            if (!operationToken.isNullOrBlank()) put("operationToken", operationToken)
        }
        val res = executeRequest("/api/v1/child/systems/active", "POST", body.toString())
        if (res.code in 200..299) {
            val json = JSONObject(res.body)
            val data = json.optJSONObject("data") ?: json
            val isAlready = data.optBoolean("alreadyConnected", data.optBoolean("isAlreadyBound", false))
            PairResult(
                success = true,
                deviceId = data.optionalText("childDeviceId") ?: data.optionalText("deviceId"),
                deviceToken = data.optionalText("token") ?: data.optionalText("deviceToken"),
                refreshToken = data.optionalText("refreshToken"),
                parentId = data.optionalText("parentId"),
                childName = data.optionalText("parentName") ?: "Guardian",
                sessionId = data.optionalText("sessionId"),
                alreadyConnected = isAlready
            )
        } else {
            PairResult(
                success = false,
                message = try { JSONObject(res.body).optString("message", "Activation failed") } catch (_: Exception) { "Activation failed (HTTP ${res.code})" },
                alreadyConnected = res.code == 409 && res.backendCode() in setOf("DEVICE_ALREADY_ENROLLED", "DEVICE_ALREADY_BOUND")
            )
        }
    }

    internal fun signChildRequest(sn: String, widevineId: String?, timestamp: Long): String {
        val secret = com.parentalcontrol.child.BuildConfig.CHILD_REQUEST_SIGNING_SECRET
        val canonical = "${sn.trim()}|${(widevineId ?: "").trim()}|$timestamp"
        val mac = javax.crypto.Mac.getInstance("HmacSHA256")
        mac.init(javax.crypto.spec.SecretKeySpec(secret.toByteArray(Charsets.UTF_8), "HmacSHA256"))
        return mac.doFinal(canonical.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }
    }

    suspend fun restoreBinding(
        hardwareId: String,
        countryCode: String = resolveCountryCode(),
        widevineId: String? = null
    ): RestoredBindingResult = withContext(Dispatchers.IO) {
        val ts = System.currentTimeMillis()
        val body = JSONObject().apply {
            put("SN", hardwareId)
            put("Brand", Build.BRAND)
            put("Model", "${Build.MANUFACTURER} ${Build.MODEL}".trim())
            put("Manufacturer", Build.MANUFACTURER)
            put("MAC", "")
            put("OS", "Android ${Build.VERSION.RELEASE}")
            put("APP", com.parentalcontrol.child.BuildConfig.VERSION_NAME)
            put("MdmType", "GENERAL")
            put("Channel", "DIRECT")
            put("CN", countryCode)
            put("Timestamp", ts)
            put("Sign", signChildRequest(hardwareId, widevineId, ts))
            put("hardwareId", hardwareId)
            put("installationId", java.util.UUID.nameUUIDFromBytes(hardwareId.toByteArray(Charsets.UTF_8)).toString())
            if (!widevineId.isNullOrBlank()) put("widevineId", widevineId)
            put("deviceBrand", Build.BRAND)
            put("deviceModel", "${Build.MANUFACTURER} ${Build.MODEL}".trim())
        }
        val result = executeRequest("/api/v1/child/device-users/signin", "POST", body.toString())
        if (result.code in 200..299) {
            val json = JSONObject(result.body)
            val data = json.optJSONObject("data") ?: json
            val state = data.optionalText("state")
            val isBound = data.optBoolean("IsGuardBind", data.optBoolean("restored", false))
            val deviceToken = data.optionalText("UserToken") ?: data.optionalText("deviceToken")
            val refreshToken = data.optionalText("RefreshToken") ?: data.optionalText("refreshToken")
            if (isBound && !deviceToken.isNullOrBlank() && !refreshToken.isNullOrBlank()) {
                return@withContext RestoredBindingResult(
                    restored = true,
                    state = state ?: "connected",
                    deviceId = data.optionalText("deviceId") ?: data.optionalText("DeviceId") ?: data.optionalText("UserId"),
                    parentId = data.optionalText("parentId") ?: data.optionalText("GuardUserId"),
                    childName = data.optionalText("childName") ?: data.optionalText("Name") ?: data.optionalText("GuardUserName"),
                    setupStep = 4,
                    parentEmail = data.optionalText("GuardUserName") ?: data.optionalText("parentEmail"),
                    deviceToken = deviceToken,
                    refreshToken = refreshToken,
                    sessionId = data.optionalText("SessionId") ?: data.optionalText("sessionId")
                )
            } else {
                return@withContext RestoredBindingResult(
                    restored = false,
                    state = state,
                    message = data.optionalText("message") ?: "Device recognized"
                )
            }
        } else if (result.code >= 500 || result.code == 429) {
            throw IOException("Server unavailable (HTTP ${result.code})")
        }
        throw IOException("Unexpected recognition response (HTTP ${result.code})")
    }

    suspend fun waitForQrClaim(
        sn: String,
        claimToken: String,
        installationId: String? = null
    ): QrWaitOutcome = withContext(Dispatchers.IO) {
        val body = JSONObject().apply {
            put("sn", sn.trim())
            put("claimToken", claimToken.trim())
            if (!installationId.isNullOrBlank()) put("installationId", installationId)
        }
        val res = executeRequest("/api/v1/child/qr-claim/wait", "POST", body.toString())
        if (res.code in 200..299) {
            val json = JSONObject(res.body)
            val status = json.optString("status", "waiting")
            val sessionId = json.optionalText("sessionId")
            if (status == "ready" && !sessionId.isNullOrBlank()) {
                QrWaitOutcome.Ready(sessionId)
            } else {
                QrWaitOutcome.Waiting
            }
        } else {
            QrWaitOutcome.Error(res.code, "QR wait failed (HTTP ${res.code})")
        }
    }

    suspend fun claimQrEnrollment(
        sn: String,
        claimToken: String,
        installationId: String? = null,
        widevineId: String? = null,
        countryCode: String = resolveCountryCode()
    ): PairResult = withContext(Dispatchers.IO) {
        val body = JSONObject().apply {
            put("sn", sn.trim())
            put("claimToken", claimToken.trim())
            put("Brand", Build.BRAND)
            put("Model", "${Build.MANUFACTURER} ${Build.MODEL}".trim())
            put("Manufacturer", Build.MANUFACTURER)
            put("MAC", "")
            put("OS", "Android ${Build.VERSION.RELEASE}")
            put("APP", com.parentalcontrol.child.BuildConfig.VERSION_NAME)
            put("MdmType", "GENERAL")
            put("Channel", "DIRECT")
            put("CN", countryCode)
            if (!installationId.isNullOrBlank()) put("installationId", installationId)
            if (!widevineId.isNullOrBlank()) put("widevineId", widevineId)
        }
        val res = executeRequest("/api/v1/child/qr-claim", "POST", body.toString())
        if (res.code in 200..299) {
            val json = JSONObject(res.body)
            val data = json.optJSONObject("data") ?: json
            PairResult(
                success = true,
                deviceId = data.optionalText("childDeviceId") ?: data.optionalText("deviceId"),
                deviceToken = data.optionalText("token") ?: data.optionalText("deviceToken"),
                refreshToken = data.optionalText("refreshToken"),
                parentId = data.optionalText("parentId"),
                childName = data.optionalText("parentName") ?: "Guardian",
                sessionId = data.optionalText("sessionId"),
                alreadyConnected = false
            )
        } else {
            PairResult(
                success = false,
                message = try {
                    JSONObject(res.body).optString("message", "QR claim failed (HTTP ${res.code})")
                } catch (_: Exception) {
                    "QR claim failed (HTTP ${res.code})"
                }
            )
        }
    }

    suspend fun classifyStartupDevice(
        hardwareId: String,
        countryCode: String = resolveCountryCode(),
        widevineId: String? = null
    ): ChildStartupClassification {
        return try {
            val res = restoreBinding(hardwareId, countryCode = countryCode, widevineId = widevineId)
            when (res.state) {
                "connected" -> ChildStartupClassification.Connected(res)
                "new_device" -> ChildStartupClassification.NewDevice
                "unbound" -> ChildStartupClassification.UnboundDevice
                "pairing_incomplete" -> ChildStartupClassification.IncompleteEnrollment
                "parent_inactive" -> ChildStartupClassification.ParentInactive
                null -> ChildStartupClassification.InvalidResponse("Missing authoritative device state")
                else -> ChildStartupClassification.InvalidResponse("Unknown device state: ${res.state}")
            }
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (e: org.json.JSONException) {
            ChildStartupClassification.InvalidResponse(e.localizedMessage ?: "Malformed backend response")
        } catch (e: Exception) {
            ChildStartupClassification.NetworkFailure(e.localizedMessage ?: "Connection unavailable")
        }
    }

    suspend fun parentDownloadUrl(): String? = withContext(Dispatchers.IO) {
        val response = executeRequest("/api/v1/config/app-settings", "GET", null)
        if (response.code != 200) throw IOException()
        JSONObject(response.body).optionalText("parentAppDownloadUrl")?.takeIf {
            val url = java.net.URI(it)
            url.scheme == "https" && !url.host.isNullOrBlank() && url.userInfo == null
        }
    }

    private val deviceAuth = Mutex()

    private suspend fun authenticated(storage: DeviceStorage, path: String, body: String? = null): HttpResponse =
        deviceAuth.withLock {
            val session = storage.getSession()
            fun request(token: String?) = executeRequest(path, if (body == null) "GET" else "POST", body, bearerToken = token)
            val response = request(session.deviceToken)
            if (response.code != 401 || response.backendCode() != "CHILD_TOKEN_EXPIRED") return@withLock response
            val refresh = session.refreshToken?.takeIf { it.isNotBlank() } ?: return@withLock response
            val tokens = refreshDeviceToken(refresh, session.deviceId)
            if (!tokens.success) {
                val preservedCode = if (tokens.statusCode in listOf(401, 403)) tokens.statusCode else 503
                return@withLock HttpResponse(
                    preservedCode,
                    tokens.message ?: "Token refresh temporarily unavailable",
                    errorCode = tokens.errorCode
                )
            }
            storage.updateTokens(requireNotNull(tokens.deviceToken), requireNotNull(tokens.refreshToken))
            request(tokens.deviceToken)
        }

    suspend fun verifyAssociation(storage: DeviceStorage): AssociationCheckOutcome = withContext(Dispatchers.IO) {
        val session = storage.getSession()
        val startDeviceId = session.deviceId
        val startParentId = session.parentId
        if (session.deviceToken.isNullOrBlank() || startDeviceId.isNullOrBlank() || startParentId.isNullOrBlank()) {
            return@withContext AssociationCheckOutcome.CredentialsInvalid(401, "Missing device credentials.")
        }
        try {
            val response = authenticated(storage, "/api/v1/child/setup")
            val code = response.backendCode()
            when {
                response.code == 200 -> {
                    val json = JSONObject(response.body)
                    if (json.optString("status") == "associated" &&
                        json.optString("deviceId") == startDeviceId &&
                        json.optString("parentId") == startParentId
                    ) {
                        val currentSession = storage.getSession()
                        if (currentSession.deviceId != startDeviceId ||
                            currentSession.parentId != startParentId ||
                            currentSession.status != com.parentalcontrol.child.storage.PairingStatus.PAIRED
                        ) {
                            return@withContext AssociationCheckOutcome.TransientError(
                                null,
                                "Association changed while verifying setup."
                            )
                        }
                        json.optionalText("parentEmail")?.takeIf { it.isNotBlank() }?.let { email ->
                            storage.parentEmail = email
                        }
                        val serverCompleted = json.optBoolean("basicSetupCompleted", false)
                        val hasSkippedField = json.has("skippedPermissions") && !json.isNull("skippedPermissions")
                        if (hasSkippedField && !storage.skipHistoryInitialized && !storage.pendingPermissionSync) {
                            val serverSkips = buildSet {
                                val arr = json.optJSONArray("skippedPermissions")
                                if (arr != null) {
                                    for (i in 0 until arr.length()) {
                                        arr.optString(i).takeIf { it.isNotBlank() }?.let(::add)
                                    }
                                }
                            }
                            storage.skippedPermissions = serverSkips
                            storage.skipHistoryInitialized = true
                        }
                        if (json.has("permissionSnapshotRevision") &&
                            !json.isNull("permissionSnapshotRevision") &&
                            !storage.pendingPermissionSync &&
                            storage.lastSyncedPermissionRevision == 0
                        ) {
                            val rev = json.optInt("permissionSnapshotRevision", 0)
                            if (rev > 0) {
                                storage.lastSyncedPermissionRevision = rev
                            }
                        }
                        if (serverCompleted) {
                            storage.basicSetupCompletedServerConfirmed = true
                            storage.pendingSetupCompleteSync = false
                            // Never skip local onboarding on a fresh install / clear data when the user
                            // has not completed setup on this install yet.
                            if (storage.hasCompletedBasicSetup && storage.setupStage != SetupStage.COMPLETED) {
                                storage.setupStage = SetupStage.COMPLETED
                            }
                        } else if (storage.hasCompletedBasicSetup) {
                            storage.pendingSetupCompleteSync = true
                            completeBasicSetup(storage)
                        }
                        AssociationCheckOutcome.Associated
                    } else {
                        AssociationCheckOutcome.TransientError(200, "Unexpected association verification response.")
                    }
                }
                response.code in setOf(401, 403, 404) && code == "ASSOCIATION_REVOKED" -> {
                    AssociationCheckOutcome.AssociationUnbound(
                        response.code,
                        "Device pairing was revoked or removed."
                    )
                }
                response.code == 403 && code == "PARENT_INACTIVE" -> {
                    AssociationCheckOutcome.ParentInactive(
                        403,
                        "Guardian account is inactive or suspended."
                    )
                }
                code in setOf(
                    "CHILD_TOKEN_REVOKED",
                    "CHILD_TOKEN_EXPIRED",
                    "INVALID_CHILD_TOKEN",
                    "INVALID_DEVICE",
                    "REFRESH_TOKEN_REVOKED",
                    "REFRESH_TOKEN_INVALID"
                ) -> {
                    AssociationCheckOutcome.CredentialsInvalid(
                        response.code,
                        "Device authentication credentials are invalid or revoked."
                    )
                }
                else -> AssociationCheckOutcome.TransientError(
                    response.code,
                    if (response.code == 429) "Rate limited while verifying setup. Please wait and retry."
                    else "Could not verify association right now (HTTP ${response.code})."
                )
            }
        } catch (e: Exception) {
            AssociationCheckOutcome.TransientError(null, e.localizedMessage ?: "Network unavailable.")
        }
    }

    suspend fun recordChildConsent(storage: DeviceStorage): Boolean = withContext(Dispatchers.IO) {
        check(storage.hasConsent) { "Child must accept the policy before recording consent" }
        val response = authenticated(
            storage,
            "/api/v1/child/consent",
            JSONObject().put("policyVersion", DeviceStorage.POLICY_VERSION).toString()
        )
        if (response.code !in 200..299) return@withContext false
        val json = JSONObject(response.body)
        json.optBoolean("consentVerified") &&
            json.optionalText("policyVersion") == DeviceStorage.POLICY_VERSION &&
            !json.optionalText("consentedAt").isNullOrBlank()
    }

    suspend fun checkAssociation(storage: DeviceStorage): Boolean =
        verifyAssociation(storage) is AssociationCheckOutcome.Associated

    suspend fun completeBasicSetup(storage: DeviceStorage): Boolean = withContext(Dispatchers.IO) {
        if (!storage.isPairingFinalized()) return@withContext false
        val startAssoc = storage.currentAssociationKey() ?: return@withContext false
        try {
            val response = authenticated(storage, "/api/v1/child/setup/complete", "{}")
            if (storage.currentAssociationKey() != startAssoc || !storage.isPairingFinalized()) {
                return@withContext false
            }
            if (response.code == 200) {
                val json = runCatching { JSONObject(response.body) }.getOrNull()
                if (json?.optBoolean("basicSetupCompleted", false) == true) {
                    storage.basicSetupCompletedServerConfirmed = true
                    storage.pendingSetupCompleteSync = false
                    storage.hasCompletedBasicSetup = true
                    return@withContext true
                }
            }
            storage.pendingSetupCompleteSync = true
            false
        } catch (_: Exception) {
            if (storage.currentAssociationKey() == startAssoc) {
                storage.pendingSetupCompleteSync = true
            }
            false
        }
    }

    sealed class PermissionSyncOutcome {
        data class Accepted(val revision: Int) : PermissionSyncOutcome()
        data class StaleConflict(val serverRevision: Int?) : PermissionSyncOutcome()
        data object RetryableError : PermissionSyncOutcome()
        data object TerminalAuthError : PermissionSyncOutcome()
    }

    internal fun parsePermissionSyncResponse(
        httpCode: Int,
        body: String,
        errorCode: String? = null
    ): PermissionSyncOutcome {
        if (httpCode == 200) {
            val json = runCatching { JSONObject(body) }.getOrNull() ?: return PermissionSyncOutcome.RetryableError
            return when (json.optString("status")) {
                "ok" -> {
                    val rev = if (json.has("revision") && !json.isNull("revision")) {
                        json.optInt("revision", -1)
                    } else {
                        -1
                    }
                    PermissionSyncOutcome.Accepted(rev)
                }
                "stale_ignored" -> {
                    val serverRev = if (json.has("revision") && !json.isNull("revision")) {
                        json.optInt("revision", -1).takeIf { it >= 0 }
                    } else {
                        null
                    }
                    PermissionSyncOutcome.StaleConflict(serverRev)
                }
                else -> PermissionSyncOutcome.RetryableError
            }
        }
        val parsedCode = errorCode ?: runCatching { JSONObject(body).optString("code") }.getOrNull()
        if (httpCode in setOf(401, 403) && parsedCode in setOf(
                "ASSOCIATION_REVOKED",
                "PARENT_INACTIVE",
                "CHILD_TOKEN_REVOKED",
                "CHILD_TOKEN_EXPIRED",
                "INVALID_CHILD_TOKEN",
                "INVALID_DEVICE",
                "REFRESH_TOKEN_REVOKED",
                "REFRESH_TOKEN_INVALID"
            )
        ) {
            return PermissionSyncOutcome.TerminalAuthError
        }
        return PermissionSyncOutcome.RetryableError
    }

    suspend fun submitPermissionSnapshot(
        storage: DeviceStorage,
        payloadJson: String
    ): PermissionSyncOutcome = withContext(Dispatchers.IO) {
        if (!storage.isPairingFinalized()) return@withContext PermissionSyncOutcome.TerminalAuthError
        try {
            val response = authenticated(storage, "/api/v1/child/permissions", payloadJson)
            parsePermissionSyncResponse(response.code, response.body, response.errorCode)
        } catch (_: Exception) {
            PermissionSyncOutcome.RetryableError
        }
    }

    suspend fun syncPermissionSnapshot(
        storage: DeviceStorage,
        payloadJson: String,
        snapshotHash: String
    ): Boolean = withContext(Dispatchers.IO) {
        if (!storage.isPairingFinalized()) return@withContext false
        val startAssoc = storage.currentAssociationKey() ?: return@withContext false
        if (!storage.pendingPermissionSync && storage.lastSyncedPermissionHash == snapshotHash) {
            return@withContext true
        }
        when (val outcome = submitPermissionSnapshot(storage, payloadJson)) {
            is PermissionSyncOutcome.Accepted -> {
                if (storage.currentAssociationKey() != startAssoc || !storage.isPairingFinalized()) {
                    return@withContext false
                }
                if (outcome.revision >= 0) {
                    storage.lastSyncedPermissionRevision = outcome.revision
                }
                storage.lastSyncedPermissionHash = snapshotHash
                storage.pendingPermissionSync = false
                true
            }
            is PermissionSyncOutcome.StaleConflict -> {
                if (storage.currentAssociationKey() == startAssoc) {
                    if (outcome.serverRevision != null && outcome.serverRevision > storage.lastSyncedPermissionRevision) {
                        storage.lastSyncedPermissionRevision = outcome.serverRevision
                    }
                    storage.pendingPermissionSync = true
                }
                false
            }
            PermissionSyncOutcome.RetryableError -> {
                if (storage.currentAssociationKey() == startAssoc) {
                    storage.pendingPermissionSync = true
                }
                false
            }
            PermissionSyncOutcome.TerminalAuthError -> false
        }
    }

    /**
     * Check status of a genuine server-issued pairing session using scoped polling token.
     * Calls GET /api/v1/child/pair-status/:sessionId with x-polling-token header.
     */
    suspend fun checkPairStatus(sessionId: String, pollingToken: String): PairStatusResult = withContext(Dispatchers.IO) {
        val path = "/api/v1/child/pair-status/$sessionId"

        try {
            val extraHeaders = mapOf("x-polling-token" to pollingToken)
            val response = executeRequest(path, "GET", null, extraHeaders = extraHeaders)
            if (response.code in 200..299) {
                val json = JSONObject(response.body)
                val status = json.optString("status", "pending")
                val deviceId = if (json.has("deviceId") && !json.isNull("deviceId")) json.getString("deviceId") else null
                val deviceToken = if (json.has("deviceToken") && !json.isNull("deviceToken")) json.getString("deviceToken") else null
                val refreshToken = if (json.has("refreshToken") && !json.isNull("refreshToken")) json.getString("refreshToken") else null
                val parentId = if (json.has("parentId") && !json.isNull("parentId")) json.getString("parentId") else null
                val childName = if (json.has("childName") && !json.isNull("childName")) json.getString("childName") else null

                PairStatusResult(
                    status = status,
                    childConfirmed = json.optBoolean("childConfirmed"),
                    maskedParentEmail = json.optionalText("maskedParentEmail"),
                    deviceId = deviceId,
                    deviceToken = deviceToken,
                    refreshToken = refreshToken,
                    parentId = parentId,
                    childName = childName
                )
            } else {
                val mappedStatus = when (response.code) {
                    404 -> "not_found"
                    410 -> "expired"
                    409 -> "canceled"
                    429 -> "rate_limited"
                    401, 403 -> "unauthorized"
                    else -> "error"
                }
                PairStatusResult(
                    status = mappedStatus,
                    message = enrollmentMessage(response.code),
                    retryAfterSeconds = response.retryAfterSeconds
                )
            }
        } catch (e: Exception) {
            PairStatusResult(status = "error", message = e.localizedMessage)
        }
    }

    /**
     * Acknowledge receipt of credentials after local persistence.
     * Calls POST /api/v1/child/pair-ack/:sessionId with x-polling-token header, falling back
     * to authenticated POST /api/v1/child/setup/ack if the ephemeral pairing token expired/rotated.
     * Distinguishes transient transport/5xx/429 failures from terminal 4xx rejections.
     */
    suspend fun acknowledgePairReceipt(
        sessionId: String,
        pollingToken: String? = null,
        storage: DeviceStorage
    ): AckOutcome = withContext(Dispatchers.IO) {
        try {
            val recovery = authenticated(
                storage,
                "/api/v1/child/setup/ack",
                JSONObject().put("sessionId", sessionId).toString()
            )
            when (recovery.code) {
                200 -> parseAckSuccess(recovery, storage)
                429 -> AckOutcome.TransientFailure(
                    429,
                    "Rate limited during credential recovery.",
                    recovery.retryAfterSeconds
                )
                408, in 500..599 -> AckOutcome.TransientFailure(
                    recovery.code,
                    "Temporary server error during recovery (HTTP ${recovery.code})."
                )
                else -> if (recovery.backendCode() in setOf("ASSOCIATION_REVOKED", "ENROLLMENT_DELIVERY_EXPIRED", "GUARDIAN_NOT_FOUND")) AckOutcome.PermanentFailure(
                    recovery.code,
                    "Association revoked or enrollment delivery expired."
                ) else AckOutcome.TransientFailure(
                    recovery.code,
                    "Could not confirm enrollment recovery (HTTP ${recovery.code})."
                )
            }
        } catch (e: Exception) {
            AckOutcome.TransientFailure(
                null,
                "Network transport failure: ${e.message ?: "Unknown network error"}"
            )
        }
    }

    suspend fun sendSetupAck(sessionId: String, storage: DeviceStorage): AckOutcome =
        acknowledgePairReceipt(sessionId, "", storage)

    private fun parseAckSuccess(response: HttpResponse, storage: DeviceStorage): AckOutcome {
        val json = JSONObject(response.body)
        val session = storage.getSession()
        val ackStatus = json.optString("status")
        val matchesSession = json.optString("deviceId") == session.deviceId &&
            json.optString("parentId") == session.parentId
        if (!matchesSession) {
            return AckOutcome.PermanentFailure(
                response.code,
                "Server ACK device identity did not match stored session."
            )
        }
        return when (ackStatus) {
            "already_acknowledged" -> AckOutcome.AlreadyAcknowledged
            "acknowledged" -> AckOutcome.Success
            else -> AckOutcome.PermanentFailure(
                response.code,
                "Unexpected ACK status: $ackStatus"
            )
        }
    }

    /**
     * Authenticated heartbeat and telemetry update.
     * Calls POST /api/v1/child/heartbeat with Bearer access JWT.
     */
    suspend fun sendHeartbeat(
        deviceToken: String,
        batteryPct: Int? = null,
        isCharging: Boolean? = null,
        deviceAdminActive: Boolean? = null,
        accessibilityHealthy: Boolean? = null
    ): HeartbeatOutcome = withContext(Dispatchers.IO) {
        val path = "/api/v1/child/heartbeat"
        try {
            val jsonBody = JSONObject().apply {
                if (batteryPct != null) put("batteryPct", batteryPct)
                if (isCharging != null) put("isCharging", isCharging)
                if (deviceAdminActive != null) put("deviceAdminActive", deviceAdminActive)
                if (accessibilityHealthy != null) put("accessibilityHealthy", accessibilityHealthy)
            }.toString()

            val response = executeRequest(path, "POST", jsonBody, bearerToken = deviceToken)
            when (response.code) {
                in 200..299 -> HeartbeatOutcome.Success
                401, 403 -> HeartbeatOutcome.TokenExpiredOrRevoked(
                    response.code,
                    "Device token rejected or expired (HTTP ${response.code})",
                    response.backendCode()
                )
                else -> HeartbeatOutcome.TransientError(
                    response.code,
                    "Heartbeat failed with HTTP ${response.code}"
                )
            }
        } catch (e: Exception) {
            HeartbeatOutcome.TransientError(null, e.localizedMessage ?: "Network transport error during heartbeat")
        }
    }

    /**
     * Atomically rotates rotating refresh token and obtains a new 1-hour access JWT.
     * Calls POST /api/v1/child/refresh-token.
     */
    suspend fun refreshDeviceToken(
        refreshToken: String,
        deviceId: String? = null
    ): RefreshTokenResult = withContext(Dispatchers.IO) {
        val path = "/api/v1/child/refresh-token"
        try {
            val jsonBody = JSONObject().apply {
                put("refreshToken", refreshToken)
                if (!deviceId.isNullOrBlank()) {
                    put("deviceId", deviceId)
                }
            }.toString()

            val response = executeRequest(path, "POST", jsonBody)
            if (response.code in 200..299) {
                val json = JSONObject(response.body)
                val newAccessToken = json.optString("deviceToken").takeIf { it.isNotBlank() }
                val newRefreshToken = json.optString("refreshToken").takeIf { it.isNotBlank() }
                if (newAccessToken != null && newRefreshToken != null) {
                    RefreshTokenResult(
                        success = true,
                        deviceToken = newAccessToken,
                        refreshToken = newRefreshToken,
                        statusCode = response.code,
                        message = "Tokens refreshed successfully"
                    )
                } else {
                    RefreshTokenResult(
                        success = false,
                        statusCode = response.code,
                        message = "Malformed response from refresh-token endpoint"
                    )
                }
            } else {
                RefreshTokenResult(
                    success = false,
                    statusCode = response.code,
                    message = "Refresh rejected (HTTP ${response.code})",
                    errorCode = response.backendErrorCode()
                )
            }
        } catch (e: Exception) {
            RefreshTokenResult(
                success = false,
                statusCode = 0,
                message = e.localizedMessage ?: "Network error during token refresh"
            )
        }
    }

    internal data class HttpResponse(
        val code: Int,
        val body: String,
        val retryAfterSeconds: Long? = null,
        val errorCode: String? = null
    ) {
        fun backendErrorCode(): String? = errorCode ?: runCatching {
            JSONObject(body).optString("code").takeIf(String::isNotBlank)
        }.getOrNull()
    }

    internal var requestOverride: ((path: String, method: String, jsonBody: String?, bearerToken: String?, extraHeaders: Map<String, String>) -> HttpResponse)? = null

    private fun executeRequest(
        path: String,
        method: String,
        jsonBody: String?,
        bearerToken: String? = null,
        extraHeaders: Map<String, String> = emptyMap()
    ): HttpResponse {
        requestOverride?.let { return it(path, method, jsonBody, bearerToken, extraHeaders) }
        val endpoint = URL(baseUrl)
        require(isAllowedOrigin(endpoint, com.parentalcontrol.child.BuildConfig.DEBUG)) {
            "Origin not permitted: $baseUrl"
        }
        return executeHttpRequest(baseUrl.trimEnd('/') + path, method, jsonBody, bearerToken, extraHeaders)
    }

    private fun executeHttpRequest(
        urlString: String,
        method: String,
        jsonBody: String?,
        bearerToken: String? = null,
        extraHeaders: Map<String, String> = emptyMap()
    ): HttpResponse {
        val url = URL(urlString)
        val conn = (url.openConnection() as HttpURLConnection).apply {
            instanceFollowRedirects = false
            requestMethod = method
            connectTimeout = 8000
            readTimeout = 10000
            setRequestProperty("Content-Type", "application/json; charset=UTF-8")
            setRequestProperty("Accept", "application/json")
            if (!bearerToken.isNullOrBlank()) {
                setRequestProperty("Authorization", "Bearer $bearerToken")
            }
            extraHeaders.forEach { (key, value) ->
                setRequestProperty(key, value)
            }
        }

        if (!jsonBody.isNullOrBlank() && (method == "POST" || method == "PUT" || method == "PATCH")) {
            conn.doOutput = true
            OutputStreamWriter(conn.outputStream, Charsets.UTF_8).use { writer ->
                writer.write(jsonBody)
                writer.flush()
            }
        }

        val responseCode = conn.responseCode
        val retryAfterSeconds = conn.getHeaderField("Retry-After")?.trim()?.toLongOrNull()
        val inputStream = if (responseCode in 200..299) conn.inputStream else conn.errorStream
        val responseBody = if (inputStream != null) {
            BufferedReader(InputStreamReader(inputStream, Charsets.UTF_8)).use { it.readText() }
        } else {
            ""
        }
        conn.disconnect()
        return HttpResponse(responseCode, responseBody, retryAfterSeconds)
    }

}
