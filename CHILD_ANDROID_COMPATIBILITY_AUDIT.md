# Child App — Complete Android Version, Device Compatibility & Permission Architecture Audit

**Audit Date:** 2026-12-06  
**Repository:** `kumar774/Parental_Control`  
**Branch:** `feat/child-onboarding-permissions-dashboard`  
**Pull Request:** https://github.com/kumar774/Parental_Control/pull/12  
**Audited Commit:** `45f08d5e4c37260f8d0690e408a603809467357d`  
- **Audit Mode:** Strictly read-only inspection & architectural report at `45f08d5`, subsequently implemented in `b3bb69666`, `5f11fe39d`, `3730f7d22`, `37d0acef7`, `31a75481a`, `069810be7`, and finalized with `POST_NOTIFICATIONS` separated from Basic Permissions `PERMISSION_GROUPS`, `USAGE_ACCESS` preserved in `"Usage Limits"` (`isUsageAccessFeatureEnabled = false`, association-scoped `isUsageAccessAuthorized`, separate screen-time dashboard UI/stats collection removed as deferred), and `0`-error / `104`-warning `:app:lintDebug` (`80/80` unit tests).

---

## Section 1 — Executive Summary

- **Current Repository Status:** Clean working tree on `feat/child-onboarding-permissions-dashboard` at commit `45f08d5e4c37260f8d0690e408a603809467357d` (PR #12 open, unmerged). Local verification on `45f08d5e4` passed (`backend` `tsc --noEmit`, `tsc`, `198/198` unit/`pg-mem` + `22/22` DB safety tests; `Child_app` `:app:testDebugUnitTest :app:assembleDebug`; `Parent_app` `:app:testDebugUnitTest :app:assembleDebug`; `Admin_panel` `npm run build`). GitHub Actions `CI #418` (`pull_request`) and `CI #417` (`push`) completed `Frontend CI` and `Android CI` successfully while `Backend CI` (`test:real-pg`) was still running at last check.
- **Current SDK Configuration (`Child_app/app/build.gradle.kts`):** `compileSdk = 36`, `minSdk = 26` (Android 8.0), `targetSdk = 35` (Android 15), Java/Kotlin JVM toolchain 21, AGP `9.0.1`, Kotlin `2.3.20`, Gradle `9.1.0`.
- **Actual Compatibility Assessment:** The core permission onboarding flow, server-side setup completion, revision-ordered permission snapshot synchronization, skip-history reconciliation, and OEM auto-start applicability model are architecturally sound. However, several verified OS-version, hardware-capability, foreground-service, and Play-policy compatibility gaps exist across Android 8–17:
  1. **Android 15+ (`targetSdk = 35`) `dataSync` 6-hour FGS timeout:** `ChildMonitoringService` declares `foregroundServiceType="dataSync"`, does not implement `Service.onTimeout(startId, fgsType)`, and never calls `stopSelf()` after `performInitialSync()` succeeds or hits a transient error.
  2. **Android 14+ (API 34+) Partial Media Access:** `UsageSafetyPermissionId.STORAGE` checks only `READ_MEDIA_IMAGES` (API 33+), ignoring `READ_MEDIA_VISUAL_USER_SELECTED`, which causes limited/selected photo grants to report as `DENIED`.
  3. **Android 13+ (API 33+) `POST_NOTIFICATIONS`:** Declared in `AndroidManifest.xml` but never audited or requested in `PermissionManager.kt` / `PermissionChecklistScreen.kt`.
  4. **Hardware Applicability Blind Spots:** `PermissionManager.kt` treats `CAMERA`, `MICROPHONE`, `LOCATION`, `CALL_LOGS`, `PHONE`, and `SMS` as unconditionally `APPLICABLE` without checking `PackageManager` hardware features (e.g., Wi-Fi-only tablets or devices without camera/mic).
  5. **Deprecated Device Admin Policy (`device_admin.xml`):** Declares `<disable-keyguard-features />` (deprecated in API 28, throws `SecurityException` for non-Device-Owner on API 29+).
  6. **Unchecked `settingsLauncher.launch()` Calls:** Special-access and Battery Optimization intent launches in `PermissionChecklistScreen.kt` lack `runCatching` / `resolveActivity` guards against `ActivityNotFoundException`.
  7. **Feature-Pending Sensitive Declarations:** Several sensitive permissions (`RECORD_AUDIO`, `ACCESS_BACKGROUND_LOCATION`, `READ_CALL_LOG`, `READ_SMS`, `ChildAccessibilityService`, `ChildNotificationListenerService`) are declared/requested before their monitoring features are implemented, which poses Google Play review risks.
- **Recommended Minimum Android SDK:** **Retain `minSdk = 26` (Android 8.0) for the current milestone** (zero dependency conflicts; existing API guards cover API 26/27), **or raise to `minSdk = 28` (Android 9.0)** if Android 8 user share is negligible and you want to align with modern AndroidX/Play security baselines (and plan replacing deprecated `androidx.security:security-crypto`).
- **Confirmed Issues vs. Unverified Concerns:** Confirmed issues are backed by inspected source lines and official Android documentation (Section 16). OEM firmware behavior on untested manufacturers/OS versions (e.g., HyperOS, ColorOS, Android 16/17 devices beyond Vivo/iQOO) is classified as platform limitations or testing gaps (Section 17).
- **Scope of Completed Audit:** Inspected all `Child_app` Gradle/TOML/manifest/XML/Kotlin/test files, merged manifest, resolved Gradle dependency tree, backend child/parent permission contracts, official Android developer docs (API 26–37), and non-destructive physical-device state where available.

---

## Section 2 — Skills and Tools Used

| Skill / Tool | Available | Used | Purpose |
|---|---|---|---|
| `gravitas` | Yes | Yes | Enforced read-before-write, evidence-backed classification, and strict non-mutation audit boundaries. |
| `ponytail` | Yes | Yes | Guided minimal, non-over-engineered compatibility architecture recommendations reusing existing `PermissionManager` / `InitialSetupScreen`. |
| `android-cli` | Yes | Partial (docs/reference) | Inspected Android CLI capabilities (`android` CLI guidelines). |
| `backend-security-coder` | Yes | No | Backend code was not modified; backend contract inspection used direct file reads. |
| Native Kotlin/Compose Review Skill | No | N/A | Not installed (only `flutter_*` / `dart-*` skills exist); replaced with direct Kotlin/Compose inspection and official AndroidX docs. |
| Gradle (`:app:dependencies`) | Yes | Yes | Extracted exact resolved runtime dependency versions. |
| `search_web` (`developer.android.com`) | Yes | Yes | Verified API 26–37 behavior changes, Play `targetSdk` deadlines, `security-crypto` deprecation, FGS timeouts, and `UsageStatsManager`. |
| `adb` (Tailscale wireless) | Partial | Partial | Device was asleep/locked during prior session and offline (`adb devices` empty) during final read-only property check. |

---

## Section 3 — Existing Architecture Inventory

### 3.1 Child App Source & Configuration Files
- **Build & Tooling:** `Child_app/app/build.gradle.kts`, `Child_app/build.gradle.kts`, `Child_app/settings.gradle.kts`, `Child_app/gradle/libs.versions.toml`, `Child_app/gradle/wrapper/gradle-wrapper.properties`, `Child_app/gradle.properties`.
- **Manifest & XML:** `Child_app/app/src/main/AndroidManifest.xml`, `Child_app/app/src/main/res/xml/accessibility_service_config.xml`, `Child_app/app/src/main/res/xml/device_admin.xml`, `Child_app/app/src/main/res/values/strings.xml`, plus merged debug manifest at `Child_app/app/build/intermediates/merged_manifests/debug/processDebugManifest/AndroidManifest.xml`.
- **Permission Core:**
  - `Child_app/app/src/main/kotlin/com/parentalcontrol/child/permissions/PermissionModels.kt`: `ChildPermissionId` (10 basic items), `UsageSafetyPermissionId` (5 optional items), `PERMISSION_GROUPS`, `PermissionAuditResult` (`isAutoStartHandled`, `isItemSatisfied()`, `allRequiredHandled`), `AutoStartStatus` (`NOT_APPLICABLE`, `UNKNOWN`, `AVAILABLE_UNVERIFIABLE`, `MANUALLY_CONFIRMED`, `VERIFIED_ENABLED`, `VERIFIED_DISABLED`), `PermissionApplicability`, `PermissionGrantStatus`, `PermissionVerificationType`, `PermissionReportEntry`, `computeBasicPermissionsStatus()`, `computeUsageSafetyStatus()`.
  - `Child_app/app/src/main/kotlin/com/parentalcontrol/child/permissions/PermissionManager.kt`: `AUTO_START_OEMS`, `OEM_AUTO_START_CANDIDATES`, `findOemAutoStartIntent()`, `hasOemAutoStartSetting()`, `openOemAutoStartSettings()`, `resolveAutoStartStatus()`, `buildPermissionAuditResult()`, `auditChildPermissions()`, `buildAutoPromptQueue()`, `usageSafetyGrantedCount()`, `hasAnyUsageSafetyPermissionGranted()`, `setAppIconHidden()`, `buildPermissionReportEntries()`, `computePermissionSnapshotHash()`, `syncPermissionsWithBackend()` (protected by `permissionSyncMutex`).
- **Setup & Dashboard UI:** `InitialSetupScreen.kt` (Permission Checking Screen), `PermissionChecklistScreen.kt` (Basic Permissions onboarding & dashboard management), `UsageSafetyScreen.kt` (Call/SMS/Albums optional safety permissions), `BasicSettingCompleteScreen.kt`, `ChildPairingSuccessScreen.kt` (plus `HideIconScreen` inside it), `ChildHomeScreen.kt`, `MainActivity.kt`, `CameraQrScanner.kt`.
- **Storage, Network & Background Execution:** `DeviceStorage.kt` (`EncryptedSharedPreferences`), `ChildRestClient.kt` (`verifyAssociation()`, `completeBasicSetup()`, `submitPermissionSnapshot()`, `syncPermissionSnapshot()`), `ChildMonitoringService.kt` (also hosts passive `ChildAccessibilityService` and `ChildNotificationListenerService`), `HeartbeatWorker.kt`, `BootCompletedReceiver.kt`, `ChildDeviceAdminReceiver.kt`, `ChildApplication.kt`.

### 3.2 Backend Compatibility Contracts
- `backend/src/db/schema/parental-control.ts` & `backend/drizzle/0029_child_setup_and_permissions.sql`: 5 columns on `child_devices` (`basic_setup_completed`, `basic_setup_completed_at`, `permission_skip_history`, `permission_status_snapshot`, `permission_reported_at`).
- `backend/src/routes/child/child.routes.ts`:
  - `GET /api/v1/child/setup`: returns `basicSetupCompleted`, `basicSetupCompletedAt`, `skippedPermissions`, `permissionSnapshotRevision`, `permissionReportedAt`, `parentEmail`.
  - `POST /api/v1/child/setup/complete`: idempotent completion, does not overwrite `permissionSkipHistory`.
  - `POST /api/v1/child/permissions`: allowlists 15 permissions (`10` basic + `5` usage safety), uses `expectedRevision` vs `permission_status_snapshot.revision` under `FOR UPDATE` row lock, detects `ENABLED`/`DISABLED` transitions on `APPLICABLE` items.
- `backend/src/routes/parent/device.routes.ts`: exposes `basicSetupCompleted` and `permissionStatusSnapshot` / `permissionReportedAt` to Parent App.

### 3.3 Documentation Accuracy Check
`PROJECT_CONTEXT.md`, `CURRENT_STATUS.md`, `PENDING_ISSUES.md`, and `DEVELOPMENT_HISTORY.md` accurately reflect commit `45f08d5e4c37260f8d0690e408a603809467357d` as of 2026-12-05.

---

## Section 4 — Dependency Compatibility Matrix

Resolved from `.\gradlew.bat :app:dependencies --configuration debugRuntimeClasspath`:

| Dependency | Resolved Version | Minimum API | Android 8 (API 26) Compatible | Android 9 (API 28) Compatible | Evidence |
|---|---|---|---|---|---|
| `androidx.core:core-ktx` | `1.18.0` | API 21 | Yes | Yes | Jetpack release notes (`core:1.18.0` supports API 21+). |
| `androidx.activity:activity-compose` | `1.13.0` | API 23 | Yes | Yes | Jetpack `activity:1.13.0` raised `minSdk` from 21 to 23 (`26 >= 23`). |
| `androidx.lifecycle:lifecycle-runtime-ktx` | `2.10.0` | API 21/23 | Yes | Yes | Builds cleanly with `minSdk = 26` in merged manifest. |
| `androidx.compose:compose-bom` | `2026.03.01` | API 21/23 | Yes | Yes | Resolves `ui:1.10.6`, `material3:1.4.0`, `material-icons-extended:1.7.8`. |
| `androidx.camera:camera-*` (`core`, `camera2`, `lifecycle`, `view`) | `1.4.1` | API 21 | Yes | Yes | CameraX 1.4.x supports API 21+ (Camera2 hardware level checks handled internally). |
| `com.google.mlkit:barcode-scanning` | `17.3.0` | API 21 | Yes | Yes | ML Kit unbundled/bundled barcode scanning supports API 21+. |
| `com.google.guava:guava` | `33.3.1-android` | API 21 | Yes | Yes | `-android` artifact avoids Java 8+ server-only APIs; no desugaring error. |
| `com.google.zxing:core` | `3.5.3` | Pure Java | Yes | Yes | Pure Java QR matrix encoder. |
| `androidx.security:security-crypto` | `1.1.0-alpha06` | API 21/23 | Yes | Yes | Supports API 21+ (`MasterKey` uses AndroidKeyStore); **deprecated in `1.1.0-alpha07`/`1.1.0` (Apr 2025)**. |
| `androidx.work:work-runtime-ktx` | `2.10.0` | API 21 | Yes | Yes | WorkManager 2.10.0 supports API 21+ (`2.11.0` raised to API 23). |
| `org.jetbrains.kotlinx:kotlinx-serialization-json` | `1.7.3` | Pure Kotlin | Yes | Yes | Multiplatform/JVM compatible. |
| `org.jetbrains.kotlinx:kotlinx-coroutines-android` | `1.10.2` | API 21+ | Yes | Yes | Compatible with `minSdk = 26`. |
| AGP / Kotlin / JDK / Desugaring | AGP `9.0.1`, Kotlin `2.3.20`, JDK `21`, no core library desugaring | N/A | Yes | Yes | `java.time.Instant` (used in `DeviceStorage.kt:107,114`) is natively available in Android API 26+; `MediaDrm.close()` (API 28) is guarded by `Build.VERSION.SDK_INT >= Build.VERSION_CODES.P` in `DeviceStorage.kt:94`. |

**Merged Manifest `uses-sdk`:** `android:minSdkVersion="26"`, `android:targetSdkVersion="35"` — zero manifest-merger `minSdk` conflicts.

---

## Section 5 — Android 8 vs. Android 9 Decision

- **Current Configuration:** `minSdk = 26` (Android 8.0), `targetSdk = 35` (Android 15), `compileSdk = 36` (Android 16).
- **Technical Comparison:**
  - **Option A (`minSdk = 26`, Android 8.0+):** All current resolved dependencies support API 26 (`androidx.activity:1.13.0` requires API 23; `java.time.Instant` is native in API 26; `DeviceStorage.getWidevineDeviceId()` guards `MediaDrm.close()` at API 28; `ChildMonitoringService` guards `startForeground(..., FGS_TYPE)` at API 29 and `NotificationChannel` at API 26). No dependency or manifest conflict exists today.
  - **Option B (`minSdk = 28`, Android 9.0+):** Android 8.0/8.1 (2017) has been EOL since 2021, lacks `FOREGROUND_SERVICE` install-time permission enforcement (introduced API 28), lacks `MediaDrm.close()` (`AutoCloseable`), and has older Keystore/TLS behavior. Modern Jetpack libraries are steadily moving `minSdk` floors toward API 23–26.
- **Recommendation:** **Retain `minSdk = 26` (Option A) for PR #12** because zero dependency or code blockers exist today and raising `minSdk` mid-PR is unnecessary. **Plan a future raise to `minSdk = 28` (Option B)** in a separate release only if analytics/owner requirements confirm Android 8 devices are out of scope, alongside migrating off deprecated `androidx.security:security-crypto:1.1.0-alpha06`.
- *Note:* `minSdk` was **not** modified during this audit.

---

## Section 6 — Android Version Compatibility Matrix (Android 8.0 – Android 17)

| Android Version | API | Applicable Existing Permissions | Runtime & Special-Access Behavior | Platform Security / Execution Restrictions | Existing Code Compatibility & Gaps | Required Tests | Basis |
|---|---|---|---|---|---|---|---|
| **Android 8.0 / 8.1** | 26–27 | Basic (9 items; no `ACTIVITY_RECOGNITION`), Usage Safety (5 items; `READ_EXTERNAL_STORAGE`), `POST_NOTIFICATIONS` N/A | Standard runtime dialogs; `SYSTEM_ALERT_WINDOW` via Settings; `NotificationChannel` required for FGS notification | Background service start limits (`startForegroundService()` required within 5s); `MediaDrm.close()` absent (uses `release()`) | Compatible (`ChildMonitoringService` guards `NotificationChannel` at API 26 and `FGS_TYPE` at API 29; `DeviceStorage` guards `MediaDrm.close()` at API 28). | Unit + API 26/27 device if supported | Docs + Code |
| **Android 9** | 28 | Same as API 26–27; `FOREGROUND_SERVICE` normal permission enforced | Same runtime/special access; `DeviceAdminReceiver` policies (`disable-keyguard-features`, etc.) deprecated | Background apps restricted from mic/camera sensors; `FOREGROUND_SERVICE` required | `device_admin.xml` declares `<disable-keyguard-features />` (deprecated in API 28). | Unit + API 28 check | Docs + Code |
| **Android 10** | 29 | Adds `ACTIVITY_RECOGNITION`, `ACCESS_BACKGROUND_LOCATION`; `FOREGROUND_SERVICE_TYPE_DATA_SYNC` | Background location has 3-way prompt ("Allow all the time"); Scoped Storage legacy opt-out | Legacy `DeviceAdminReceiver` policies (`disable-keyguard-features`) throw `SecurityException` for non-DO/PO; background Activity start restrictions | `PermissionManager` adds `ACTIVITY_RECOGNITION` & checks `ACCESS_BACKGROUND_LOCATION` at API 29; `device_admin.xml` still declares `<disable-keyguard-features />`. | Unit + API 29 | Docs + Code |
| **Android 11** | 30 | Same permissions; `<queries>` package visibility enforced | **One-time permissions** (Camera, Mic, Location); **auto-reset** unused permissions; `ACCESS_BACKGROUND_LOCATION` requires incremental Settings redirect; `ACTION_MANAGE_OVERLAY_PERMISSION` opens app list | Package visibility hides OEM auto-start packages unless in `<queries>` | `<queries>` already added for 6 OEM packages; `PermissionChecklistScreen` handles two-step Fine -> Background location; `ACTION_MANAGE_OVERLAY_PERMISSION` may land on app list. | Unit + API 30 | Docs + Code |
| **Android 12 / 12L** | 31–32 | Same permissions (grouped here; 12L adds large-screen/tablet ergonomics) | Approximate vs. Precise location choice; Camera/Mic privacy indicators & quick-setting toggles | **Foreground service launch from background restricted** (`ForegroundServiceStartNotAllowedException`); exact alarm restrictions | `BootCompletedReceiver` does not start `ChildMonitoringService` on boot (compliant); `ChildMonitoringService` starts only from foreground `MainActivity`. | Unit + API 31/32 | Docs + Code |
| **Android 13** | 33 | `READ_MEDIA_IMAGES` replaces `READ_EXTERNAL_STORAGE`; **`POST_NOTIFICATIONS`** introduced | Runtime notification prompt; **Restricted Settings** blocks Accessibility & Notification Listener for sideloaded APKs | Sideloaded APKs require App Info -> 3-dot -> *Allow restricted settings* | `PermissionChecklistScreen` shows `restrictedSettingPerm` guide on API 33+; **`POST_NOTIFICATIONS` is never audited or requested**. | Unit + API 33 | Docs + Code |
| **Android 14** | 34 | Adds `FOREGROUND_SERVICE_DATA_SYNC` enforcement; **`READ_MEDIA_VISUAL_USER_SELECTED`** introduced | Users can grant **Selected Photos Access** (partial media access) instead of full `READ_MEDIA_IMAGES` | `FOREGROUND_SERVICE_TYPE_DATA_SYNC` must match manifest & `startForeground()` | `UsageSafetyPermissionId.STORAGE` ignores `READ_MEDIA_VISUAL_USER_SELECTED` -> partial grant reported as `DENIED`. | Unit + API 34 | Docs + Code |
| **Android 15** | 35 *(current `targetSdk`)* | Same permissions; `dataSync` FGS 6h/24h budget & `BOOT_COMPLETED` FGS ban | `Service.onTimeout(startId, fgsType)` required for `dataSync` FGS when targeting API 35+ | `BOOT_COMPLETED` cannot launch `dataSync` FGS; `dataSync` FGS exceeding 6h without `stopSelf()` crashes with `RemoteServiceException` | `ChildMonitoringService` **lacks `onTimeout()`** and **never calls `stopSelf()`** after `performInitialSync()` completes. | Unit + API 35 (Vivo I2220 physical) | Docs + Code |
| **Android 16** | 36 *(current `compileSdk`)* | Play Store requires `targetSdk >= 36` by Aug 31, 2026 for updates | Health/fitness permission split (`READ_HEART_RATE`), `MediaStore.getVersion()` app-unique | Large-screen orientation/resizability opt-out introduced (deprecated in 17); `MainActivity` sets `screenOrientation="portrait"` | Under `targetSdk = 35`, existing permissions behave as API 35; when raising `targetSdk` to 36, `screenOrientation="portrait"` on large screens will be ignored/restricted. | API 36 physical | Docs |
| **Android 17** *(stable release June 16, 2026)* | 37 | Same Child App permission set; new `android.hardware.npu` only for NPU apps | Removes large-screen orientation/resizability opt-outs (targeting API 37+) | Stricter RAM-dependent app memory limits (`REASON_MEMORY_LIMITER`) across all apps; `RemoteViews` bitmap cap (targeting 37+) | No NPU/widget usage; `MainActivity` `screenOrientation="portrait"` affected on >=600dp screens when targeting API 37+. | API 37 physical | Docs |

---

## Section 7 — Complete Permission Inventory (Merged Debug Manifest)

| Permission / Service | Declaration Source | Current Feature | Maturity | Category | Intro API | Applicable Range | Hardware Req | Current Audit / Request / UI | Backend ID | Confirmed Issue / Action |
|---|---|---|---|---|---|---|---|---|---|---|
| `INTERNET` | Main manifest | All REST calls | Implemented | Normal | 1 | All (26+) | None | `InitialSetupScreen` checks grant | N/A | Keep |
| `ACCESS_NETWORK_STATE` | Main manifest | Connectivity checks | Implemented | Normal | 1 | All (26+) | None | Not separately UI-audited | N/A | Keep |
| `WAKE_LOCK` | Merged (WorkManager) | `HeartbeatWorker` | Implemented | Normal | 1 | All (26+) | None | Automatic | N/A | Keep |
| `DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION` | Merged (AndroidX Core) | Internal broadcast security | Implemented | Signature | 33 | 33+ | None | Automatic | N/A | Keep |
| `FOREGROUND_SERVICE` | Main manifest | `ChildMonitoringService` | Implemented | Normal | 28 | 28+ | None | Install-time | N/A | Keep |
| `FOREGROUND_SERVICE_DATA_SYNC` | Main manifest | `ChildMonitoringService` | Implemented | Normal | 34 | 34+ | None | Install-time | N/A | Keep (add `onTimeout()` + `stopSelf()`) |
| `RECEIVE_BOOT_COMPLETED` | Main manifest | `BootCompletedReceiver` | Implemented | Normal | 1 | All (26+) | None | Install-time | N/A | Keep |
| `POST_NOTIFICATIONS` | Main manifest | `ChildMonitoringService` foreground notif | Implemented | Runtime | 33 | 33+ | None | **Missing from audit & request** | Not in backend | **Gap:** Add audit/request on API 33+ |
| `CAMERA` | Main manifest | `CameraQrScanner` (QR pairing) | Implemented | Runtime | 23 | All (26+) | `camera` (`required=false`) | `auditChildPermissions` / Basic | `CAMERA` | **Gap:** Gate applicability by `FEATURE_CAMERA_ANY` |
| `RECORD_AUDIO` | Main manifest | None (future audio safety) | Placeholder | Runtime | 23 | All (26+) | `microphone` | `auditChildPermissions` / Basic | `MICROPHONE` | **Privacy/Gap:** Defer or gate by `FEATURE_MICROPHONE` |
| `SYSTEM_ALERT_WINDOW` | Main manifest | `AccessibilityGuideActivity` overlay | Implemented | Special Access | 23 | All (26+) | None | `Settings.canDrawOverlays` / Basic | `OVERLAY` | Wrap launcher in `runCatching` |
| `ACCESS_FINE_LOCATION` / `COARSE` | Main manifest | None (future location sharing) | Placeholder | Runtime | 23 | All (26+) | `location` | `auditChildPermissions` / Basic | `LOCATION` | **Privacy/Gap:** Gate by `FEATURE_LOCATION`; defer if unimplemented |
| `ACCESS_BACKGROUND_LOCATION` | Main manifest | None (future location sharing) | Placeholder | Runtime (29+) | 29 | 29+ | `location` | `auditChildPermissions` / Basic | `LOCATION` | Same as above; Play policy disclosure required |
| `ACTIVITY_RECOGNITION` | Main manifest | None (future activity) | Placeholder | Runtime (29+) | 29 | 29+ | Sensor | `auditChildPermissions` (API 29+) / Basic | `ACTIVITY_RECOGNITION` | Keep API 29+ guard; defer if unimplemented |
| `REQUEST_IGNORE_BATTERY_OPTIMIZATIONS` | Main manifest | Keep-running guidance | Partial | Special Access | 23 | All (26+) | None | `PowerManager.isIgnoringBatteryOptimizations` / Basic | `BATTERY_OPTIMIZATION` | **Play policy:** Restricted to qualifying use cases; wrap launcher |
| `READ_CALL_LOG`, `READ_PHONE_STATE`, `CALL_PHONE`, `ANSWER_PHONE_CALLS` | Main manifest | None (future Call Safety) | Placeholder | Runtime | 23–26 | All (26+) | Telephony | `UsageSafetyPermissionId` / Usage Safety | `CALL_LOGS`, `PHONE` | **Gap:** Gate by `FEATURE_TELEPHONY`; Play policy restricts `READ_CALL_LOG` |
| `READ_CONTACTS` | Main manifest | None (future Contacts) | Placeholder | Runtime | 23 | All (26+) | None | `UsageSafetyPermissionId` / Usage Safety | `CONTACTS` | Defer until feature exists |
| `READ_SMS`, `RECEIVE_SMS` | Main manifest | None (future SMS Safety) | Placeholder | Runtime | 23 | All (26+) | Telephony/SMS | `UsageSafetyPermissionId` / Usage Safety | `SMS` | **Gap:** Gate by `FEATURE_TELEPHONY`; Play policy restricts SMS |
| `READ_MEDIA_IMAGES` | Main manifest | None (future Albums) | Placeholder | Runtime (33+) | 33 | 33+ | None | `UsageSafetyPermissionId.STORAGE` / Usage Safety | `STORAGE` | **Gap:** Handle API 34+ `READ_MEDIA_VISUAL_USER_SELECTED` |
| `READ_EXTERNAL_STORAGE` | Main manifest (`maxSdkVersion=32`) | None (future Albums) | Placeholder | Runtime | 23 | 26–32 | None | `UsageSafetyPermissionId.STORAGE` / Usage Safety | `STORAGE` | Keep `maxSdkVersion=32` |
| `BIND_ACCESSIBILITY_SERVICE` | Service decl | Passive stub (`ChildAccessibilityService`) | Stub | Special Access | 4 | All (26+) | None | `ENABLED_ACCESSIBILITY_SERVICES` / Basic | `ACCESSIBILITY` | Keep audit; Play prominent disclosure required |
| `BIND_NOTIFICATION_LISTENER_SERVICE` | Service decl | Passive stub (`ChildNotificationListenerService`) | Stub | Special Access | 18 | All (26+) | None | `NotificationManagerCompat.getEnabledListenerPackages` / Basic | `NOTIFICATIONS_ACCESS` | Keep audit |
| `BIND_DEVICE_ADMIN` | Receiver decl | Anti-tamper (`ChildDeviceAdminReceiver`) | Partial | Device Admin | 8 | All (26+) | None | `dpm.isAdminActive` / Basic | `DEVICE_ADMIN` | **Defect:** Remove deprecated `<disable-keyguard-features />` |
| OEM Auto-Start | `<queries>` (6 pkgs) | Background startup settings | Implemented | OEM Setting | N/A | OEM-dependent | None | `resolveAutoStartStatus()` / Basic | `AUTO_START` | Keep (`NOT_APPLICABLE` / `UNKNOWN` / `AVAILABLE_UNVERIFIABLE` / `MANUALLY_CONFIRMED`) |

---

## Section 8 — Basic Permissions Review (`PermissionModels.kt` & `PermissionManager.kt`)

- **What Works Well:**
  - `ACCESSIBILITY`, `OVERLAY`, `NOTIFICATIONS_ACCESS`, `BATTERY_OPTIMIZATION`, and `DEVICE_ADMIN` use accurate platform APIs (`Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES`, `Settings.canDrawOverlays`, `NotificationManagerCompat.getEnabledListenerPackages`, `PowerManager.isIgnoringBatteryOptimizations`, `DevicePolicyManager.isAdminActive`).
  - `ACTIVITY_RECOGNITION` and `ACCESS_BACKGROUND_LOCATION` are properly guarded by `Build.VERSION_CODES.Q` (API 29).
  - `AUTO_START` is cleanly separated from system-verified `grantedItems` via `AutoStartStatus` and `isItemSatisfied()`.
  - `auditChildPermissions()` clears `skippedPermissions` only on verified grants (or explicit `isAutoStartConfirmed`), and `syncPermissionsWithBackend()` serializes reports via `permissionSyncMutex` with `expectedRevision`.
- **What Requires Future Correction:**
  - Add hardware capability checks (`PackageManager.FEATURE_CAMERA_ANY`, `FEATURE_MICROPHONE`, `FEATURE_LOCATION`) before marking `CAMERA`, `MICROPHONE`, `LOCATION` as `visibleItems` / `APPLICABLE`.
  - Add `POST_NOTIFICATIONS` audit/request on Android 13+ (API 33+) so foreground monitoring notification visibility is accurately tracked.

---

## Section 9 — Usage Access (`PACKAGE_USAGE_STATS`) Assessment

- **Official API:** `android.app.usage.UsageStatsManager` (API 21+), manifest permission `android.permission.PACKAGE_USAGE_STATS` (`signature|privileged|development|appop`), checked via `AppOpsManager.checkOpNoThrow(AppOpsManager.OPSTR_GET_USAGE_STATS, Process.myUid(), packageName) == MODE_ALLOWED` (falling back to `checkCallingOrSelfPermission` when `MODE_DEFAULT`), and opened via `Settings.ACTION_USAGE_ACCESS_SETTINGS`.
- **Difference from Accessibility:** Usage Access only provides historical aggregated app usage buckets (`queryUsageStats` / `queryEvents`) without screen-content inspection or UI automation, whereas Accessibility (`BIND_ACCESSIBILITY_SERVICE`) observes window/UI events.
- **Current Necessity:** **Not required right now** because screen-time tracking and app-usage reporting are not yet implemented in `Child_app`.
- **Future Integration Plan (when screen-time feature is built):**
  1. Declare `<uses-permission android:name="android.permission.PACKAGE_USAGE_STATS" tools:ignore="ProtectedPermissions" />` in `AndroidManifest.xml` with transparent user disclosure.
  2. Add `USAGE_ACCESS` to `ChildPermissionId` (and `ALLOWED_CHILD_PERMISSIONS` in `backend/src/routes/child/child.routes.ts`).
  3. Audit via `AppOpsManager` and launch `Settings.ACTION_USAGE_ACCESS_SETTINGS` inside `PermissionManager.kt` & `PermissionChecklistScreen.kt`.
  - *Note:* `PACKAGE_USAGE_STATS` was **not** added during this audit.

---

## Section 10 — Usage Safety Review (`UsageSafetyPermissionId` & `UsageSafetyScreen.kt`)

- **Current Groups:** Call Safety (`CALL_LOGS`, `PHONE`, `CONTACTS`), SMS Safety (`SMS`), Albums Safety (`STORAGE`).
- **Confirmed Gaps:**
  1. **Telephony Hardware Applicability:** `UsageSafetyPermissionId` treats `CALL_LOGS`, `PHONE`, and `SMS` as `APPLICABLE` on all devices. On Wi-Fi-only tablets or data-only tablets lacking `PackageManager.FEATURE_TELEPHONY` (or `FEATURE_TELEPHONY_CALLING` / `FEATURE_TELEPHONY_MESSAGING` on API 33+), these should be classified as `NOT_APPLICABLE` (note: a phone with telephony hardware but no inserted SIM *still* has `FEATURE_TELEPHONY == true` and remains applicable).
  2. **Android 14+ Partial Media Access (`READ_MEDIA_VISUAL_USER_SELECTED`):** `UsageSafetyPermissionId.STORAGE` (`PermissionModels.kt:53-57`) checks only `READ_MEDIA_IMAGES` on API 33+. On Android 14+ (API 34+), when the user chooses *"Allow limited access"* / *"Select photos"*, `READ_MEDIA_IMAGES` stays `DENIED` while `READ_MEDIA_VISUAL_USER_SELECTED` is `GRANTED` — causing `isGranted()` and backend reporting to falsely report `DENIED`.
  3. **Play Policy / Unimplemented Features:** `CALL_LOGS`, `SMS`, `CONTACTS`, `PHONE`, and `STORAGE` currently have no backing collection features in `Child_app`. Google Play strictly restricts `READ_CALL_LOG` and `READ_SMS` to approved core use cases (notably, `CallScreeningService` / default dialer/SMS or documented parental-control policies with active user-facing functionality).
- **Approved Flow Preserved:** Top-right Skip in onboarding and back-arrow + toggles in dashboard mode require no layout or navigation redesign.

---

## Section 11 — OEM Auto-Start Review

| Manufacturer | Software Family | Documented / Observed Auto-Start Behavior | Current App Handling | Notes & Limitations |
|---|---|---|---|---|
| **Google** | Pixel Android | No separate OEM auto-start toggle; uses standard Battery Optimization & App Standby Buckets. | `NOT_APPLICABLE` (excluded from `visibleItems`) | Verified by AOSP/Pixel docs. |
| **Samsung** | One UI | Uses *Sleeping apps / Deep sleeping apps* & *Never auto sleeping apps* (Device Care) rather than a standalone "Auto-start" activity. | `NOT_APPLICABLE` (not in `AUTO_START_OEMS`) | Device Care UI varies by One UI version. |
| **Vivo / iQOO** | Funtouch OS / OriginOS | Older builds exposed `com.iqoo.secure` / `com.vivo.permissionmanager` `BgStartUpManagerActivity`; newer Android 15/16/17 OriginOS/Funtouch builds (e.g., owner's iQOO 12) consolidate background startup into App Info -> Battery / Background power consumption rather than a separate activity. | `UNKNOWN` when intent unresolved; `AVAILABLE_UNVERIFIABLE` -> `MANUALLY_CONFIRMED` when resolved | Physical Vivo I2220 checked earlier; owner's iQOO 12 behavior reported by owner. |
| **Xiaomi / Redmi / POCO** | MIUI / HyperOS | Security app `AutoStartManagementActivity` exists on many MIUI/HyperOS builds, though component names/accessibility vary by region/OS version. | `<queries>` declares `com.miui.securitycenter`; `UNKNOWN` if unresolved | Community/OEM-documented; not physically tested here. |
| **Oppo / Realme / OnePlus** | ColorOS / Realme UI / OxygenOS | `coloros.safecenter` / `oplus.safecenter` startup activities on older/regional builds; newer ColorOS/OxygenOS versions often merge into App Info -> Battery usage ("Allow background activity" / "Allow auto launch"). | `<queries>` declares `com.coloros.safecenter`, `com.oplus.safecenter`; `UNKNOWN` if unresolved | Not physically tested here. |
| **Huawei / Honor** | EMUI / MagicOS | App Launch (`StartupNormalAppListActivity`) in `com.huawei.systemmanager` (where Android/AOSP compatibility applies). | `<queries>` declares `com.huawei.systemmanager`; `UNKNOWN` if unresolved | Not physically tested here. |
| **Motorola / Nokia (HMD)** | Near-stock Android | Standard Android Battery Optimization / App Standby; no separate OEM auto-start gate. | `NOT_APPLICABLE` | Standard AOSP behavior. |
| **Tecno / Infinix** | HiOS / XOS | Phone Master / Auto-start management exists on some HiOS/XOS builds with varying package/activity names. | Currently `NOT_APPLICABLE` (not in `AUTO_START_OEMS` / `OEM_AUTO_START_CANDIDATES`) | Testing gap if Tecno/Infinix devices are targeted. |

**Architecture Assessment:** The existing 6-state `AutoStartStatus` (`NOT_APPLICABLE`, `UNKNOWN`, `AVAILABLE_UNVERIFIABLE`, `MANUALLY_CONFIRMED`, `VERIFIED_ENABLED`, `VERIFIED_DISABLED`), narrow `<queries>`, and fallback to `ACTION_APPLICATION_DETAILS_SETTINGS` cleanly prevent onboarding traps and fake grants.

---

## Section 12 — Permission Request & Settings Navigation (`PermissionChecklistScreen.kt`)

- **Runtime Launchers (`PermissionChecklistScreen.kt:294-336`):** Properly checks `Build.VERSION_CODES.Q` before requesting `ACTIVITY_RECOGNITION` and splits `ACCESS_FINE_LOCATION` -> `ACCESS_BACKGROUND_LOCATION` into two steps.
- **Confirmed Navigation Gap (`PermissionChecklistScreen.kt:338-415`):** `launchPermissionSettings()` calls `settingsLauncher.launch(...)` directly for `ACCESSIBILITY`, `OVERLAY`, `NOTIFICATIONS_ACCESS`, `BATTERY_OPTIMIZATION`, and `DEVICE_ADMIN` without `runCatching` or `resolveActivity()` fallback. On restricted profiles, Android Go, or OEMs missing `ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS`, this can throw `ActivityNotFoundException`.
- **Android 13+ Restricted Settings:** Already handled via `restrictedSettingPerm` guidance dialog on `Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU` for `ACCESSIBILITY` and `NOTIFICATIONS_ACCESS`.

---

## Section 13 — Background Execution Compatibility (`ChildMonitoringService.kt`, `HeartbeatWorker.kt`, `BootCompletedReceiver.kt`)

- **Compliant Patterns:**
  - `BootCompletedReceiver.kt` does **not** call `startForegroundService()` on `BOOT_COMPLETED`, avoiding Android 12+ `ForegroundServiceStartNotAllowedException` and Android 15+ `BOOT_COMPLETED` `dataSync` bans.
  - `HeartbeatWorker.kt` uses WorkManager (`PeriodicWorkRequestBuilder`) for periodic background sync.
  - `ChildMonitoringService.kt` uses `START_NOT_STICKY` and `ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC` guarded at API 29+.
- **Confirmed Defect (`ChildMonitoringService.kt:99-166`):**
  - `Child_app` targets `targetSdk = 35` (Android 15). Under Android 15+, `dataSync` foreground services have a **6-hour total budget per 24 hours** and must override `Service.onTimeout(startId: Int, fgsType: Int)` to call `stopSelf()` within seconds, or the system throws `RemoteServiceException` and crashes the app.
  - Furthermore, `ChildMonitoringService.performInitialSync()` only calls `stopSelf()` on invalid/revoked credentials — on `HeartbeatOutcome.Success` and `HeartbeatOutcome.TransientError`, it **never calls `stopSelf()`**, leaving the `dataSync` foreground service running until killed or the 6-hour timeout expires.

---

## Section 14 — Existing Permission Checking Screen Integration (`InitialSetupScreen.kt`)

The existing `InitialSetupScreen.kt` (`finishAuditWithMinimumDisplay()`) already performs OS/device audit via `auditChildPermissions(context, storage)` and `syncPermissionsWithBackend(context, storage)` before routing to `PERMISSIONS_PENDING`, `USAGE_SAFETY_PENDING`, or `COMPLETED`.

**Minimal Compatibility Architecture (No New Screens or Duplicate Managers):**
1. Keep `InitialSetupScreen.kt` as the single entry point.
2. Extend `PermissionManager.kt` (`buildPermissionAuditResult` + `auditChildPermissions` + `UsageSafetyPermissionId`) with a small internal `DeviceCompatibilityProfile` helper (checking API level, `targetSdk`, and `PackageManager.hasSystemFeature(...)` for camera, mic, location, telephony/SMS) so non-applicable hardware permissions are excluded cleanly before `Basic Permissions` or `Usage Safety` renders.
3. No separate per-OS or per-OEM manager classes are needed.

---

## Section 15 — Backend Contract Compatibility

- **Existing Contract Sufficient:** `child_devices` (`0029_child_setup_and_permissions.sql`), `POST /api/v1/child/permissions` (`expectedRevision`, `PermissionApplicability`, `PermissionGrantStatus`, `PermissionVerificationType`), and `POST /api/v1/child/setup/complete` already support `APPLICABLE`, `NOT_APPLICABLE`, `UNKNOWN`, `GRANTED`, `DENIED`, `MANUALLY_CONFIRMED`, `VERIFIED_ENABLED`, `VERIFIED_DISABLED`, and `skippedDuringSetup`.
- **Minor Future Additive Extensions (Only When Implemented):**
  1. `POST_NOTIFICATIONS` and (when screen-time is built) `USAGE_ACCESS` would need to be added to `ALLOWED_CHILD_PERMISSIONS` in `backend/src/routes/child/child.routes.ts`.
  2. Partial media access (`READ_MEDIA_VISUAL_USER_SELECTED`) can either add `PARTIAL` to `grantStatus` in `PermissionModels.kt` + `child.routes.ts` or report `GRANTED` with `verificationType` metadata if partial satisfies the future feature.
- **False-Transition Prevention:** `child.routes.ts:575` already skips transition alerts unless both `prev.applicability === 'APPLICABLE'` and `next.applicability === 'APPLICABLE'`, so gating hardware-unavailable permissions to `NOT_APPLICABLE` will **not** emit false `DISABLED` alerts.

---

## Section 16 — Confirmed Problems

| ID | Priority | File | Function | Android Versions | Confirmed Problem | Recommended Correction |
|---|---|---|---|---|---|---|
| **C-1** | **High** | `ChildMonitoringService.kt` | `ChildMonitoringService.performInitialSync` / missing `onTimeout` | Android 15+ (API 35+, `targetSdk = 35`) | Missing `onTimeout(startId, fgsType)` override and `stopSelf()` after bounded `performInitialSync()` (`Success`/`TransientError`), risking `RemoteServiceException` after 6h `dataSync` FGS budget. | Override `onTimeout()` to call `stopSelf()`, and call `stopSelf()` when `performInitialSync()` finishes. |
| **C-2** | **High** | `PermissionModels.kt` | `UsageSafetyPermissionId.STORAGE` (`runtimePermissions`, `isGranted`) | Android 14+ (API 34+) | Ignores `READ_MEDIA_VISUAL_USER_SELECTED`; user-selected partial photo access reports as `DENIED`. | Include partial-access check (`READ_MEDIA_VISUAL_USER_SELECTED` on API 34+) and represent partial/granted state accurately. |
| **C-3** | **Medium** | `PermissionManager.kt`, `PermissionModels.kt`, `AndroidManifest.xml` | `auditChildPermissions`, `buildPermissionAuditResult` | Android 13+ (API 33+) | `POST_NOTIFICATIONS` is declared in manifest but never audited or requested, leaving foreground notification permission unverified on API 33+. | Add `POST_NOTIFICATIONS` audit/request for API 33+ (with additive backend allowlist entry when ready). |
| **C-4** | **Medium** | `PermissionManager.kt`, `PermissionModels.kt` | `buildPermissionAuditResult`, `buildPermissionReportEntries` | All (API 26–37) | Hardware-dependent permissions (`CAMERA`, `MICROPHONE`, `LOCATION`, `CALL_LOGS`, `PHONE`, `SMS`) are always marked `APPLICABLE` even on tablets/devices without camera, mic, location, or telephony hardware. | Gate applicability using `PackageManager.hasSystemFeature(...)` (`FEATURE_CAMERA_ANY`, `FEATURE_MICROPHONE`, `FEATURE_LOCATION`, `FEATURE_TELEPHONY`). |
| **C-5** | **Medium** | `device_admin.xml` | XML `<uses-policies>` | Android 9–17 (API 28+) | Declares `<disable-keyguard-features />` (deprecated API 28, throws `SecurityException` for non-DO on API 29+) and unused `<wipe-data />` / `<reset-password />`. | Trim `device_admin.xml` to only actually needed anti-tamper / lock policies or document exact policy scope. |
| **C-6** | **Low** | `PermissionChecklistScreen.kt` | `launchPermissionSettings` | All (API 26–37) | `settingsLauncher.launch(...)` for special access / battery optimization is unguarded against `ActivityNotFoundException` on restricted/Go/OEM ROMs. | Wrap `settingsLauncher.launch(...)` in `runCatching` with fallback to `ACTION_APPLICATION_DETAILS_SETTINGS` and safe failure handling. |

---

## Section 17 — Platform Limitations and Testing Gaps

- **Platform Limitations:**
  - OEM auto-start settings (Xiaomi/Oppo/Vivo/iQOO/Huawei) have no standardized public Android API for programmatic grant verification (`AVAILABLE_UNVERIFIABLE` / `UNKNOWN` + explicit manual confirmation is the maximum honest capability).
  - Android 13+ Restricted Settings cannot be bypassed programmatically for sideloaded APKs.
  - Non-Device-Owner `DeviceAdminReceiver` cannot enforce enterprise password/keyguard/camera policies on Android 10+.
  - Android 16 (`targetSdk = 36`, Play deadline Aug 31, 2026) and Android 17 (`targetSdk = 37`) remove large-screen orientation/resizability opt-outs (`MainActivity` `screenOrientation="portrait"` will be ignored on >=600dp screens once `targetSdk` is raised).
- **Testing Gaps:**
  - `Child_app` unit tests mock `Build.VERSION.SDK_INT` / `DeviceStorage` (`MockSharedPreferences`) but lack parameterized `BuildPermissionAuditResult` coverage for API 26–37, missing hardware features, `READ_MEDIA_VISUAL_USER_SELECTED`, and `POST_NOTIFICATIONS`.
  - Physical-device verification of `app-debug.apk` on Vivo `I2220` (and Android 8/9/10/11/12/13/14/16/17 devices) has not yet been executed interactively.

---

## Section 18 — Features and Permissions That Should Remain Deferred

- **`PACKAGE_USAGE_STATS` (Usage Access):** Defer until screen-time & app-usage reporting is built.
- **`RECORD_AUDIO`, `ACCESS_BACKGROUND_LOCATION`, `ACTIVITY_RECOGNITION`, `READ_CALL_LOG`, `READ_SMS`, `RECEIVE_SMS`, `READ_CONTACTS`, `READ_MEDIA_IMAGES`:** Currently placeholder declarations with no implemented monitoring/collection code; avoid expanding collection or requesting new permissions until their respective parent-approved features are implemented with Google Play prominent disclosures.
- **Play Policy Note on `androidx.security:security-crypto`:** `1.1.0-alpha06` works on API 26+, but `1.1.0` deprecated the library; plan migration to direct Android Keystore + DataStore/Encrypted file wrapper in a future maintenance phase.

---

## Section 19 — Proposed Implementation Plan (For Future Approval — Not Applied)

1. **Fix `ChildMonitoringService` 6-Hour `dataSync` Timeout (High):**
   - File: `Child_app/app/src/main/kotlin/com/parentalcontrol/child/service/ChildMonitoringService.kt` (`performInitialSync` lines 99–166; add `onTimeout(startId: Int, fgsType: Int)`).
   - Change: Call `stopSelf()` after `performInitialSync()` completes (`Success`/`TransientError`) and override `onTimeout()` to call `stopSelf()`.
   - Preserve: `HeartbeatWorker.schedulePeriodic`, `MonitoringStateManager` updates, and `BootCompletedReceiver` compliance.
2. **Add Hardware Capability & OS-Version Applicability Filtering (Medium):**
   - Files: `PermissionModels.kt` (lines 34–63, 72–118), `PermissionManager.kt` (`buildPermissionAuditResult` lines 63–115, `auditChildPermissions` lines 131–196, `buildPermissionReportEntries` lines 236–295).
   - Change: Pass `hasCamera`, `hasMicrophone`, `hasLocation`, `hasTelephony` (from `PackageManager.hasSystemFeature`) into `buildPermissionAuditResult` / `UsageSafetyPermissionId`; handle `READ_MEDIA_VISUAL_USER_SELECTED` (API 34+) and `POST_NOTIFICATIONS` (API 33+).
   - Preserve: Existing screen sequence, `AutoStartStatus` model, `PermissionSyncOutcome`, and `expectedRevision` backend protocol.
3. **Guard Special-Access Settings Launches & Clean `device_admin.xml` (Medium/Low):**
   - Files: `PermissionChecklistScreen.kt` (`launchPermissionSettings` lines 338–415), `Child_app/app/src/main/res/xml/device_admin.xml` (lines 1–9).
   - Change: Wrap `settingsLauncher.launch(...)` in `runCatching` with fallback to `ACTION_APPLICATION_DETAILS_SETTINGS`; remove deprecated `<disable-keyguard-features />` from `device_admin.xml`.

---

## Section 20 — Proposed Regression Testing Matrix

- **Kotlin Unit Tests (`Child_app/app/src/test/...`):**
  - Parameterized `buildPermissionAuditResult` across APIs `26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37`.
  - Hardware exclusion tests: no camera, no microphone, no location, Wi-Fi-only tablet (`hasTelephony = false`), telephony-capable device without SIM (`hasTelephony = true`).
  - Partial media access (`READ_MEDIA_VISUAL_USER_SELECTED` granted, `READ_MEDIA_IMAGES` denied) and partial location (`FINE` granted, `BACKGROUND` denied).
  - `POST_NOTIFICATIONS` API < 33 (`NOT_APPLICABLE`) vs API >= 33 (`APPLICABLE`).
  - Backend report mapping consistency (`NOT_APPLICABLE` never emits false `DISABLED` transitions).
- **Android Instrumentation / Physical Device Matrix (Representative Boundaries):**
  - **API 26–28 (Android 8/9):** Baseline runtime + legacy storage + FGS channel.
  - **API 30 (Android 11):** One-time permissions, 2-step background location, `<queries>` OEM visibility.
  - **API 33 (Android 13):** `POST_NOTIFICATIONS`, `READ_MEDIA_IMAGES`, Restricted Settings for sideloaded APK.
  - **API 34 (Android 14):** `READ_MEDIA_VISUAL_USER_SELECTED` partial access, `FOREGROUND_SERVICE_DATA_SYNC`.
  - **API 35–37 (Android 15/16/17):** `dataSync` FGS `onTimeout` compliance, OEM auto-start `UNKNOWN` vs `AVAILABLE_UNVERIFIABLE`, >=600dp large-screen behavior.

---

## Section 21 — Physical-Device Verification

- **Authorized Device:** Vivo `I2220` (Tailscale wireless ADB `100.80.27.76:55555`) previously installed `com.parentalcontrol.child.debug` (`versionCode=1`, `versionName=1.0.0-PROD`, commit `45f08d5e4`) with `Success` while screen was asleep/locked (`mAwake=false`, `mDreamingLockscreen=true`).
- **Current Audit Session Status:** `adb devices -l` returned no connected devices during this read-only audit session, and lock-screen bypass was not attempted. Interactive runtime verification across Android 8–17 devices remains **pending**.

---

## Section 22 — Official References

1. **Android 15 Foreground Service `dataSync` 6h Limit & `BOOT_COMPLETED` Restrictions:** https://developer.android.com/about/versions/15/behavior-changes-15 (Supports C-1, Section 6, Section 13).
2. **Android 14 Selected Photos Access (`READ_MEDIA_VISUAL_USER_SELECTED`):** https://developer.android.com/about/versions/14/changes/partial-photo-video-access (Supports C-2, Section 10).
3. **Android 13 `POST_NOTIFICATIONS` & Restricted Settings:** https://developer.android.com/develop/ui/views/notifications/notification-permission & https://developer.android.com/about/versions/13/behavior-changes-13 (Supports C-3, Section 6, Section 12).
4. **Android 16 & Android 17 Behavior Changes (Large Screens, Memory Limits):** https://developer.android.com/about/versions/16/behavior-changes-16 & https://developer.android.com/about/versions/17/behavior-changes-all (Supports Section 6).
5. **Google Play Target API Level Requirements (API 35 / API 36):** https://developer.android.com/google/play/requirements/target-sdk (Supports Section 6, Section 8).
6. **Device Administration Deprecation (`DeviceAdminReceiver`):** https://developer.android.com/work/device-admin (Supports C-5, Section 6).
7. **`UsageStatsManager` / `PACKAGE_USAGE_STATS`:** https://developer.android.com/reference/android/app/usage/UsageStatsManager (Supports Section 9).
8. **AndroidX `security-crypto` & `activity` Release Notes:** https://developer.android.com/jetpack/androidx/releases/security & https://developer.android.com/jetpack/androidx/releases/activity (Supports Section 4, Section 5).

---

## Section 23 — Final Verdict

- **Current Code Compatibility:** Core onboarding, setup-completion, revision-ordered sync, skip reconciliation, and OEM `AutoStartStatus` architecture are solid; 6 targeted compatibility gaps/defects (`C-1` through `C-6`) are confirmed by code and official Android docs.
- **Recommended Minimum SDK:** Retain `minSdk = 26` (Android 8.0) for PR #12; optionally raise to `minSdk = 28` (Android 9.0) in a dedicated future release alongside replacing deprecated `security-crypto`.
- **Confirmed Corrections Required (Future Implementation):** `ChildMonitoringService` `onTimeout()` + `stopSelf()` (`C-1`), `READ_MEDIA_VISUAL_USER_SELECTED` partial media handling (`C-2`), `POST_NOTIFICATIONS` audit/request (`C-3`), `PackageManager` hardware feature gating (`C-4`), `device_admin.xml` policy cleanup (`C-5`), and `runCatching` around `settingsLauncher.launch()` (`C-6`).
- **Deferred Feature Work:** `PACKAGE_USAGE_STATS` (Usage Access) and feature-dependent collection for unimplemented runtime permissions.
- **Remaining Physical Testing:** Interactive verification on unlocked Vivo `I2220` plus representative API 26–37 / multi-OEM physical devices.
