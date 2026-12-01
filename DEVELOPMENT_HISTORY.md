# Development History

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
