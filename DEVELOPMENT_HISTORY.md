# Development History

## 2026-12-07 — OEM Auto-Start Compatibility, Unknown-Manufacturer Handling & Home Feedback (PR #12)

- **OEM Status & Navigation (`PermissionManager.kt`, `ChildHomeScreen.kt`, `PermissionSyncAndAutoStartTest.kt`)**: Added `STANDARD_ANDROID_OEMS` (`google`, `samsung`, `motorola`, `nothing`) and `tecno`/`infinix` to `AUTO_START_OEMS`, fixed `resolveAutoStartStatus()` so unknown manufacturers and unresolved settings destinations return `AutoStartStatus.UNKNOWN` without inheriting stale `MANUALLY_CONFIRMED`, wired `openOemAutoStartSettingsResult()` & `safeLaunchSettingsIntentResult()` feedback dialogs + consistent `basicAudit.autoStartStatus` badges in `ChildHomeScreen` (`Allow auto-start` and `KeepaliveGuideScreen`), and verified `81/81` `Child_app` unit tests + `0`-error `:app:lintDebug`.

## 2026-12-06 — Own-Notification Separation & Usage Access Aggregate Screen-Time Lifecycle (PR #12)

- **Own-Notification Management (`PermissionModels.kt`, `PermissionManager.kt`, `ChildHomeScreen.kt`)**: Separated `POST_NOTIFICATIONS` out of Basic Permissions `PERMISSION_GROUPS` and added an independent `"App notifications"` row on `ChildHomeScreen` opening `ACTION_APP_NOTIFICATION_SETTINGS`.
- **Usage Access Placement & Cleanup (`PermissionModels.kt`, `PermissionManager.kt`, `DeviceStorage.kt`, `ChildHomeScreen.kt`, `AndroidManifest.xml`)**: Removed unrequested `"Daily screen time"` Home UI and `UsageStatsManager` statistics collection while preserving `USAGE_ACCESS` in `"Usage Limits"`, `hasUsageAccessPermissionStatus()`, association-scoped `isUsageAccessAuthorized` + `withdrawUsageAccessAuthorization()`, and `POST /api/v1/child/permissions` metadata (`isUsageAccessFeatureEnabled = false`); verified `80/80` `Child_app` unit tests and `0`-error `:app:lintDebug`.

## 2026-12-06 — Child QR Responsibility Cleanup & Final Acceptance Verification (PR #12)

- **QR Code Display Only (`Child_app`)**: Confirmed `ConnectToParentScreen.kt` displays the QR code via `QrCodeGenerator.generateQrBitmap` (`com.google.zxing:core:3.5.3`) and deleted dead `CameraQrScanner.kt`, removed CameraX/ML Kit Barcode/Guava dependencies from `Child_app/app/build.gradle.kts`, removed `CAMERA` permission/feature from `Child_app/app/src/main/AndroidManifest.xml`, and set `isCameraFeatureEnabled = false` in `PermissionModels.kt`.
- **Verification**: `Child_app` `:app:testDebugUnitTest` (`76/76` passed, including independent API 32/33 notification & OEM Auto-Start state tests), `:app:assembleDebug`, `:app:lintDebug` (`0 errors, 101 warnings`), `Parent_app` `:app:testDebugUnitTest :app:assembleDebug`, `Admin_panel` `npm run build`, `backend` `typecheck`/`build`/`npm test` (`198/198` + `22/22`), and physical `vivo I2220` (API 37) `adb install -r` (`Success`, SHA-256 `221236D114FD7E3EC9A7BCB8806335367843BAEE3842EB20F94CF4FC2587F65F`).

## 2026-12-06 — Final Child App Permission Presentation, Feature Applicability & Settings Result Integration (PR #12)

- **Presentation & Feature Applicability (`PermissionModels.kt`, `PermissionManager.kt`, `PermissionChecklistScreen.kt`)**: Added `filterChecklistGroupItems()` separating onboarding `requiredItems` presentation from dashboard `visibleItems` management, placed `USAGE_ACCESS` under `"Usage Limits"` (gated by `isUsageAccessFeatureEnabled && isUsageAccessAuthorized`, both `false` until screen-time ships), and defaulted unimplemented feature flags (`MICROPHONE`, `LOCATION`, `ACTIVITY_RECOGNITION`) to `false`.
- **Settings Result & Lint (`UsageSafetyScreen.kt`, `ChildHomeScreen.kt`)**: Wired `safeLaunchSettingsIntentResult` and `openOemAutoStartSettingsResult` across all settings-navigation consumers, and fixed `MutableCollectionMutableState` lint warnings (`0 errors, 112 warnings`).

## 2026-12-06 — Final Targeted Permission Compatibility Corrections & Lint Pass (PR #12)

- **Compatibility & Readiness Separation (`PermissionModels.kt`, `PermissionManager.kt`, `ChildHomeScreen.kt`)**: Fixed Android 10 low-RAM `NOTIFICATIONS_ACCESS` boundary (`<= Build.VERSION_CODES.Q`), separated `POST_NOTIFICATIONS` from mandatory `requiredItems` readiness, added `isUsageAccessAuthorized` + `hasUsageAccessPermissionStatus()`, added `SettingsLaunchOutcome`, and updated `ChildMonitoringService` notification copy to reflect bounded sync.
- **Lint & Verification (`debug_network_security.xml`)**: Added explicit `includeSubdomains="false"` to the 5 debug domains; `:app:lintDebug` passed with `0 errors, 114 warnings`.

## 2026-12-06 — Child App Android 8–17 Compatibility & Background Lifecycle Corrections (PR #12)

- **Shared Compatibility & Hardware Filtering (`PermissionModels.kt`, `PermissionManager.kt`, `AndroidManifest.xml`)**: Added `DeviceCompatibilityProfile`, `PackageManager` hardware gating (`CAMERA`, `MICROPHONE`, `LOCATION`, `CALL_LOGS`, `PHONE`, `SMS`), `<uses-feature android:name="android.hardware.telephony" android:required="false" />`, `POST_NOTIFICATIONS` (API 33+), `READ_MEDIA_VISUAL_USER_SELECTED` (`PermissionGrantStatus.PARTIAL` on API 34+), `USAGE_ACCESS` feature-pending prep (`hasUsageAccessPermission`), and `safeLaunchSettingsIntent()`.
- **Device Admin, Service Lifecycle & Backend (`device_admin.xml`, `ChildMonitoringService.kt`, `PermissionChecklistScreen.kt`, `UsageSafetyScreen.kt`, `ChildHomeScreen.kt`, `child.routes.ts`)**: Removed `wipe-data`, `reset-password`, and `disable-keyguard-features` from `device_admin.xml`; added `stopSelf(startId)` and Android 15+ `onTimeout()` to `ChildMonitoringService`; updated `UsageSafetyScreen` & `ChildHomeScreen` to use applicable item counts; extended `ALLOWED_CHILD_PERMISSIONS` (`POST_NOTIFICATIONS`, `USAGE_ACCESS`) and `grantStatus` (`PARTIAL`).

## 2026-12-05 — Final Targeted Corrections: Child Permission Sync, Skip History, Setup Separation & OEM Auto-Start (PR #12)

- **Backend (`child.routes.ts`, `real-pairing-and-consent.test.ts`)**: Replaced `clientReportedAtMs` wall-clock ordering with transaction-locked `permission_status_snapshot.revision` (`expectedRevision`) in `POST /api/v1/child/permissions` (preserving idempotent duplicate retry without false transitions), exposed `permissionSnapshotRevision` on `GET /api/v1/child/setup`, decoupled `POST /api/v1/child/setup/complete` from overwriting `permission_skip_history`, and added `VERIFIED_ENABLED`, `VERIFIED_DISABLED`, and `verificationType: 'UNKNOWN'`.
- **Child App (`DeviceStorage.kt`, `ChildRestClient.kt`, `PermissionModels.kt`, `PermissionManager.kt`, `PermissionChecklistScreen.kt`, `UsageSafetyScreen.kt`, `ChildHomeScreen.kt`, `AndroidManifest.xml`)**: Added association-scoped `skipHistoryInitialized` and `lastSyncedPermissionRevision`, fixed `verifyAssociation()` skip reconciliation, removed `skippedPermissions` from `completeBasicSetup()`, parsed HTTP 200 `status` (`ok` vs `stale_ignored`) before clearing `pendingPermissionSync`, serialized `syncPermissionsWithBackend()` with a `Mutex` + association/mid-flight hash re-check, added narrow OEM `<queries>` in `AndroidManifest.xml`, separated `AutoStartStatus.UNKNOWN` from `NOT_APPLICABLE`, and kept manual auto-start confirmation separate from `grantedItems`.

## 2026-12-05 — Child Onboarding Corrections, Server-Side Setup Completion & Permission Sync (PR #12)

- **Backend (`0029_child_setup_and_permissions.sql`, `child.routes.ts`, `device.routes.ts`, `migrate.ts`, `ci.yml`)**: Extended `child_devices` with `basic_setup_completed`, `basic_setup_completed_at`, `permission_skip_history`, `permission_status_snapshot`, and `permission_reported_at`. Added `POST /api/v1/child/setup/complete` (idempotent, server-timestamped, decoupled from `/setup/ack`) and `POST /api/v1/child/permissions` (allowlisted validation, stale/duplicate guards, baseline-safe transition detection), and exposed summary fields on `GET /api/v1/child/setup`, `GET /api/v1/devices`, and `GET /api/v1/devices/:deviceId`.
- **Child App (`PermissionModels.kt`, `PermissionManager.kt`, `ui/setup/*`, `DeviceStorage.kt`, `ChildRestClient.kt`, `ChildHomeScreen.kt`, `HeartbeatWorker.kt`, `ChildMonitoringService.kt`)**: Modularized onboarding/setup screens without UI/flow regression, implemented association-scoped storage cleanup, removed `childName`/`parentId` fallbacks from Parent email display, fixed OEM auto-start applicability & explicit manual confirmation, cleared stale skip entries on confirmed Android grants, and wired pending setup/permission sync.

## 2026-12-04 — Final Targeted Corrections: Parent Registration & Email Verification Security

- **Mandatory Registration & Resend Installation Proof (`auth.routes.ts`, `login-security.service.ts`, `FastifyRestClient.kt`)**: Enforced `requireVerifiedInstallationProof()` on `POST /register` (`'registration'`) and `POST /resend-verification` (`'email_verification'`), required `installationId` + `proofVerified: true` in `admitRegistrationRequest()` and `installationId` in `admitEmailVerificationSend()`, and unified Android challenge-retry via `executePostWithChallenge()`.
- **Email OTP Privacy & Google Shared Quotas (`auth.routes.ts`)**: Removed pre-authorization `403 ACCOUNT_SUSPENDED` and `alreadyVerified` false-success branches in `POST /verify-email`, and added `createGoogleParentAccountWithQuota()` so `POST /google` and `POST /google/complete-profile` new-account creation share the `rl:register:event:inst_created` (`3/24h`, `5/7d`) budget without restricting existing-account Google Login or premature `completionToken` consumption.
- **Verification**: `npm test` (`198/198` + `22/22`), real-PG PG 16 (`parent-auth-real-pg.test.ts` `43/43` including Tests 40–42, `parent-auth-e2e-mailpit.test.ts` `14/14`, `admin-dashboard.test.ts` `30/30`, `admin-smtp-settings.test.ts`, `real-auth-maintenance.test.ts` `4/4`), `Parent_app` `testDebugUnitTest assembleDebug`, `Child_app` `testDebugUnitTest`, and `Admin_panel` `npm run build`.

## 2026-12-04 — Complete Parent Registration and Email Verification Security Hardening

- **Email Verification Source-of-Truth & Auth Policy (`email-status.ts`, `parent-auth.guard.ts`, `auth.routes.ts`)**: Enforced `users.email_verified === true` as the sole verification truth in `isParentEmailVerified()`, exposed `emailVerified` on `GET /me`, preserved Skip Email Verification without setting `email_verified = true`, and retired legacy plain SHA-256 and application-secret HMAC fallbacks in `isVerificationOtpMatch()` across all OTP purposes.
- **Registration & Verification Admission, Capacity & CGNAT (`login-security.service.ts`, `parent-rate-limiter.ts`, `auth.routes.ts`)**: Added `REGISTRATION_GLOBAL_INFLIGHT_MAX = 32`, `SMTP_VERIFICATION_INFLIGHT_MAX = 24` (reserving `>= 8` of `32` SMTP slots for recovery), `evaluateRegistrationNetworkRisk` + ECDSA `'registration'` proof verification, 2-stage `rl:register:inflight:*` reservation around `hashPasswordBounded()`, `ROLLING_7D_MS` `rl:register:event:inst_created` quota (`3/24h`, `5/7d`), enumeration-safe `POST /resend-verification`, and user-first `POST /verify-email` with `9/30m` -> 1800s / `20/24h` failure tracking.
- **Parent App & Verification (`FastifyRestClient.kt`, `AuthViewModel.kt`, `ParentEmailVerificationScreen.kt`)**: Added registration ECDSA 1-retry challenge handling, `resendVerificationDetailed`, structured `503`/`403`/cooldown handling, and ViewModel-driven resend timer. Verified via `npm test` (`198/198` + `22/22`), real-PG PG 16 (`58/58` including Tests 38 & 39), `Parent_app` `testDebugUnitTest assembleDebug`, `Child_app` `testDebugUnitTest`, and `Admin_panel` `npm run build`.

## 2026-12-04 — Final Two Targeted Corrections (Reset Status Enumeration & Pre-Admission SMTP Capacity)

- **`POST /reset-password` (`backend/src/routes/parent/auth.routes.ts`)**: Moved `currentUser.status !== 'active'` check after `isResetGrantMatch()` in `stage1` (preserving user-first `users FOR UPDATE` locking) and unified `stage3` suspension rejection to `401 INVALID_RESET_GRANT` so invalid grants never disclose account suspension.
- **`POST /forgot-password` & `dispatchPasswordResetBounded()` (`backend/src/routes/parent/auth.routes.ts`)**: Acquired `acquireSmtpDispatchSlot()` before `db.transaction` / `admitPasswordResetSend()` (after network risk & ECDSA proof), returning account-independent `503 SMTP_CAPACITY_EXCEEDED` on saturation without burning send quota or invalidating existing OTPs/grants, and transferred single-owner lease cleanup to `dispatchPasswordResetBounded()`.
- **Regression Verification**: Added real-PG Tests 36 & 37 in `parent-auth-real-pg.test.ts`; verified `npm test` (`198/198` + `22/22`), real-PG (`56/56`), and `Parent_app` `testDebugUnitTest`.

## 2026-12-04 — Final Targeted Correction: Complete Parent Forgot Password Security

- **Timing Decoupling, Pre-Admission ECDSA & Rolling Windows (`auth.routes.ts`, `login-security.service.ts`, `parent-rate-limiter.ts`)**:
  - Decoupled `POST /forgot-password` HTTP 200 timing from SMTP latency/rejection/timeout/capacity via `dispatchPasswordResetBounded()` with `smtpSlot.release()` attached to `sendPromise.finally(...)`; `evaluateRecoveryNetworkRisk` and `verifyInstallationEcdsaProof` now run BEFORE OTP admission (zero quota burn on `403`, enforced even without `installationId`).
  - Replaced fixed-window recovery buckets with deduplicated rolling 24h events (`rl:forgot:event:acct:*`, `rl:forgot:event:inst:*`, `rl:forgot:event:otp_fail:*`) under deterministic sorted advisory locks (`acquireRecoveryAdmissionLocksInTx`) and documented 5-level lock hierarchy.
- **Grant-Only Reset, Legacy Key Retirement & CGNAT (`auth.routes.ts`, `crypto-vault.ts`, `parent-rate-limiter.ts`)**:
  - Removed raw `otpCode`/`token` fallback on `POST /reset-password` and retired plain SHA-256 + `ENCRYPTION_MASTER_KEY`/`JWT_ACCESS_SECRET` HMAC fallback for `password_reset` in `isVerificationOtpMatch`.
  - Implemented 2-stage user-first authorization with `rl:forgot:reset_inflight:<grantId>` reservation and `5/5m` per-grant quota (`checkAndConsumeResetGrantQuota`), plus CGNAT-safe `ip_only`/`acct_preferred` rate limiters (`ipEmergencyMax = 300`).
- **Parent App & Verification**: Integrated `InstallationCredentialManager` recovery challenge + 1-retry, grant-only `resetPassword`, `RecoveryHttpException`, and `recoveryRequestSeq` stale-response cancellation (`FastifyRestClient.kt`, `AuthViewModel.kt`, `ParentalApplication.kt`, `LocalAuthAndSettingsRepository.kt`). Verified via `npm test` (`198/198` + `22/22`), real-PG PG 16 (`54/54` across `parent-auth-e2e-mailpit.test.ts`, `parent-auth-real-pg.test.ts`, `real-auth-maintenance.test.ts`), `Parent_app`, `Child_app`, and `Admin_panel`.

## 2026-12-03 — Complete Parent Forgot Password Security Hardening (`0028_add_password_reset_grant_type.sql`)

- **Schema & Storage Reuse**: Added minimal migration `0028_add_password_reset_grant_type.sql` extending `parent_verification_tokens_type_check` to allow `'password_reset_grant'`, and updated `parental-control.ts`, `migrate.ts`, `ci.yml`, and `migration-runner.test.ts` (29 migrations total) with zero new tables or columns.
- **Backend Hardening (`auth.routes.ts`, `login-security.service.ts`, `parent-rate-limiter.ts`, `crypto-vault.ts`, `auth-maintenance.service.ts`)**:
  - Removed account enumeration & dummy Argon2id hashing on `POST /forgot-password`; added advisory-locked `admitPasswordResetSend` (`1/60s`, `3/15m`, `5/60m`, `10/24h` account; `5/15m`, `20/24h` installation; `30/5m`, `100/1h` CGNAT risk elevation + `FORGOT_NET_EMERGENCY_MAX=300`), distinct 6-digit OTP generation, and generation-scoped bounded SMTP dispatch (`acquireSmtpDispatchSlot()`, `12s` timeout).
  - Separated `parentVerifyResetOtpRateLimiter` & `parentResetPasswordRateLimiter`; added cumulative OTP failure tracking (`checkResetOtpVerifyAdmission` / `recordResetOtpFailure` `9/30m` & `20/24h`); issued single-use 256-bit `password_reset_grant` on `/verify-reset-otp`; pre-validated grant BEFORE `hashPasswordBounded()` on `/reset-password` with atomic consumption, refresh session revocation, terminal lock clear, and pending token invalidation.
- **Parent App & Verification**: Updated `RestDtos.kt`, `FastifyRestClient.kt`, `AuthViewModel.kt`, and `ForgotPasswordScreen.kt` for in-memory `resetToken` exchange and monotonic countdowns (`SystemClock.elapsedRealtime()`); verified via `verification-otp-security.test.ts` (8/8), `parent-auth-e2e-mailpit.test.ts` (14/14), and `parent-auth-real-pg.test.ts` (32/32).

## 2026-12-03 — Parent Login Security Completion (Binding Race, Lifecycle Leases, CGNAT & 0027 Upgrade)

- **Concurrent Installation Binding & Rollback**: Added authoritative `FOR UPDATE` canonical row verification in `verifyInstallationEcdsaProof()` and `RollbackProofError` transaction rollback on any conflicting binding or replay rejection; `recordConfirmedFailureMetrics()` now runs on the `tx` executor inside `completeLoginReservation()`.
- **Full-Lifecycle Capacity & CGNAT Limits**: Refactored `activeLoginAdmissions` (`128`/instance) and `activeChallengeOps` (`200`/instance) into idempotent route-level leases (`acquireLoginProcessingSlot()`, `acquireChallengeProcessingSlot()`); updated `parentChallengeRateLimiter` (`600/60s` emergency network ceiling) and `parentRefreshRateLimiter` (`1200/60s` emergency network ceiling) with per-installation `/challenge` (`15/60s`), per-session `/refresh` (`30/60s`), and invalid-refresh (`60/60s` network) limits; added `InstallationCapacityExceededError` (`503`).
- **0027 Historical Upgrade & Verification**: Added pre-`0027` duplicate `parent_id` deduplication in `migrate.ts` (preserving `MAX` counts/cooldowns and durable locks) and verified via `migration-runner.test.ts` Test 9, `parent-login-security-hardening.test.ts` Test 19, and `parent-auth-real-pg.test.ts` Tests 26–28 (including 100-request HTTP concurrency).

## 2026-12-03 — Parent Login Security Final Targeted Corrections

- **Installation Retention & Exact Cooldowns**: Added 365-day rolling inactivity `expires_at` on `installation_binding` (bounded renewal when `< 300d` remain, never on invalid signatures), bounded new-binding creation (`30/hr` per network), `installation_binding` cleanup in `pruneExpiredRateLimits()`, and exact 300s/1800s `blocked_until` enforcement in `recordInstallationFailure()` / `readInstallationBlock()`.
- **Unknown-Email Terminal Restriction & HMAC Rotation**: Enforced 7-day bounded `blocked_until` on 11th unknown-email failure with clean decay after 7 days, reconciled alias HMAC rows with canonical `ownerKey` + reservation transfer, preserved `installation_binding` (including legacy pre-`0027` `counter` upgrade) & `challenge_replay` across key rotation, and added per-installation `/challenge` (`15/60s`) & per-session `/refresh` (`30/60s`) limits.
- **Regression & Concurrency Tests**: Added unit tests 14–18 (`parent-login-security-hardening.test.ts`), maintenance test 42 (`auth-maintenance.test.ts`), and real-PG HTTP tests 24–25 (`parent-auth-real-pg.test.ts`: correct 11th eligible password & 30-request HTTP concurrency).

## 2026-12-03 — Parent Login Security Consolidation & Concurrency Hardening

- **Schema Consolidation (`0027_consolidate_parent_login_security.sql`)**: Eliminated `parent_login_security_states` and `parent_login_reservations` by extending `parent_rate_limits` (`blocked_until`, `last_failed_at`, `state_generation`, `record_type`, `reservation_owner_key`, `binding_fingerprint`), keeping terminal lock state authoritative in `users`, and updating `migrate.ts`, `dashboard.routes.ts`, `auth-maintenance.service.ts`, and CI migration checks.
- **Atomic Final Authorization & Consistent Locking**: Updated `login-security.service.ts` and `auth.routes.ts` so `completeLoginReservation` (`succeeded`) returns `LoginFinalizationResult` and inserts `parent_refresh_tokens` inside the same transaction after revalidating reservation, `state_generation`, account status, lock status, and `verifiedPasswordHash` under consistent lock ordering (`users` -> account `parent_rate_limits` -> reservation `parent_rate_limits` -> `parent_refresh_tokens`).
- **CGNAT, Keying & ECDSA Ordering**: Switched real accounts to `rl:login:acct:uid:<parentId>` keys (immune to HMAC rotation), removed blanket IP blocking at `throttle5MinThreshold` (escalating to `riskLevel = 'high'` + `requiresChallenge`), normalized IPv4-mapped IPv6 hex/dotted addresses uniformly, and verified ECDSA P-256 signatures before mutating installation pinning or replay state.

## 2026-12-03 — Parent Login Security Hardening Master Correction Task

- **Reservation-Based Login State Machine (`0026_parent_login_security_state_machine.sql`)**: Added `parent_login_security_states`, `parent_login_reservations`, and `parent_refresh_tokens.session_family_id`. Only confirmed `failed_password` outcomes increment `failed_attempts`; non-password errors (`invalid_proof`, `overload`, `db_error`, `cancelled`, `aborted`) never consume password attempts.
- **11th Attempt & Concurrency**: Permitted 11th password attempt after 30m cooldown (correct 11th resets state; incorrect 11th sets durable `terminal_locked_at`). Added `reset_generation` guard and `GREATEST(blocked_until, ...)` out-of-order protection.
- **Session Revocation (`sid`) & High-Risk Gate**: Included `sid` in Parent access JWTs and enforced active `session_family_id` checks in `parent-auth.guard.ts` so logout, password reset, and suspension revoke active access tokens immediately. Enforced ECDSA P-256 installation public-key pinning and high-risk `CHALLENGE_REQUIRED` gate.
- **Admin Support Unlock & Parent App Cooldowns**: Made support unlock atomic with `admin_control_audit_logs` (`super_admin` + `identityVerified: true`) with Admin Panel UI modal, and implemented monotonic per-account cooldown tracking in `AuthViewModel.kt` + `LoginScreen.kt`.

## 2026-12-01 — Direct targeted GitHub correction (verification pending)

- Parent and Child removal routes return success only after commit; cancel unfinished authorization and validate current ownership.
- Separate invalid credentials and malformed responses from authoritative unbind. Reclassify terminal ACK and already-connected navigation paths centrally. Parent dashboard takes priority over saved setup intent.
- Align enrollment locks and current QR target validation; reuse the existing session and credential row for authorized delivery retries. Manual activation requires an explicit current Parent enrollment; persist a private retry capability in encrypted Child storage. No new schema or recovery feature.
- Add Admin revoke action to the existing device details view and verify mandatory audit rollback. Scope stale refresh-token effects to the originating enrollment generation.
- Added regression assertions; GitHub CI and physical acceptance have not yet been executed for this correction. Full automatic authenticated restoration after complete credential loss remains blocked under the approved constraints.

## 2026-12-01 (Targeted Corrections) — Auth vs Association Separation, QR Hardening & Admin Revocation

- **Authentication vs Association Separation**:
  - Updated `backend/src/middleware/child-auth.guard.ts` so missing/revoked tokens on still-bound devices (`!device.isUnpaired`) return `CHILD_TOKEN_REVOKED` instead of `ASSOCIATION_REVOKED`.
  - Split `AssociationCheckOutcome` in `ChildRestClient.kt` into `Associated`, `AssociationUnbound`, `CredentialsInvalid`, `ParentInactive`, and `TransientError`, updating `MainActivity.kt` and `ChildPairingSuccessScreen.kt` so token revocation does not auto-unbind the device, and eliminating the duplicate `classifyStartupDevice()` call on `InitialSetupScreen` initial load (`retry == 0`).
  - Replaced the last obsolete recovery string in `ConnectToParentScreen.kt` with `onAlreadyConnected` navigation to the Permission Check Page.
- **QR & Manual Enrollment Hardening**:
  - Hardened `claimQrEnrollment()` in `enrollment.service.ts` with advisory locks, post-lock revalidation of `qrClaimHash` and `installationId`, `authorizedParent()` verification, `bindingCompletedAt` guard, and `unwrapTx` so expired session retirement commits before throwing `410 ENROLLMENT_DELIVERY_EXPIRED`.
  - Updated `activateByChildCdkey()` to retire expired `connecting` sessions and clear `qrClaimHash` when manual activation claims a session.
- **Admin Child Association Revocation**:
  - Added `POST /api/v1/admin/devices/:deviceId/revoke` in `backend/src/routes/admin/dashboard.routes.ts` (CSRF + admin session + mandatory audit log) and `revokeDeviceAssociation()` in `Admin_panel/src/services/admin-api.ts`, while keeping Parent suspension separate without unbinding Child devices.
- **PostgreSQL Test Alignment**:
  - Updated Test 11 in `backend/tests/integration/real-postgres/real-pairing-and-consent.test.ts` to assert `state: 'connected'` and `recoveryRequired: undefined` per the owner-approved recognition-only contract.

## 2026-12-01 — Restore Simple Owner-Approved Pairing & Remove Unnecessary Recovery-Code System

- **Removed Unwanted Recovery-Code System**:
  - **Parent App**: Removed `generateRecoveryCode()`, `RecoveryCodeDto`, and the device-picker recovery code action/dialog from `FastifyRestClient.kt` and `PairedDeviceDashboard.kt`.
  - **Child App**: Removed `DeviceRecoveryScreen`, `recoverDevice()`, `RevokedAssociationScreen`, `RepairRequiredScreen`, and obsolete recovery/repair state from `MainActivity.kt` and `ChildRestClient.kt`.
  - **Backend**: Removed `POST /api/v1/devices/:deviceId/recovery-code`, `POST /api/v1/child/device/recover`, `recentRecoveryResponses`, and Child recovery-code helpers from `device.routes.ts`, `child.routes.ts`, `dashboard.routes.ts`, and `enrollment.service.ts`. Preserved Admin MFA recovery codes.
- **Database & Migration Fixes**:
  - Replaced unapplied `0021_child_device_recovery_tokens.sql` with `0021_pairing_session_qr_claim.sql` (`pairing_sessions.qr_claim_hash varchar(64)`).
  - Updated `migrate.ts` to verify constraint definitions (`pg_get_constraintdef`) rather than relying on constraint names alone.
  - Preserved `0020_retire_webauthn_recovery_tables.sql` without `CASCADE` and verified retired table absence.
- **Child Startup & QR Pairing Hardening**:
  - Simplified `ChildStartupClassification` to 6 authoritative states (`Connected`, `NewDevice`, `UnboundDevice`, `IncompleteEnrollment`, `ParentInactive`, `NetworkFailure`/`InvalidResponse`).
  - Moved QR claim authorization from process memory (`pendingQrClaims`) to PostgreSQL `pairing_sessions.qr_claim_hash` and added QR token rotation on wait expiry in `ConnectToParentScreen.kt`.
- **Parent Auth Security Hardening**:
  - Added centralized startup validation for `IDENTIFIER_RATE_LIMIT_PREVIOUS_KEY` and `VERIFICATION_OTP_PREVIOUS_KEY` in `backend/src/config/env.ts`.
  - Enforced `PARENT_AUTH_RETENTION_POLICY_APPROVED === 'true'` in direct production calls to `pruneExpiredRefreshTokens()` and `pruneExpiredVerificationTokens()` even when `ALLOW_UNSAFE_*` flags are set.

## 2026-11-30 — Security Hardening, WebAuthn Retirement & PostgreSQL CI Fixes

- Retired `@simplewebauthn/server` and obsolete WebAuthn restore tables (`child_device_restore_credentials`, `child_restore_challenges`).
- Resolved PostgreSQL integration test regressions in `real-auth-maintenance.test.ts` and `real-pairing-and-consent.test.ts`.
- Cleaned competitor naming traces across all modules and enforced centralized design tokens.
