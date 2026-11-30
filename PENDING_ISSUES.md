# Pending Issues and Resolution Status

Last updated: 2026-12-01

## 1. Resolved PostgreSQL Integration Test Failures (CI Run 46469944912)

1. **TASK 16 — Invalid Parent refresh-token fixture in `real-auth-maintenance.test.ts`:**
   - Status: **RESOLVED**. Removed `current_jti` from query; `parent_refresh_tokens` inserts cleanly.
2. **TASK 17 — Maintenance test isolation in `real-auth-maintenance.test.ts`:**
   - Status: **RESOLVED**. Cleaned up Test 3 leftover rate-limit keys in test `after`/cleanup block, guaranteeing strict test isolation.
3. **TASK 18 — Expired-access-token Child unpair failure in `real-pairing-and-consent.test.ts`:**
   - Status: **RESOLVED**. Removed obsolete WebAuthn table update that aborted unpair transaction; unpair now reliably commits `isUnpaired: true`.
4. **TASK 19 — Cross-family reassignment test failure in `real-pairing-and-consent.test.ts`:**
   - Status: **RESOLVED**. Step 4 completes enrollment via `/setup/ack`, preventing partial unique index collision on `pairing_sessions_one_active_per_parent`.

## 2. Child Device Recovery Implementation (Tasks 02–04) — RESOLVED

- **Case A (Intact Session Recovery):** Verified: `storage.isPairingFinalized()` validates association and advances directly to `InitialSetupScreen`.
- **Case B (Post-Clear Data / Reinstall Recovery):** Verified:
  - Parent generates 15-minute 6-digit recovery code via `POST /api/v1/devices/:deviceId/recovery-code`.
  - Child redeems via `POST /api/v1/child/device/recover` with 5-attempt rate-limiting lockout, single-use deletion, and `recovery_reissue` token rotation for the exact same `child_devices.id`.
  - Misleading `RepairRequiredScreen` replaced by dedicated `DeviceRecoveryScreen` in `MainActivity.kt`.

## 3. Database Schema Clean Retirement (Tasks 05–07) — RESOLVED

- Obsolete `child_device_restore_credentials` and `child_restore_challenges` completely removed from schema, runtime queries, and migration guarantees.
- Forward migration `0020_retire_webauthn_recovery_tables.sql` created (`DROP TABLE IF EXISTS ... CASCADE;`).
- Handled retirement migration idempotency in `migrate.ts:618` (`guarantees.length === 0 && recordedApplied`).

## 4. Subagent Audit Remediation — RESOLVED

1. **Migration Runner Drift**: Idempotency handled for retirement migrations in `migrate.ts:618`.
2. **Migration Runner Test Counts**: Updated assertions in `migration-runner.test.ts` from 20 to 21 (and 11 to 12).
3. **PII Protection**: Stripped child names, parent IDs, and device UUIDs from unauthenticated endpoints (`restoreBinding`, `deviceUsersSignin`).
4. **Startup Outage Resilience**: Throws `IOException` on HTTP 5xx/429 in `ChildRestClient.kt`, preventing server outages from routing enrolled devices to onboarding.
5. **Automated Recovery Tests**: Added unit tests in `ChildRestClientTest.kt` and end-to-end integration Test 19 in `real-pairing-and-consent.test.ts`.
6. **Binary PNG Screenshot**: Captured uncorrupted binary PNG on Vivo I2220 (`Project Work Proof/physical_child_app_startup.png`).

## 5. Operational Status

- PR #11 remains unmerged as instructed.
- All 11 Phases / Tasks 01–32 verified across Backend, Admin Panel, and Android applications. Ready for final push.
