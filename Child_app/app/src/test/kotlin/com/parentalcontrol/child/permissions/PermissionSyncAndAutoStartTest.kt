package com.parentalcontrol.child.permissions

import com.parentalcontrol.child.network.ChildRestClient
import com.parentalcontrol.child.storage.DeviceStorage
import com.parentalcontrol.child.storage.MockSharedPreferences
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class PermissionSyncAndAutoStartTest {

    private lateinit var prefs: MockSharedPreferences
    private lateinit var storage: DeviceStorage

    private val deviceA = "a1b2c3d4-e5f6-4a1b-8c2d-3e4f5a6b7c8d"
    private val parentA = "98765432-10fe-4dcb-a987-6543210fedcb"
    private val deviceB = "b2c3d4e5-f6a7-4b2c-9d3e-4f5a6b7c8d9e"
    private val parentB = "11111111-2222-4333-8444-555555555555"

    @Before
    fun setUp() {
        prefs = MockSharedPreferences()
        storage = DeviceStorage.createForTesting(prefs)
        storage.savePairingSession(deviceA, "tokA", parentA, "Child A", "refA")
    }

    // --- Problem 1: Skip-history initialization & stale server reconciliation ---

    @Test
    fun skipHistoryInitializationDistinguishesUninitializedFromInitializedEmpty() {
        assertFalse(storage.skipHistoryInitialized)
        assertTrue(storage.skippedPermissions.isEmpty())

        // Uninitialized + empty server list -> initialized empty
        storage.skippedPermissions = emptySet()
        storage.skipHistoryInitialized = true
        assertTrue(storage.skipHistoryInitialized)

        // Restart preserves initialized empty state
        val restarted = DeviceStorage.createForTesting(prefs)
        assertTrue(restarted.skipHistoryInitialized)
        assertTrue(restarted.skippedPermissions.isEmpty())
    }

    @Test
    fun preUpgradeInstallationWithStoredSkipsOrSyncedHashIsTreatedAsInitialized() {
        val legacyPrefs = MockSharedPreferences()
        legacyPrefs.edit()
            .putStringSet(DeviceStorage.KEY_SKIPPED_PERMISSIONS, setOf("CAMERA"))
            .commit()
        val legacyStorage = DeviceStorage.createForTesting(legacyPrefs)
        assertTrue(legacyStorage.skipHistoryInitialized)

        val emptySyncedPrefs = MockSharedPreferences()
        emptySyncedPrefs.edit()
            .putString(DeviceStorage.KEY_LAST_SYNCED_PERMISSION_HASH, "abc123")
            .commit()
        val emptySyncedStorage = DeviceStorage.createForTesting(emptySyncedPrefs)
        assertTrue(emptySyncedStorage.skipHistoryInitialized)
    }

    @Test
    fun associationReplacementClearsSkipInitRevisionAndPendingSyncMarkers() {
        storage.skippedPermissions = setOf("CAMERA")
        storage.skipHistoryInitialized = true
        storage.pendingPermissionSync = true
        storage.lastSyncedPermissionHash = "hash-a"
        storage.lastSyncedPermissionRevision = 7
        storage.isAutoStartConfirmed = true

        storage.savePairingSession(deviceB, "tokB", parentB, "Child B", "refB")

        assertFalse(storage.skipHistoryInitialized)
        assertTrue(storage.skippedPermissions.isEmpty())
        assertFalse(storage.pendingPermissionSync)
        assertNull(storage.lastSyncedPermissionHash)
        assertEquals(0, storage.lastSyncedPermissionRevision)
        assertFalse(storage.isAutoStartConfirmed)
    }

    @Test
    fun clearPairingAndRepairResetSyncAndSkipMarkers() {
        storage.skippedPermissions = setOf("LOCATION")
        storage.skipHistoryInitialized = true
        storage.pendingPermissionSync = true
        storage.lastSyncedPermissionRevision = 4

        storage.markPairingRequiresRepair()
        assertFalse(storage.skipHistoryInitialized)
        assertTrue(storage.skippedPermissions.isEmpty())
        assertFalse(storage.pendingPermissionSync)
        assertEquals(0, storage.lastSyncedPermissionRevision)
    }

    // --- Problem 2 & 3: Acknowledgement parsing & state distinction ---

    @Test
    fun parsePermissionSyncResponseHandlesAcceptedStaleMalformedAndAuthErrors() {
        val accepted = ChildRestClient.instance.parsePermissionSyncResponse(
            200,
            """{"status":"ok","changed":true,"revision":5}"""
        )
        assertEquals(ChildRestClient.PermissionSyncOutcome.Accepted(5), accepted)

        val unchangedOk = ChildRestClient.instance.parsePermissionSyncResponse(
            200,
            """{"status":"ok","changed":false,"revision":5}"""
        )
        assertEquals(ChildRestClient.PermissionSyncOutcome.Accepted(5), unchangedOk)

        val stale = ChildRestClient.instance.parsePermissionSyncResponse(
            200,
            """{"status":"stale_ignored","changed":false,"revision":9}"""
        )
        assertEquals(ChildRestClient.PermissionSyncOutcome.StaleConflict(9), stale)

        val malformed = ChildRestClient.instance.parsePermissionSyncResponse(200, "{not-json")
        assertEquals(ChildRestClient.PermissionSyncOutcome.RetryableError, malformed)

        val unexpectedStatus = ChildRestClient.instance.parsePermissionSyncResponse(
            200,
            """{"status":"weird_unknown_state"}"""
        )
        assertEquals(ChildRestClient.PermissionSyncOutcome.RetryableError, unexpectedStatus)

        val revoked = ChildRestClient.instance.parsePermissionSyncResponse(
            403,
            """{"code":"ASSOCIATION_REVOKED"}""",
            "ASSOCIATION_REVOKED"
        )
        assertEquals(ChildRestClient.PermissionSyncOutcome.TerminalAuthError, revoked)

        val tempFailure = ChildRestClient.instance.parsePermissionSyncResponse(503, """{"message":"unavailable"}""")
        assertEquals(ChildRestClient.PermissionSyncOutcome.RetryableError, tempFailure)
    }

    // --- Problem 4: OEM Auto-Start applicability & separation from system grants ---

    @Test
    fun nonAutoStartOemResolvesNotApplicableWithoutBlockingOnboarding() {
        val audit = buildPermissionAuditResult(
            sdkInt = 34,
            manufacturer = "Google",
            grantedItems = setOf(
                ChildPermissionId.ACCESSIBILITY,
                ChildPermissionId.OVERLAY,
                ChildPermissionId.CAMERA,
                ChildPermissionId.MICROPHONE,
                ChildPermissionId.NOTIFICATIONS_ACCESS,
                ChildPermissionId.LOCATION,
                ChildPermissionId.ACTIVITY_RECOGNITION,
                ChildPermissionId.BATTERY_OPTIMIZATION,
                ChildPermissionId.DEVICE_ADMIN
            ),
            hasAutoStartSetting = false,
            isAutoStartConfirmed = false
        )
        assertEquals(AutoStartStatus.NOT_APPLICABLE, audit.autoStartStatus)
        assertFalse(ChildPermissionId.AUTO_START in audit.visibleItems)
        assertTrue(audit.allRequiredHandled)
        assertEquals("All enabled", computeBasicPermissionsStatus(audit))
    }

    @Test
    fun autoStartOemWithUnresolvedSettingsActivityResolvesUnknownAndDoesNotTrapOnboarding() {
        val audit = buildPermissionAuditResult(
            sdkInt = 34,
            manufacturer = "vivo",
            grantedItems = setOf(
                ChildPermissionId.ACCESSIBILITY,
                ChildPermissionId.OVERLAY,
                ChildPermissionId.CAMERA,
                ChildPermissionId.MICROPHONE,
                ChildPermissionId.NOTIFICATIONS_ACCESS,
                ChildPermissionId.LOCATION,
                ChildPermissionId.ACTIVITY_RECOGNITION,
                ChildPermissionId.BATTERY_OPTIMIZATION,
                ChildPermissionId.DEVICE_ADMIN
            ),
            hasAutoStartSetting = false,
            isAutoStartConfirmed = false
        )
        assertEquals(AutoStartStatus.UNKNOWN, audit.autoStartStatus)
        assertFalse(ChildPermissionId.AUTO_START in audit.visibleItems)
        assertFalse(ChildPermissionId.AUTO_START in audit.grantedItems)
        assertTrue(audit.allRequiredHandled)
        assertEquals("All enabled", computeBasicPermissionsStatus(audit))
    }

    @Test
    fun manuallyConfirmedAutoStartSatisfiesOnboardingAndDashboardWithoutFakeSystemGrant() {
        val unconfirmed = buildPermissionAuditResult(
            sdkInt = 34,
            manufacturer = "vivo",
            grantedItems = setOf(ChildPermissionId.ACCESSIBILITY),
            hasAutoStartSetting = true,
            isAutoStartConfirmed = false
        )
        assertEquals(AutoStartStatus.AVAILABLE_UNVERIFIABLE, unconfirmed.autoStartStatus)
        assertTrue(ChildPermissionId.AUTO_START in unconfirmed.visibleItems)
        assertFalse(unconfirmed.isItemSatisfied(ChildPermissionId.AUTO_START))
        assertFalse(unconfirmed.allRequiredHandled)

        val confirmed = buildPermissionAuditResult(
            sdkInt = 34,
            manufacturer = "vivo",
            grantedItems = setOf(
                ChildPermissionId.ACCESSIBILITY,
                ChildPermissionId.OVERLAY,
                ChildPermissionId.CAMERA,
                ChildPermissionId.MICROPHONE,
                ChildPermissionId.NOTIFICATIONS_ACCESS,
                ChildPermissionId.LOCATION,
                ChildPermissionId.ACTIVITY_RECOGNITION,
                ChildPermissionId.BATTERY_OPTIMIZATION,
                ChildPermissionId.DEVICE_ADMIN
            ),
            hasAutoStartSetting = true,
            isAutoStartConfirmed = true
        )
        assertEquals(AutoStartStatus.MANUALLY_CONFIRMED, confirmed.autoStartStatus)
        assertFalse(ChildPermissionId.AUTO_START in confirmed.grantedItems)
        assertTrue(confirmed.isItemSatisfied(ChildPermissionId.AUTO_START))
        assertTrue(confirmed.allRequiredHandled)
        assertEquals("All enabled", computeBasicPermissionsStatus(confirmed))
    }

    @Test
    fun verifiedEnabledAndDisabledAutoStartStatesBehaveConsistently() {
        val enabled = buildPermissionAuditResult(
            sdkInt = 34,
            manufacturer = "xiaomi",
            grantedItems = emptySet(),
            autoStartStatusOverride = AutoStartStatus.VERIFIED_ENABLED
        )
        assertTrue(ChildPermissionId.AUTO_START in enabled.visibleItems)
        assertTrue(ChildPermissionId.AUTO_START in enabled.grantedItems)
        assertTrue(enabled.isItemSatisfied(ChildPermissionId.AUTO_START))

        val disabled = buildPermissionAuditResult(
            sdkInt = 34,
            manufacturer = "xiaomi",
            grantedItems = emptySet(),
            autoStartStatusOverride = AutoStartStatus.VERIFIED_DISABLED
        )
        assertTrue(ChildPermissionId.AUTO_START in disabled.visibleItems)
        assertFalse(ChildPermissionId.AUTO_START in disabled.grantedItems)
        assertFalse(disabled.isItemSatisfied(ChildPermissionId.AUTO_START))
        assertNotNull(storage.currentAssociationKey())
    }
}
