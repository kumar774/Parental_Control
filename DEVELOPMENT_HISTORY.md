# Development History

## 2026-11-30 — Full Security, Architecture Correction & Final Fixes Continuation

- Removed brittle WebAuthn/passkey dependencies (`@simplewebauthn/server`) and deprecated metadata matching logic.
- Established canonical two-tier recovery architecture: Case A (session-proof active recovery) and Case B (parent-authorized recovery for post-clear-data scenarios).
- Preserved hardware-bound association lifecycle: existing `child_devices.id` and child controls preserved across restarts, crashes, and clear-data events without duplicate device rows.
- Hardened permanent 9-digit binding code enrollment: bound to requesting installation, enforcing parent supervision consent, and rejecting concurrent session collisions (409).
- Resolved test and CI regressions: identified 4 genuine PostgreSQL test failures in `real-auth-maintenance.test.ts` (fixture schema and test isolation) and `real-pairing-and-consent.test.ts` (unpair update and session constraint collision).
- Cleaned competitor strings from all client source files, ensuring 100% canonical naming.
- Added key rotation for rate limiter (`IDENTIFIER_RATE_LIMIT_PREVIOUS_KEY`) and verification OTP (`VERIFICATION_OTP_PREVIOUS_KEY`) with production dev-key rejection.
- Formalized retention policy (`docs/PARENT_AUTH_RETENTION_POLICY.md`) with explicit owner approval gate (`PARENT_AUTH_RETENTION_POLICY_APPROVED`).
- Verified all standard debug APK builds (`Parent_app` and `Child_app`) and executed physical Android test runs on Vivo I2220 via Tailscale ADB.

## 2026-12-01 — Final PR #11 Defect Resolution, Child Recovery & Audit Remediation

- **Case B Recovery Implementation**: Added `POST /api/v1/devices/:deviceId/recovery-code` (15-min TTL, 6-digit numeric OTP) and `POST /api/v1/child/device/recover` with 5-attempt brute-force lockout, single-use deletion, and `recovery_reissue` credential rotation preserving the identical `child_devices.id`.
- **Child UI Recovery Screen**: In `Child_app/MainActivity.kt`, replaced `RepairRequiredScreen` with `DeviceRecoveryScreen` (6-digit numeric input, "Authorize & Restore", "Check Connection", zero "Pair Again" or "Pair with Another Guardian" options).
- **WebAuthn Table Retirement**: Removed `childDeviceRestoreCredentials` and `childRestoreChallenges` from schema and routes; added forward migration `0020_retire_webauthn_recovery_tables.sql` and marked `0017` objects as retired in `migrate.ts`.
- **PostgreSQL CI Fixes**: Resolved all 4 genuine PostgreSQL test failures from CI run `46469944912` (removed non-existent `current_jti` from parent tokens insert; isolated rate-limit cleanup in Test 3; removed obsolete WebAuthn table update in unpair; added `/setup/ack` in Test 18 Step 4).
- **Independent Audit Remediation**:
  - Fixed `migrate.ts:618` to recognize pure table retirement migrations (`guarantees.length === 0 && recordedApplied`) without false-positive drift failures on second runs.
  - Updated migration counts in `migration-runner.test.ts` from 20 to 21 (and post-0008 count from 11 to 12).
  - Protected unauthenticated endpoints (`restoreBinding`, `deviceUsersSignin`) by stripping child names, parent IDs, and device UUIDs prior to recovery authentication.
  - Hardened startup outage resilience in `ChildRestClient.kt` by throwing on HTTP 5xx/429 to prevent falling back to onboarding on server errors, while allowing offline intro for fresh un-enrolled installs.
  - Added automated unit tests in `ChildRestClientTest.kt` for `recoverDevice()` and `restoreBinding()` 500/429 throwing, plus integration Test 19 in `real-pairing-and-consent.test.ts` for end-to-end Case B recovery.
  - Fixed physical device screenshot proof capture (`Project Work Proof/physical_child_app_startup.png`) with verified `89 50 4E 47` binary magic header.
