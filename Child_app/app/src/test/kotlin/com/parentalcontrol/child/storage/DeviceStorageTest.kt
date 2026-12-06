package com.parentalcontrol.child.storage

import android.content.Context
import android.content.SharedPreferences
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

class DeviceStorageTest {

    private lateinit var mockSharedPreferences: MockSharedPreferences
    private lateinit var deviceStorage: DeviceStorage

    private val validDeviceId = "a1b2c3d4-e5f6-4a1b-8c2d-3e4f5a6b7c8d"
    private val validParentId = "98765432-10fe-4dcb-a987-6543210fedcb"

    @Before
    fun setUp() {
        mockSharedPreferences = MockSharedPreferences()
        deviceStorage = DeviceStorage.createForTesting(mockSharedPreferences)
    }

    @Test
    fun testInitialStateIsUnpaired() {
        val session = deviceStorage.getSession()
        assertEquals(PairingStatus.UNPAIRED, session.status)
        assertNull(session.deviceId)
        assertFalse(deviceStorage.isPaired())
    }

    @Test
    fun consentAndPendingEnrollmentSurviveStorageRecreation() {
        val attempt = Enrollment(UUID.randomUUID().toString(), "012345678")
        assertFalse(deviceStorage.hasConsent)
        deviceStorage.acceptPolicy()
        val installation = deviceStorage.installationId
        deviceStorage.saveEnrollment(attempt)
        val restored = DeviceStorage.createForTesting(mockSharedPreferences)
        assertTrue(restored.hasConsent)
        assertEquals(installation, restored.installationId)
        assertNotNull(restored.acceptedAt)
        assertEquals(attempt, restored.enrollment())
        assertFalse(restored.isPaired())
        restored.clearEnrollment()
        assertNull(deviceStorage.enrollment())
        assertEquals(installation, deviceStorage.installationId)
    }

    @Test
    fun verifiedConsentRestoreKeepsBackendTimestampAndPolicyVersion() {
        deviceStorage.acceptPolicy()
        val backendTimestamp = "2024-04-03T02:01:00Z"
        deviceStorage.restoreVerifiedPolicy(DeviceStorage.POLICY_VERSION, backendTimestamp)
        assertEquals(backendTimestamp, deviceStorage.acceptedAt)
        assertTrue(deviceStorage.hasConsent)
    }

    @Test(expected = IllegalArgumentException::class)
    fun verifiedConsentRestoreRejectsUnknownPolicyVersion() {
        deviceStorage.acceptPolicy()
        deviceStorage.restoreVerifiedPolicy("unknown", "2024-04-03T02:01:00Z")
    }

    @Test(expected = IllegalStateException::class)
    fun enrollmentCannotStartBeforeConsent() {
        deviceStorage.saveEnrollment(Enrollment(UUID.randomUUID().toString(), null))
    }

    @Test
    fun credentialPersistenceAtomicallyReplacesPendingChallengeWithReceipt() {
        deviceStorage.acceptPolicy()
        val challenge = Enrollment(UUID.randomUUID().toString(), null, validDeviceId, "poll")
        deviceStorage.saveEnrollment(challenge)
        deviceStorage.savePairingSessionWithPendingAck(validDeviceId, "access", validParentId, "Phone",
            validDeviceId, "poll", "refresh")
        val afterRestart = DeviceStorage.createForTesting(mockSharedPreferences)
        assertNull(afterRestart.enrollment())
        assertEquals(validDeviceId to "poll", afterRestart.getPendingPairAck())
        assertEquals(validParentId, afterRestart.getSession().parentId)
        assertEquals("refresh", afterRestart.getSession().refreshToken)
        afterRestart.clearPendingPairAck()
        assertTrue(afterRestart.isPaired())
        assertNull(afterRestart.getPendingPairAck())
    }

    @Test
    fun testSavePairingSessionPersistsCorrectlyWithValidUUIDs() {
        deviceStorage.savePairingSession(
            deviceId = validDeviceId,
            deviceToken = "token_abcdef",
            parentId = validParentId,
            childName = "Alex",
            refreshToken = "refresh_xyz_123"
        )

        assertTrue(deviceStorage.isPaired())
        val session = deviceStorage.getSession()
        assertEquals(PairingStatus.PAIRED, session.status)
        assertEquals(validDeviceId, session.deviceId)
        assertEquals("token_abcdef", session.deviceToken)
        assertEquals("refresh_xyz_123", session.refreshToken)
        assertEquals(validParentId, session.parentId)
        assertEquals("Alex", session.childName)
        assertTrue(session.pairedAtEpochMs > 0)
    }

    @Test
    fun testCorruptNonUuidDeviceIdTriggersRepairState() {
        deviceStorage.savePairingSession(
            deviceId = "not-a-valid-uuid",
            deviceToken = "token_abcdef",
            parentId = validParentId,
            childName = "Alex"
        )

        // isPaired() must detect non-UUID format, mark repair, and return false
        assertFalse(deviceStorage.isPaired())
        val session = deviceStorage.getSession()
        assertEquals(PairingStatus.PAIRING_REQUIRES_REPAIR, session.status)
        assertNull(session.deviceId)
        assertNull(session.deviceToken)
    }

    @Test
    fun testCorruptNonUuidParentIdTriggersRepairState() {
        deviceStorage.savePairingSession(
            deviceId = validDeviceId,
            deviceToken = "token_abcdef",
            parentId = "corrupt-parent-id",
            childName = "Alex"
        )

        assertFalse(deviceStorage.isPaired())
        val session = deviceStorage.getSession()
        assertEquals(PairingStatus.PAIRING_REQUIRES_REPAIR, session.status)
    }

    @Test
    fun testMissingDeviceTokenTriggersRepairState() {
        // Manually place state with missing token
        mockSharedPreferences.edit()
            .putString(DeviceStorage.KEY_DEVICE_ID, validDeviceId)
            .putString(DeviceStorage.KEY_PARENT_ID, validParentId)
            .putString(DeviceStorage.KEY_STATUS, PairingStatus.PAIRED.name)
            .apply()

        assertFalse(deviceStorage.isPaired())
        assertEquals(PairingStatus.PAIRING_REQUIRES_REPAIR, deviceStorage.getSession().status)
    }

    @Test
    fun testMissingRefreshTokenTriggersRepairState() {
        // Paired session missing refreshToken must atomically reset to PAIRING_REQUIRES_REPAIR
        deviceStorage.savePairingSession(
            deviceId = validDeviceId,
            deviceToken = "token_abcdef",
            parentId = validParentId,
            childName = "Alex",
            refreshToken = null
        )

        assertFalse(deviceStorage.isPaired())
        val session = deviceStorage.getSession()
        assertEquals(PairingStatus.PAIRING_REQUIRES_REPAIR, session.status)
        assertNull(session.deviceId)
        assertNull(session.deviceToken)
        assertNull(session.refreshToken)
    }

    @Test
    fun testBlankRefreshTokenTriggersRepairState() {
        deviceStorage.savePairingSession(
            deviceId = validDeviceId,
            deviceToken = "token_abcdef",
            parentId = validParentId,
            childName = "Alex",
            refreshToken = "   "
        )

        assertFalse(deviceStorage.isPaired())
        val session = deviceStorage.getSession()
        assertEquals(PairingStatus.PAIRING_REQUIRES_REPAIR, session.status)
    }

    @Test
    fun testClearPairingSessionResetsToUnpaired() {
        deviceStorage.savePairingSession(
            deviceId = validDeviceId,
            deviceToken = "token_abc",
            parentId = validParentId,
            childName = "Kid",
            refreshToken = "refresh_token_123"
        )
        assertTrue(deviceStorage.isPaired())

        deviceStorage.clearPairingSession()
        assertFalse(deviceStorage.isPaired())
        assertEquals(PairingStatus.UNPAIRED, deviceStorage.getSession().status)
        assertNull(deviceStorage.getSession().deviceId)
    }

    @Test
    fun testUpdateTokensPersistsNewTokens() {
        deviceStorage.savePairingSession(
            deviceId = validDeviceId,
            deviceToken = "old_token",
            parentId = validParentId,
            childName = "Kid",
            refreshToken = "old_refresh"
        )
        deviceStorage.updateTokens("new_rotated_token", "new_rotated_refresh")

        val session = deviceStorage.getSession()
        assertEquals("new_rotated_token", session.deviceToken)
        assertEquals("new_rotated_refresh", session.refreshToken)
    }

    @Test
    fun testPendingPairAckPersistenceAndClear() {
        assertNull(deviceStorage.getPendingPairAck())

        deviceStorage.savePendingPairAck("sess-uuid-1234", "polling-token-abcd")
        val pending = deviceStorage.getPendingPairAck()
        assertEquals("sess-uuid-1234", pending?.first)
        assertEquals("polling-token-abcd", pending?.second)

        deviceStorage.clearPendingPairAck()
        assertNull(deviceStorage.getPendingPairAck())
    }

    @Test
    fun testPendingPairAckPersistenceWithoutPollingToken() {
        assertNull(deviceStorage.getPendingPairAck())
        assertNull(deviceStorage.getPendingPairAckSessionId())

        // Modern ACK protocol does not require polling token
        deviceStorage.savePendingPairAck("sess-uuid-5678", "")
        val pending = deviceStorage.getPendingPairAck()
        assertNotNull(pending)
        assertEquals("sess-uuid-5678", pending?.first)
        assertNull(pending?.second)
        assertEquals("sess-uuid-5678", deviceStorage.getPendingPairAckSessionId())

        // Survives simulated restart
        val restarted = DeviceStorage.createForTesting(mockSharedPreferences)
        val restartedPending = restarted.getPendingPairAck()
        assertNotNull(restartedPending)
        assertEquals("sess-uuid-5678", restartedPending?.first)
        assertEquals("sess-uuid-5678", restarted.getPendingPairAckSessionId())

        restarted.clearPendingPairAck()
        assertNull(restarted.getPendingPairAck())
        assertNull(restarted.getPendingPairAckSessionId())
    }

    @Test
    fun testAtomicSavePairingSessionWithPendingAckWithoutPollingToken() {
        deviceStorage.acceptPolicy()
        deviceStorage.savePairingSessionWithPendingAck(
            deviceId = validDeviceId,
            deviceToken = "token-xyz",
            parentId = validParentId,
            childName = "Test Child",
            sessionId = "session-atomic-1",
            pollingToken = null,
            refreshToken = "refresh-xyz"
        )

        // Verify credentials and pending ACK are persisted atomically
        assertTrue(deviceStorage.isPaired())
        assertEquals("session-atomic-1", deviceStorage.getPendingPairAckSessionId())
        assertEquals("session-atomic-1", deviceStorage.getPendingPairAck()?.first)

        // Survives process termination
        val restarted = DeviceStorage.createForTesting(mockSharedPreferences)
        assertTrue(restarted.isPaired())
        assertEquals("session-atomic-1", restarted.getPendingPairAckSessionId())
        assertEquals(validDeviceId, restarted.getSession().deviceId)
        assertEquals("token-xyz", restarted.getSession().deviceToken)

        // Clearing pending ACK preserves paired credentials
        restarted.clearPendingPairAck()
        assertTrue(restarted.isPaired())
        assertNull(restarted.getPendingPairAck())
    }

    @Test
    fun testSavePairingSessionWithPendingAckAtomic() {
        assertNull(deviceStorage.getPendingPairAck())
        assertFalse(deviceStorage.isPaired())

        deviceStorage.savePairingSessionWithPendingAck(
            deviceId = validDeviceId,
            deviceToken = "token-atomic-1",
            parentId = validParentId,
            childName = "Atomic Kid",
            sessionId = "session-atomic-uuid",
            pollingToken = "poll-atomic-token",
            refreshToken = "refresh-atomic-token"
        )

        assertTrue(deviceStorage.isPaired())
        val session = deviceStorage.getSession()
        assertEquals(validDeviceId, session.deviceId)
        assertEquals("token-atomic-1", session.deviceToken)
        assertEquals("refresh-atomic-token", session.refreshToken)
        assertEquals(validParentId, session.parentId)
        assertEquals("Atomic Kid", session.childName)

        val pending = deviceStorage.getPendingPairAck()
        assertEquals("session-atomic-uuid", pending?.first)
        assertEquals("poll-atomic-token", pending?.second)

        deviceStorage.clearPendingPairAck()
        assertNull(deviceStorage.getPendingPairAck())
        assertTrue(deviceStorage.isPaired())
    }

    @Test
    fun testSetupStageLifecycleAndRestartRestoration() {
        // 1. Unpaired default state
        assertFalse(deviceStorage.isPaired())
        assertEquals(SetupStage.NOT_STARTED, deviceStorage.setupStage)
        assertFalse(deviceStorage.setupStarted)

        // 2. Pending enrollment persisted across restart
        deviceStorage.acceptPolicy()
        deviceStorage.saveEnrollment(Enrollment("req-1", "123456789", sessionId = "sess-1", pollingToken = "poll-1"))
        val afterEnrollmentRestart = DeviceStorage.createForTesting(mockSharedPreferences)
        assertEquals("sess-1", afterEnrollmentRestart.enrollment()?.sessionId)

        // 3. Credential ACK pending + Paired (setup not started)
        afterEnrollmentRestart.savePairingSessionWithPendingAck(
            deviceId = validDeviceId,
            deviceToken = "tok-1",
            parentId = validParentId,
            childName = "Kid",
            sessionId = "sess-1",
            pollingToken = "poll-1",
            refreshToken = "ref-1"
        )
        val afterAckRestart = DeviceStorage.createForTesting(mockSharedPreferences)
        assertNotNull(afterAckRestart.getPendingPairAck())
        assertTrue(afterAckRestart.isPaired())
        assertEquals(SetupStage.NOT_STARTED, afterAckRestart.setupStage)

        // 4. ACK cleared -> stays on SetupStage.NOT_STARTED across restart until Setup button clicked
        afterAckRestart.clearPendingPairAck()
        val afterSuccessRestart = DeviceStorage.createForTesting(mockSharedPreferences)
        assertNull(afterSuccessRestart.getPendingPairAck())
        assertTrue(afterSuccessRestart.isPaired())
        assertEquals(SetupStage.NOT_STARTED, afterSuccessRestart.setupStage)

        // 5. Explicit Setup click -> STARTED persisted and restored across restart
        afterSuccessRestart.setupStage = SetupStage.STARTED
        val afterStartedRestart = DeviceStorage.createForTesting(mockSharedPreferences)
        assertTrue(afterStartedRestart.isPaired())
        assertEquals(SetupStage.STARTED, afterStartedRestart.setupStage)
        assertTrue(afterStartedRestart.setupStarted)

        // 6. Temporary verification failure -> preserves pairing across restart
        afterStartedRestart.setupStage = SetupStage.TEMPORARY_FAILURE
        val afterTempFailureRestart = DeviceStorage.createForTesting(mockSharedPreferences)
        assertTrue(afterTempFailureRestart.isPaired())
        assertEquals(SetupStage.TEMPORARY_FAILURE, afterTempFailureRestart.setupStage)

        // 7. Initial setup completed -> terminal state restored across restart
        afterTempFailureRestart.setupStage = SetupStage.COMPLETED
        val afterCompletedRestart = DeviceStorage.createForTesting(mockSharedPreferences)
        assertTrue(afterCompletedRestart.isPaired())
        assertEquals(SetupStage.COMPLETED, afterCompletedRestart.setupStage)

        // 8. Confirmed invalid/revoked association -> PAIRING_REQUIRES_REPAIR, setupStage reset
        afterCompletedRestart.markPairingRequiresRepair()
        val afterRevokedRestart = DeviceStorage.createForTesting(mockSharedPreferences)
        assertFalse(afterRevokedRestart.isPaired())
        assertEquals(PairingStatus.PAIRING_REQUIRES_REPAIR, afterRevokedRestart.getSession().status)
        assertEquals(SetupStage.NOT_STARTED, afterRevokedRestart.setupStage)
    }

    @Test
    fun testLegacySetupStartedBooleanMigratesToStartedStage() {
        mockSharedPreferences.edit().putBoolean("setupStarted", true).commit()
        val restored = DeviceStorage.createForTesting(mockSharedPreferences)
        assertEquals(SetupStage.STARTED, restored.setupStage)
        assertTrue(restored.setupStarted)
    }

    @Test
    fun testPermissionsPendingStageAndAutoStartConfirmation() {
        deviceStorage.setupStage = SetupStage.PERMISSIONS_PENDING
        assertFalse(deviceStorage.isAutoStartConfirmed)
        deviceStorage.isAutoStartConfirmed = true

        val restored = DeviceStorage.createForTesting(mockSharedPreferences)
        assertEquals(SetupStage.PERMISSIONS_PENDING, restored.setupStage)
        assertTrue(restored.isAutoStartConfirmed)
    }

    @Test
    fun testPermissionAuditGatingByOsOemAndAllVisibleGranted() {
        val activeFeatures28 = com.parentalcontrol.child.permissions.DeviceCompatibilityProfile(
            sdkInt = 28,
            manufacturer = "Google",
            hasAutoStartSetting = false,
            isCameraFeatureEnabled = true,
            isMicrophoneFeatureEnabled = true,
            isLocationFeatureEnabled = true,
            isActivityRecognitionFeatureEnabled = true
        )
        val preQPixel = com.parentalcontrol.child.permissions.buildPermissionAuditResult(
            profile = activeFeatures28,
            grantedItems = emptySet()
        )
        assertFalse(com.parentalcontrol.child.permissions.ChildPermissionId.ACTIVITY_RECOGNITION in preQPixel.visibleItems)
        assertFalse(com.parentalcontrol.child.permissions.ChildPermissionId.AUTO_START in preQPixel.visibleItems)
        assertFalse(preQPixel.allVisibleGranted)

        val activeFeatures35 = activeFeatures28.copy(
            sdkInt = 35,
            manufacturer = "vivo",
            hasAutoStartSetting = true
        )
        val vivoAndroid15 = com.parentalcontrol.child.permissions.buildPermissionAuditResult(
            profile = activeFeatures35,
            grantedItems = com.parentalcontrol.child.permissions.ChildPermissionId.entries.toSet() -
                com.parentalcontrol.child.permissions.ChildPermissionId.DEVICE_ADMIN
        )
        assertTrue(com.parentalcontrol.child.permissions.ChildPermissionId.ACTIVITY_RECOGNITION in vivoAndroid15.visibleItems)
        assertTrue(com.parentalcontrol.child.permissions.ChildPermissionId.AUTO_START in vivoAndroid15.visibleItems)
        assertFalse(vivoAndroid15.allVisibleGranted)

        val vivoAllGranted = com.parentalcontrol.child.permissions.buildPermissionAuditResult(
            profile = activeFeatures35,
            grantedItems = com.parentalcontrol.child.permissions.ChildPermissionId.entries.toSet()
        )
        assertTrue(vivoAllGranted.allVisibleGranted)
        assertTrue(com.parentalcontrol.child.permissions.buildAutoPromptQueue(vivoAllGranted).isEmpty())

        val partialRuntime = com.parentalcontrol.child.permissions.buildPermissionAuditResult(
            profile = activeFeatures35,
            grantedItems = setOf(
                com.parentalcontrol.child.permissions.ChildPermissionId.CAMERA,
                com.parentalcontrol.child.permissions.ChildPermissionId.LOCATION
            )
        )
        assertEquals(
            listOf(
                com.parentalcontrol.child.permissions.ChildPermissionId.MICROPHONE,
                com.parentalcontrol.child.permissions.ChildPermissionId.ACTIVITY_RECOGNITION
            ),
            com.parentalcontrol.child.permissions.buildAutoPromptQueue(partialRuntime)
        )
    }

    @Test
    fun testSkippedAndDeniedOncePermissionsPersistenceAndAudit() {
        deviceStorage.deniedOncePermissions = setOf("CAMERA", "MICROPHONE")
        deviceStorage.skippedPermissions = setOf("CAMERA")
        val restored = DeviceStorage.createForTesting(mockSharedPreferences)
        assertEquals(setOf("CAMERA", "MICROPHONE"), restored.deniedOncePermissions)
        assertEquals(setOf("CAMERA"), restored.skippedPermissions)

        val allGrantedExceptSkippedCamera = com.parentalcontrol.child.permissions.buildPermissionAuditResult(
            sdkInt = 35,
            manufacturer = "vivo",
            grantedItems = com.parentalcontrol.child.permissions.ChildPermissionId.entries.toSet() -
                com.parentalcontrol.child.permissions.ChildPermissionId.CAMERA,
            skippedNames = restored.skippedPermissions
        )
        assertTrue(allGrantedExceptSkippedCamera.allVisibleGranted)
        assertFalse(
            com.parentalcontrol.child.permissions.ChildPermissionId.CAMERA in
                com.parentalcontrol.child.permissions.buildAutoPromptQueue(allGrantedExceptSkippedCamera)
        )
    }

    @Test
    fun testOwnNotificationGroupAndSkipHistoryIndependence() {
        deviceStorage.skippedPermissions = setOf("POST_NOTIFICATIONS")
        val restored = DeviceStorage.createForTesting(mockSharedPreferences)
        val requiredSet = setOf(
            com.parentalcontrol.child.permissions.ChildPermissionId.ACCESSIBILITY,
            com.parentalcontrol.child.permissions.ChildPermissionId.OVERLAY,
            com.parentalcontrol.child.permissions.ChildPermissionId.NOTIFICATIONS_ACCESS,
            com.parentalcontrol.child.permissions.ChildPermissionId.BATTERY_OPTIMIZATION,
            com.parentalcontrol.child.permissions.ChildPermissionId.DEVICE_ADMIN
        )
        val audit = com.parentalcontrol.child.permissions.buildPermissionAuditResult(
            profile = com.parentalcontrol.child.permissions.DeviceCompatibilityProfile(
                sdkInt = 35,
                manufacturer = "Google",
                hasAutoStartSetting = false
            ),
            grantedItems = requiredSet,
            skippedNames = restored.skippedPermissions
        )
        assertTrue(audit.allRequiredHandled)
        assertEquals("All enabled", com.parentalcontrol.child.permissions.computeBasicPermissionsStatus(audit))
        assertTrue(
            com.parentalcontrol.child.permissions.PERMISSION_GROUPS.none {
                com.parentalcontrol.child.permissions.ChildPermissionId.POST_NOTIFICATIONS in it.items
            }
        )
        assertTrue(com.parentalcontrol.child.permissions.ChildPermissionId.POST_NOTIFICATIONS in audit.visibleItems)
        assertFalse(com.parentalcontrol.child.permissions.ChildPermissionId.POST_NOTIFICATIONS in audit.requiredItems)
    }

    @Test
    fun testUsageAccessAuthorizationPersistenceAndAssociationReset() {
        assertFalse(deviceStorage.isUsageAccessAuthorized)
        deviceStorage.isUsageAccessAuthorized = true
        assertTrue(DeviceStorage.createForTesting(mockSharedPreferences).isUsageAccessAuthorized)

        val unauthorizedAudit = com.parentalcontrol.child.permissions.buildPermissionAuditResult(
            profile = com.parentalcontrol.child.permissions.DeviceCompatibilityProfile(
                sdkInt = 35,
                manufacturer = "Google",
                hasAutoStartSetting = false,
                isUsageAccessFeatureEnabled = true,
                isUsageAccessAuthorized = false
            ),
            grantedItems = setOf(
                com.parentalcontrol.child.permissions.ChildPermissionId.ACCESSIBILITY,
                com.parentalcontrol.child.permissions.ChildPermissionId.OVERLAY,
                com.parentalcontrol.child.permissions.ChildPermissionId.NOTIFICATIONS_ACCESS,
                com.parentalcontrol.child.permissions.ChildPermissionId.BATTERY_OPTIMIZATION,
                com.parentalcontrol.child.permissions.ChildPermissionId.DEVICE_ADMIN
            )
        )
        assertFalse(com.parentalcontrol.child.permissions.ChildPermissionId.USAGE_ACCESS in unauthorizedAudit.visibleItems)
        assertTrue(unauthorizedAudit.allRequiredHandled)

        val authorizedDenied = com.parentalcontrol.child.permissions.buildPermissionAuditResult(
            profile = com.parentalcontrol.child.permissions.DeviceCompatibilityProfile(
                sdkInt = 35,
                manufacturer = "Google",
                hasAutoStartSetting = false,
                isUsageAccessFeatureEnabled = true,
                isUsageAccessAuthorized = true
            ),
            grantedItems = emptySet()
        )
        assertTrue(com.parentalcontrol.child.permissions.ChildPermissionId.USAGE_ACCESS in authorizedDenied.visibleItems)
        assertFalse(authorizedDenied.isItemSatisfied(com.parentalcontrol.child.permissions.ChildPermissionId.USAGE_ACCESS))
        val usageLimits = com.parentalcontrol.child.permissions.PERMISSION_GROUPS.first { it.title == "Usage Limits" }
        assertTrue(
            com.parentalcontrol.child.permissions.ChildPermissionId.USAGE_ACCESS in
                com.parentalcontrol.child.permissions.filterChecklistGroupItems(usageLimits, authorizedDenied, isFromDashboard = true)
        )

        deviceStorage.clearPairingSession()
        assertFalse(deviceStorage.isUsageAccessAuthorized)
    }

    @Test
    fun testUsageAccessLifecycleQueryStatesAndWithdrawalPreservesSetup() {
        deviceStorage.setupStage = SetupStage.COMPLETED
        deviceStorage.basicSetupCompletedServerConfirmed = true
        var queryCalled = false

        // Inactive feature -> Inactive, never queries UsageStats
        assertEquals(
            com.parentalcontrol.child.permissions.DailyScreenTimeState.Inactive,
            com.parentalcontrol.child.permissions.queryDailyScreenTimeState(
                context = null,
                storage = deviceStorage,
                permissionStatusOverride = com.parentalcontrol.child.permissions.PermissionGrantStatus.GRANTED,
                statsFetcher = { _, _ -> queryCalled = true; emptyList() }
            )
        )
        assertFalse(queryCalled)

        // Activated but OS permission denied -> PermissionDenied, never queries
        deviceStorage.isUsageAccessAuthorized = true
        assertEquals(
            com.parentalcontrol.child.permissions.DailyScreenTimeState.PermissionDenied,
            com.parentalcontrol.child.permissions.queryDailyScreenTimeState(
                context = null,
                storage = deviceStorage,
                permissionStatusOverride = com.parentalcontrol.child.permissions.PermissionGrantStatus.DENIED,
                statsFetcher = { _, _ -> queryCalled = true; emptyList() }
            )
        )
        assertFalse(queryCalled)

        // Verification unavailable -> VerificationUnavailable
        assertEquals(
            com.parentalcontrol.child.permissions.DailyScreenTimeState.VerificationUnavailable,
            com.parentalcontrol.child.permissions.queryDailyScreenTimeState(
                context = null,
                storage = deviceStorage,
                permissionStatusOverride = com.parentalcontrol.child.permissions.PermissionGrantStatus.UNKNOWN,
                statsFetcher = { _, _ -> queryCalled = true; emptyList() }
            )
        )
        assertFalse(queryCalled)

        // Granted + query exception -> QueryFailed (never 0 minutes)
        assertEquals(
            com.parentalcontrol.child.permissions.DailyScreenTimeState.QueryFailed,
            com.parentalcontrol.child.permissions.queryDailyScreenTimeState(
                context = null,
                storage = deviceStorage,
                permissionStatusOverride = com.parentalcontrol.child.permissions.PermissionGrantStatus.GRANTED,
                statsFetcher = { _, _ -> error("UsageStats IPC failure") }
            )
        )

        // Granted + nonzero usage -> Available
        assertEquals(
            com.parentalcontrol.child.permissions.DailyScreenTimeState.Available(5L, 1),
            com.parentalcontrol.child.permissions.queryDailyScreenTimeState(
                context = null,
                storage = deviceStorage,
                permissionStatusOverride = com.parentalcontrol.child.permissions.PermissionGrantStatus.GRANTED,
                statsFetcher = { _, _ -> listOf("com.example.app" to 300_000L) }
            )
        )

        // Withdraw authorization -> Inactive, pending sync flagged, setup completion preserved!
        com.parentalcontrol.child.permissions.withdrawUsageAccessAuthorization(deviceStorage)
        assertFalse(deviceStorage.isUsageAccessAuthorized)
        assertTrue(deviceStorage.pendingPermissionSync)
        assertEquals(SetupStage.COMPLETED, deviceStorage.setupStage)
        assertTrue(deviceStorage.basicSetupCompletedServerConfirmed)
        assertEquals(
            com.parentalcontrol.child.permissions.DailyScreenTimeState.Inactive,
            com.parentalcontrol.child.permissions.queryDailyScreenTimeState(
                context = null,
                storage = deviceStorage,
                permissionStatusOverride = com.parentalcontrol.child.permissions.PermissionGrantStatus.GRANTED,
                statsFetcher = { _, _ -> error("Must not query when inactive") }
            )
        )
    }

    @Test
    fun testPostChecklistStagesAndUsageSafetyStatus() {
        deviceStorage.setupStage = SetupStage.USAGE_SAFETY_PENDING
        deviceStorage.hasOpenedUsageSafety = true
        deviceStorage.isAppIconHidden = true
        deviceStorage.hasViewedKeepRunningGuide = true
        deviceStorage.parentEmail = "parent@example.com"

        val restored = DeviceStorage.createForTesting(mockSharedPreferences)
        assertEquals(SetupStage.USAGE_SAFETY_PENDING, restored.setupStage)
        assertTrue(restored.hasOpenedUsageSafety)
        assertTrue(restored.isAppIconHidden)
        assertTrue(restored.hasViewedKeepRunningGuide)
        assertEquals("parent@example.com", restored.parentEmail)

        restored.setupStage = SetupStage.HIDE_ICON_PENDING
        assertEquals(SetupStage.HIDE_ICON_PENDING, DeviceStorage.createForTesting(mockSharedPreferences).setupStage)
        restored.setupStage = SetupStage.BASIC_COMPLETE_PENDING
        assertEquals(SetupStage.BASIC_COMPLETE_PENDING, DeviceStorage.createForTesting(mockSharedPreferences).setupStage)

        assertEquals("Not enabled", com.parentalcontrol.child.permissions.computeUsageSafetyStatus(0, 5))
        assertEquals("Partially enabled", com.parentalcontrol.child.permissions.computeUsageSafetyStatus(2, 5))
        assertEquals("All enabled", com.parentalcontrol.child.permissions.computeUsageSafetyStatus(5, 5))

        val noneBasic = com.parentalcontrol.child.permissions.buildPermissionAuditResult(35, "vivo", emptySet())
        assertEquals("Not enabled", com.parentalcontrol.child.permissions.computeBasicPermissionsStatus(noneBasic))

        val skippedBasic = com.parentalcontrol.child.permissions.buildPermissionAuditResult(
            sdkInt = 35,
            manufacturer = "vivo",
            grantedItems = com.parentalcontrol.child.permissions.ChildPermissionId.entries.toSet() -
                com.parentalcontrol.child.permissions.ChildPermissionId.OVERLAY,
            skippedNames = setOf("OVERLAY")
        )
        assertEquals("Partially enabled", com.parentalcontrol.child.permissions.computeBasicPermissionsStatus(skippedBasic))

        val allBasic = com.parentalcontrol.child.permissions.buildPermissionAuditResult(
            sdkInt = 35,
            manufacturer = "vivo",
            grantedItems = com.parentalcontrol.child.permissions.ChildPermissionId.entries.toSet()
        )
        assertEquals("All enabled", com.parentalcontrol.child.permissions.computeBasicPermissionsStatus(allBasic))
    }

    @Test
    fun testAutoStartApplicabilityAndAssociationScopedCleanup() {
        val noSeparateAutoStart = com.parentalcontrol.child.permissions.buildPermissionAuditResult(
            sdkInt = 35,
            manufacturer = "vivo",
            grantedItems = com.parentalcontrol.child.permissions.ChildPermissionId.entries.toSet() -
                com.parentalcontrol.child.permissions.ChildPermissionId.AUTO_START,
            hasAutoStartSetting = false,
            isAutoStartConfirmed = false
        )
        assertFalse(com.parentalcontrol.child.permissions.ChildPermissionId.AUTO_START in noSeparateAutoStart.visibleItems)
        assertEquals(
            com.parentalcontrol.child.permissions.AutoStartStatus.UNKNOWN,
            noSeparateAutoStart.autoStartStatus
        )
        assertTrue(noSeparateAutoStart.allRequiredHandled)

        val unconfirmedAutoStart = com.parentalcontrol.child.permissions.buildPermissionAuditResult(
            sdkInt = 35,
            manufacturer = "vivo",
            grantedItems = com.parentalcontrol.child.permissions.ChildPermissionId.entries.toSet() -
                com.parentalcontrol.child.permissions.ChildPermissionId.AUTO_START,
            hasAutoStartSetting = true,
            isAutoStartConfirmed = false
        )
        assertTrue(com.parentalcontrol.child.permissions.ChildPermissionId.AUTO_START in unconfirmedAutoStart.visibleItems)
        assertEquals(
            com.parentalcontrol.child.permissions.AutoStartStatus.AVAILABLE_UNVERIFIABLE,
            unconfirmedAutoStart.autoStartStatus
        )
        assertFalse(unconfirmedAutoStart.allRequiredHandled)

        deviceStorage.parentEmail = "parentA@example.com"
        deviceStorage.hasCompletedBasicSetup = true
        deviceStorage.basicSetupCompletedServerConfirmed = true
        deviceStorage.pendingSetupCompleteSync = true
        deviceStorage.skippedPermissions = setOf("CAMERA")
        deviceStorage.isAutoStartConfirmed = true
        deviceStorage.isAppIconHidden = true

        deviceStorage.clearPairingSession()
        assertNull(deviceStorage.parentEmail)
        assertFalse(deviceStorage.hasCompletedBasicSetup)
        assertFalse(deviceStorage.basicSetupCompletedServerConfirmed)
        assertFalse(deviceStorage.pendingSetupCompleteSync)
        assertTrue(deviceStorage.skippedPermissions.isEmpty())
        assertFalse(deviceStorage.isAutoStartConfirmed)
        assertTrue(deviceStorage.isAppIconHidden)
    }
}

// In-memory SharedPreferences test implementation
internal class MockSharedPreferences : SharedPreferences {
        private val data = ConcurrentHashMap<String, Any>()

        override fun getAll(): MutableMap<String, *> = HashMap(data)

        override fun getString(key: String?, defValue: String?): String? =
            data[key] as? String ?: defValue

        override fun getStringSet(key: String?, defValues: MutableSet<String>?): MutableSet<String>? =
            @Suppress("UNCHECKED_CAST")
            data[key] as? MutableSet<String> ?: defValues

        override fun getInt(key: String?, defValue: Int): Int =
            data[key] as? Int ?: defValue

        override fun getLong(key: String?, defValue: Long): Long =
            data[key] as? Long ?: defValue

        override fun getFloat(key: String?, defValue: Float): Float =
            data[key] as? Float ?: defValue

        override fun getBoolean(key: String?, defValue: Boolean): Boolean =
            data[key] as? Boolean ?: defValue

        override fun contains(key: String?): Boolean = data.containsKey(key)

        override fun edit(): SharedPreferences.Editor = MockEditor(data)

        override fun registerOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) {}

        override fun unregisterOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) {}

        private class MockEditor(private val data: ConcurrentHashMap<String, Any>) : SharedPreferences.Editor {
            private val temp = HashMap<String, Any?>()
            private var clearFlag = false

            override fun putString(key: String, value: String?): SharedPreferences.Editor {
                if (value != null) temp[key] = value else temp.remove(key)
                return this
            }

            override fun putStringSet(key: String, values: MutableSet<String>?): SharedPreferences.Editor {
                if (values != null) temp[key] = values else temp.remove(key)
                return this
            }

            override fun putInt(key: String, value: Int): SharedPreferences.Editor {
                temp[key] = value
                return this
            }

            override fun putLong(key: String, value: Long): SharedPreferences.Editor {
                temp[key] = value
                return this
            }

            override fun putFloat(key: String, value: Float): SharedPreferences.Editor {
                temp[key] = value
                return this
            }

            override fun putBoolean(key: String, value: Boolean): SharedPreferences.Editor {
                temp[key] = value
                return this
            }

            override fun remove(key: String): SharedPreferences.Editor {
                temp[key] = null
                return this
            }

            override fun clear(): SharedPreferences.Editor {
                clearFlag = true
                return this
            }

            override fun commit(): Boolean {
                apply()
                return true
            }

            override fun apply() {
                if (clearFlag) {
                    data.clear()
                    clearFlag = false
                }
                for ((k, v) in temp) {
                    if (v == null) {
                        data.remove(k)
                    } else {
                        data[k] = v
                    }
                }
                temp.clear()
            }
        }
    }
