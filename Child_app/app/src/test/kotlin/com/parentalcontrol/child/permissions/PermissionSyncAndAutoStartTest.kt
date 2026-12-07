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
                ChildPermissionId.POST_NOTIFICATIONS,
                ChildPermissionId.LOCATION,
                ChildPermissionId.ACTIVITY_RECOGNITION,
                ChildPermissionId.BATTERY_OPTIMIZATION,
                ChildPermissionId.DEVICE_ADMIN,
                ChildPermissionId.USAGE_ACCESS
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
                ChildPermissionId.POST_NOTIFICATIONS,
                ChildPermissionId.LOCATION,
                ChildPermissionId.ACTIVITY_RECOGNITION,
                ChildPermissionId.BATTERY_OPTIMIZATION,
                ChildPermissionId.DEVICE_ADMIN,
                ChildPermissionId.USAGE_ACCESS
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
                ChildPermissionId.POST_NOTIFICATIONS,
                ChildPermissionId.LOCATION,
                ChildPermissionId.ACTIVITY_RECOGNITION,
                ChildPermissionId.BATTERY_OPTIMIZATION,
                ChildPermissionId.DEVICE_ADMIN,
                ChildPermissionId.USAGE_ACCESS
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

    // --- Android 8-17 (API 26-37) & Hardware Capability Compatibility ---

    @Test
    fun api26Through37MatrixAppliesVersionSpecificPermissionsAccurately() {
        for (api in 26..37) {
            val profile = DeviceCompatibilityProfile(
                sdkInt = api,
                manufacturer = "Google",
                hasAutoStartSetting = false,
                isActivityRecognitionFeatureEnabled = true
            )
            val audit = buildPermissionAuditResult(profile = profile, grantedItems = emptySet())
            assertEquals(api >= 29, ChildPermissionId.ACTIVITY_RECOGNITION in audit.visibleItems)
            assertEquals(api >= 33, ChildPermissionId.POST_NOTIFICATIONS in audit.visibleItems)
            // Default features with hardware present are included by default
            assertTrue(ChildPermissionId.CAMERA in audit.visibleItems)
            assertTrue(ChildPermissionId.MICROPHONE in audit.visibleItems)
            assertTrue(ChildPermissionId.LOCATION in audit.visibleItems)
            // Usage Access is active in Usage Limits (with PACKAGE_USAGE_STATS declared in manifest)
            assertTrue(ChildPermissionId.USAGE_ACCESS in audit.visibleItems)
            assertFalse(ChildPermissionId.AUTO_START in audit.visibleItems)

            val storagePerms = UsageSafetyPermissionId.STORAGE.runtimePermissions(api)
            when {
                api >= 34 -> assertEquals(
                    listOf("android.permission.READ_MEDIA_IMAGES", "android.permission.READ_MEDIA_VISUAL_USER_SELECTED"),
                    storagePerms.toList()
                )
                api == 33 -> assertEquals(listOf("android.permission.READ_MEDIA_IMAGES"), storagePerms.toList())
                else -> assertEquals(listOf("android.permission.READ_EXTERNAL_STORAGE"), storagePerms.toList())
            }
        }
    }

    @Test
    fun hardwareCapabilitiesFilterBasicAndUsageSafetyApplicability() {
        val wifiTablet = DeviceCompatibilityProfile(
            sdkInt = 34,
            manufacturer = "Samsung",
            hasCamera = false,
            hasMicrophone = false,
            hasLocationHardware = false,
            hasTelephony = false,
            hasVoiceCalling = false,
            hasSmsCapability = false,
            hasAutoStartSetting = false
        )
        val tabletAudit = buildPermissionAuditResult(profile = wifiTablet, grantedItems = emptySet())
        assertFalse(ChildPermissionId.CAMERA in tabletAudit.visibleItems)
        assertFalse(ChildPermissionId.MICROPHONE in tabletAudit.visibleItems)
        assertFalse(ChildPermissionId.LOCATION in tabletAudit.visibleItems)
        assertFalse(UsageSafetyPermissionId.CALL_LOGS.isApplicable(wifiTablet))
        assertFalse(UsageSafetyPermissionId.PHONE.isApplicable(wifiTablet))
        assertFalse(UsageSafetyPermissionId.SMS.isApplicable(wifiTablet))
        assertTrue(UsageSafetyPermissionId.CONTACTS.isApplicable(wifiTablet))
        assertTrue(UsageSafetyPermissionId.STORAGE.isApplicable(wifiTablet))

        val dataOnlyTablet = wifiTablet.copy(hasTelephony = true, hasVoiceCalling = false, hasSmsCapability = false)
        assertFalse(UsageSafetyPermissionId.CALL_LOGS.isApplicable(dataOnlyTablet))
        assertFalse(UsageSafetyPermissionId.PHONE.isApplicable(dataOnlyTablet))
        assertFalse(UsageSafetyPermissionId.SMS.isApplicable(dataOnlyTablet))

        val noSimPhone = wifiTablet.copy(hasCamera = true, hasTelephony = true, hasVoiceCalling = true, hasSmsCapability = true)
        assertTrue(UsageSafetyPermissionId.CALL_LOGS.isApplicable(noSimPhone))
        assertTrue(UsageSafetyPermissionId.PHONE.isApplicable(noSimPhone))
        assertTrue(UsageSafetyPermissionId.SMS.isApplicable(noSimPhone))
    }

    @Test
    fun lowRamAndroid10BoundaryAndUsageAccessAuthorizationWorkAccurately() {
        // Android 8, 8.1, 9, 10 (API 26..29) low-RAM devices restrict NotificationListenerService
        for (api in 26..29) {
            val lowRam = DeviceCompatibilityProfile(
                sdkInt = api,
                manufacturer = "Google",
                isLowRamDevice = true,
                hasAutoStartSetting = false
            )
            val audit = buildPermissionAuditResult(profile = lowRam, grantedItems = emptySet())
            assertFalse("API $api low-RAM must exclude NOTIFICATIONS_ACCESS", ChildPermissionId.NOTIFICATIONS_ACCESS in audit.visibleItems)
        }

        // API 30 low-RAM and API 29/37 normal-RAM include NOTIFICATIONS_ACCESS
        val lowRamApi30 = DeviceCompatibilityProfile(sdkInt = 30, manufacturer = "Google", isLowRamDevice = true, hasAutoStartSetting = false)
        assertTrue(ChildPermissionId.NOTIFICATIONS_ACCESS in buildPermissionAuditResult(profile = lowRamApi30, grantedItems = emptySet()).visibleItems)

        val normalApi29 = DeviceCompatibilityProfile(sdkInt = 29, manufacturer = "Google", isLowRamDevice = false, hasAutoStartSetting = false)
        assertTrue(ChildPermissionId.NOTIFICATIONS_ACCESS in buildPermissionAuditResult(profile = normalApi29, grantedItems = emptySet()).visibleItems)

        val normalApi37 = DeviceCompatibilityProfile(sdkInt = 37, manufacturer = "Google", isLowRamDevice = false, hasAutoStartSetting = false)
        assertTrue(ChildPermissionId.NOTIFICATIONS_ACCESS in buildPermissionAuditResult(profile = normalApi37, grantedItems = emptySet()).visibleItems)

        // Usage Access requires BOTH feature enabled AND explicit authorization
        val featureOnly = normalApi37.copy(isUsageAccessFeatureEnabled = true, isUsageAccessAuthorized = false)
        assertFalse(ChildPermissionId.USAGE_ACCESS in buildPermissionAuditResult(profile = featureOnly, grantedItems = emptySet()).visibleItems)

        val featureAndAuthorized = normalApi37.copy(isUsageAccessFeatureEnabled = true, isUsageAccessAuthorized = true)
        val usageDeniedAudit = buildPermissionAuditResult(profile = featureAndAuthorized, grantedItems = emptySet())
        assertTrue(ChildPermissionId.USAGE_ACCESS in usageDeniedAudit.visibleItems)
        assertFalse(usageDeniedAudit.isItemSatisfied(ChildPermissionId.USAGE_ACCESS))
        val usageLimitsGroup = PERMISSION_GROUPS.first { it.title == "Usage Limits" }
        assertTrue(ChildPermissionId.USAGE_ACCESS in filterChecklistGroupItems(usageLimitsGroup, usageDeniedAudit, isFromDashboard = false))

        val usageGrantedAudit = buildPermissionAuditResult(
            profile = featureAndAuthorized,
            grantedItems = setOf(ChildPermissionId.USAGE_ACCESS)
        )
        assertTrue(usageGrantedAudit.isItemSatisfied(ChildPermissionId.USAGE_ACCESS))
    }

    @Test
    fun ownNotificationsAndInactiveFeaturesDoNotBlockMandatoryReadiness() {
        val baseGranted = setOf(
            ChildPermissionId.ACCESSIBILITY,
            ChildPermissionId.OVERLAY,
            ChildPermissionId.CAMERA,
            ChildPermissionId.MICROPHONE,
            ChildPermissionId.NOTIFICATIONS_ACCESS,
            ChildPermissionId.LOCATION,
            ChildPermissionId.ACTIVITY_RECOGNITION,
            ChildPermissionId.BATTERY_OPTIMIZATION,
            ChildPermissionId.DEVICE_ADMIN,
            ChildPermissionId.USAGE_ACCESS
        )
        // POST_NOTIFICATIONS denied on API 35, but isOwnNotificationRequired = false ->
        // mandatory readiness complete AND onboarding checklist does not render optional POST_NOTIFICATIONS card
        val profile = DeviceCompatibilityProfile(sdkInt = 35, manufacturer = "Google", hasAutoStartSetting = false)
        val audit = buildPermissionAuditResult(profile = profile, grantedItems = baseGranted)
        assertTrue(ChildPermissionId.POST_NOTIFICATIONS in audit.visibleItems)
        assertFalse(ChildPermissionId.POST_NOTIFICATIONS in audit.requiredItems)
        assertTrue(audit.allRequiredHandled)
        assertEquals("All enabled", computeBasicPermissionsStatus(audit))
        assertFalse(ChildPermissionId.POST_NOTIFICATIONS in buildAutoPromptQueue(audit))

        val bgGroup = PERMISSION_GROUPS.first { it.title == "Keep running in the background" }
        assertFalse(ChildPermissionId.POST_NOTIFICATIONS in bgGroup.items)
        assertTrue(PERMISSION_GROUPS.none { ChildPermissionId.POST_NOTIFICATIONS in it.items })
        assertTrue(filterChecklistGroupItems(bgGroup, audit, isFromDashboard = false).isEmpty())
        assertTrue(filterChecklistGroupItems(bgGroup, audit, isFromDashboard = true).isEmpty())

        // Explicitly disabled features stay excluded even when hardware exists
        val inactiveProfile = profile.copy(
            isCameraFeatureEnabled = false,
            isMicrophoneFeatureEnabled = false,
            isLocationFeatureEnabled = false,
            isActivityRecognitionFeatureEnabled = false
        )
        val inactiveAudit = buildPermissionAuditResult(profile = inactiveProfile, grantedItems = emptySet())
        assertFalse(ChildPermissionId.CAMERA in inactiveAudit.visibleItems)
        assertFalse(ChildPermissionId.MICROPHONE in inactiveAudit.visibleItems)
        assertFalse(ChildPermissionId.LOCATION in inactiveAudit.visibleItems)
        assertFalse(ChildPermissionId.ACTIVITY_RECOGNITION in inactiveAudit.visibleItems)
    }

    @Test
    fun notificationCapabilitiesRemainIndependentAcrossApi32AndApi33() {
        val bgGroup = PERMISSION_GROUPS.first { it.title == "Keep running in the background" }
        val syncNotificationsGroup = PERMISSION_GROUPS.first { it.title == "Sync Notifications" }
        assertEquals(listOf(ChildPermissionId.NOTIFICATIONS_ACCESS), syncNotificationsGroup.items)
        assertTrue(PERMISSION_GROUPS.none { ChildPermissionId.POST_NOTIFICATIONS in it.items })
        val otherRequired = setOf(
            ChildPermissionId.ACCESSIBILITY,
            ChildPermissionId.OVERLAY,
            ChildPermissionId.CAMERA,
            ChildPermissionId.MICROPHONE,
            ChildPermissionId.LOCATION,
            ChildPermissionId.ACTIVITY_RECOGNITION,
            ChildPermissionId.BATTERY_OPTIMIZATION,
            ChildPermissionId.DEVICE_ADMIN,
            ChildPermissionId.USAGE_ACCESS
        )

        // API 32: POST_NOTIFICATIONS not applicable; NOTIFICATIONS_ACCESS remains required
        val api32Profile = DeviceCompatibilityProfile(sdkInt = 32, manufacturer = "Google", hasAutoStartSetting = false)
        val api32Audit = buildPermissionAuditResult(profile = api32Profile, grantedItems = otherRequired)
        assertFalse(ChildPermissionId.POST_NOTIFICATIONS in api32Audit.visibleItems)
        assertTrue(ChildPermissionId.NOTIFICATIONS_ACCESS in api32Audit.requiredItems)
        assertEquals("Partially enabled", computeBasicPermissionsStatus(api32Audit))

        // API 33: POST_NOTIFICATIONS granted alone does not satisfy NOTIFICATIONS_ACCESS
        val api33Profile = DeviceCompatibilityProfile(sdkInt = 33, manufacturer = "Google", hasAutoStartSetting = false)
        val postOnlyAudit = buildPermissionAuditResult(
            profile = api33Profile,
            grantedItems = otherRequired + ChildPermissionId.POST_NOTIFICATIONS
        )
        assertFalse(ChildPermissionId.NOTIFICATIONS_ACCESS in postOnlyAudit.grantedItems)
        assertTrue(ChildPermissionId.POST_NOTIFICATIONS in postOnlyAudit.grantedItems)
        assertEquals("Partially enabled", computeBasicPermissionsStatus(postOnlyAudit))
        assertEquals(listOf(ChildPermissionId.NOTIFICATIONS_ACCESS), filterChecklistGroupItems(syncNotificationsGroup, postOnlyAudit, isFromDashboard = true))

        // API 33: NOTIFICATIONS_ACCESS granted while POST_NOTIFICATIONS denied -> mandatory readiness complete
        val listenerOnlyAudit = buildPermissionAuditResult(
            profile = api33Profile,
            grantedItems = otherRequired + ChildPermissionId.NOTIFICATIONS_ACCESS
        )
        assertEquals("All enabled", computeBasicPermissionsStatus(listenerOnlyAudit))
        assertTrue(ChildPermissionId.POST_NOTIFICATIONS in listenerOnlyAudit.visibleItems)
        assertFalse(ChildPermissionId.POST_NOTIFICATIONS in listenerOnlyAudit.grantedItems)
        assertTrue(filterChecklistGroupItems(bgGroup, listenerOnlyAudit, isFromDashboard = true).isEmpty())
    }

    @Test
    fun oemAutoStartStatesCoverUnknownNonApplicableAndManualConfirmationWithoutDeadlock() {
        // Non-OEM -> NOT_APPLICABLE
        val pixelProfile = DeviceCompatibilityProfile(sdkInt = 35, manufacturer = "Google", hasAutoStartSetting = false)
        val pixelAudit = buildPermissionAuditResult(profile = pixelProfile, grantedItems = emptySet())
        assertEquals(AutoStartStatus.NOT_APPLICABLE, pixelAudit.autoStartStatus)
        assertFalse(ChildPermissionId.AUTO_START in pixelAudit.visibleItems)

        // Unknown OEM applicability does not block onboarding readiness
        val unknownAudit = buildPermissionAuditResult(
            profile = DeviceCompatibilityProfile(sdkInt = 35, manufacturer = "Xiaomi", hasAutoStartSetting = false),
            grantedItems = setOf(
                ChildPermissionId.ACCESSIBILITY,
                ChildPermissionId.OVERLAY,
                ChildPermissionId.CAMERA,
                ChildPermissionId.MICROPHONE,
                ChildPermissionId.NOTIFICATIONS_ACCESS,
                ChildPermissionId.LOCATION,
                ChildPermissionId.ACTIVITY_RECOGNITION,
                ChildPermissionId.BATTERY_OPTIMIZATION,
                ChildPermissionId.DEVICE_ADMIN,
                ChildPermissionId.USAGE_ACCESS
            ),
            autoStartStatusOverride = AutoStartStatus.UNKNOWN
        )
        assertEquals(AutoStartStatus.UNKNOWN, unknownAudit.autoStartStatus)
        assertTrue(unknownAudit.allRequiredHandled)

        // Documented Vivo setting without manual confirmation -> AVAILABLE_UNVERIFIABLE, not granted
        val vivoProfile = DeviceCompatibilityProfile(sdkInt = 37, manufacturer = "vivo", hasAutoStartSetting = true)
        val unconfirmedVivo = buildPermissionAuditResult(profile = vivoProfile, grantedItems = emptySet(), isAutoStartConfirmed = false)
        assertEquals(AutoStartStatus.AVAILABLE_UNVERIFIABLE, unconfirmedVivo.autoStartStatus)
        assertFalse(ChildPermissionId.AUTO_START in unconfirmedVivo.grantedItems)
        assertFalse(unconfirmedVivo.isItemSatisfied(ChildPermissionId.AUTO_START))

        // Explicit manual confirmation satisfies checklist without fabricating system-verified grant
        val confirmedVivo = buildPermissionAuditResult(profile = vivoProfile, grantedItems = emptySet(), isAutoStartConfirmed = true)
        assertEquals(AutoStartStatus.MANUALLY_CONFIRMED, confirmedVivo.autoStartStatus)
        assertFalse(ChildPermissionId.AUTO_START in confirmedVivo.grantedItems)
        assertTrue(confirmedVivo.isItemSatisfied(ChildPermissionId.AUTO_START))
    }

    @Test
    fun usageAccessBelongsToUsageLimitsGroupAndRemainsNonApplicableWhileFeatureInactive() {
        val usageLimits = PERMISSION_GROUPS.first { it.title == "Usage Limits" }
        assertEquals(
            listOf(
                ChildPermissionId.ACCESSIBILITY,
                ChildPermissionId.OVERLAY,
                ChildPermissionId.USAGE_ACCESS
            ),
            usageLimits.items
        )
        assertEquals(1, PERMISSION_GROUPS.count { ChildPermissionId.USAGE_ACCESS in it.items })

        val activeProfile = DeviceCompatibilityProfile(sdkInt = 35, manufacturer = "Google", hasAutoStartSetting = false)
        assertTrue(activeProfile.isUsageAccessFeatureEnabled)
        assertTrue(activeProfile.isUsageAccessAuthorized)
        val activeDeniedAudit = buildPermissionAuditResult(profile = activeProfile, grantedItems = emptySet())
        assertTrue(ChildPermissionId.USAGE_ACCESS in activeDeniedAudit.visibleItems)
        assertTrue(ChildPermissionId.USAGE_ACCESS in activeDeniedAudit.requiredItems)
        assertFalse(ChildPermissionId.USAGE_ACCESS in activeDeniedAudit.grantedItems)
        assertTrue(ChildPermissionId.USAGE_ACCESS in filterChecklistGroupItems(usageLimits, activeDeniedAudit, isFromDashboard = false))
        assertTrue(ChildPermissionId.USAGE_ACCESS in filterChecklistGroupItems(usageLimits, activeDeniedAudit, isFromDashboard = true))

        // Inactive feature remains excluded from applicability, readiness, onboarding, and grantedItems
        val inactiveProfile = activeProfile.copy(isUsageAccessFeatureEnabled = false, isUsageAccessAuthorized = false)
        val inactiveAudit = buildPermissionAuditResult(
            profile = inactiveProfile,
            grantedItems = setOf(ChildPermissionId.USAGE_ACCESS)
        )
        assertFalse(ChildPermissionId.USAGE_ACCESS in inactiveAudit.visibleItems)
        assertFalse(ChildPermissionId.USAGE_ACCESS in inactiveAudit.requiredItems)
        assertFalse(ChildPermissionId.USAGE_ACCESS in inactiveAudit.grantedItems)
        assertTrue(ChildPermissionId.USAGE_ACCESS in inactiveAudit.dashboardPresentableItems)
        assertFalse(ChildPermissionId.USAGE_ACCESS in filterChecklistGroupItems(usageLimits, inactiveAudit, isFromDashboard = false))
        assertTrue(ChildPermissionId.USAGE_ACCESS in filterChecklistGroupItems(usageLimits, inactiveAudit, isFromDashboard = true))
    }

    @Test
    fun unknownManufacturersAndStaleConfirmationsResolveHonestlyWithoutBlockingOnboarding() {
        // Only Google Pixel stock AOSP is confirmed NOT_APPLICABLE without OEM auto-start intent
        assertEquals(
            AutoStartStatus.NOT_APPLICABLE,
            resolveAutoStartStatus(manufacturer = "Google", hasAutoStartSetting = false, isAutoStartConfirmed = false)
        )

        // Samsung, Motorola, Nothing, UnknownBrand, Tecno, Infinix, and Vivo without resolved setting -> UNKNOWN
        for (oem in listOf("Samsung", "Motorola", "Nothing", "UnknownBrand", "Tecno", "Infinix", "vivo")) {
            val status = resolveAutoStartStatus(manufacturer = oem, hasAutoStartSetting = false, isAutoStartConfirmed = true)
            assertEquals("$oem without resolved setting must be UNKNOWN even with stale flag", AutoStartStatus.UNKNOWN, status)
        }

        // Unknown manufacturer is presented in Dashboard Keep Running for guidance, but does not trap onboarding
        val unknownMfgAudit = buildPermissionAuditResult(
            profile = DeviceCompatibilityProfile(sdkInt = 35, manufacturer = "UnknownBrand", hasAutoStartSetting = false),
            grantedItems = setOf(
                ChildPermissionId.ACCESSIBILITY,
                ChildPermissionId.OVERLAY,
                ChildPermissionId.CAMERA,
                ChildPermissionId.MICROPHONE,
                ChildPermissionId.NOTIFICATIONS_ACCESS,
                ChildPermissionId.LOCATION,
                ChildPermissionId.ACTIVITY_RECOGNITION,
                ChildPermissionId.BATTERY_OPTIMIZATION,
                ChildPermissionId.DEVICE_ADMIN,
                ChildPermissionId.USAGE_ACCESS
            )
        )
        assertEquals(AutoStartStatus.UNKNOWN, unknownMfgAudit.autoStartStatus)
        assertTrue(unknownMfgAudit.allRequiredHandled)
        assertFalse(ChildPermissionId.AUTO_START in unknownMfgAudit.requiredItems)
        assertTrue(ChildPermissionId.AUTO_START in unknownMfgAudit.dashboardPresentableItems)
        val bgGroup = PERMISSION_GROUPS.first { it.title == "Keep running in the background" }
        assertTrue(filterChecklistGroupItems(bgGroup, unknownMfgAudit, isFromDashboard = false).isEmpty())
        assertEquals(listOf(ChildPermissionId.AUTO_START), filterChecklistGroupItems(bgGroup, unknownMfgAudit, isFromDashboard = true))
    }
}
