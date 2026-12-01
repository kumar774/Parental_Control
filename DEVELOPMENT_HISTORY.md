# Development History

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
