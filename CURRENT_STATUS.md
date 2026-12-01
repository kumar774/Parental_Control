# Current Status & Task Ledger

Last updated: 2026-12-01 (Asia/Kolkata)
Current Branch: `feat/onboarding-auth-pairing`
Base Review Commit: `af9521bec4dd3bcd92e18ab352456df6d4834422`

---

## 1. Status Summary

| Component / Area | Status | Notes |
|---|---|---|
| **Backend Typecheck & Unit/Mock Suite** | **PASS** | `tsc --noEmit`: 0 errors; `npm test`: **169/169 PASS** + **22/22** safety preflight PASS |
| **Admin Panel Typecheck & Tests** | **PASS** | `tsc --noEmit`: 0 errors; `npm test`: **41/41 PASS** |
| **Child App Build & Unit Tests** | **PASS** | `testDebugUnitTest` & `compileDebugKotlin` **BUILD SUCCESSFUL** (includes `ChildStartupAndQrTest`) |
| **Parent App Build & Unit Tests** | **PASS** | `testDebugUnitTest` & `compileDebugKotlin` **BUILD SUCCESSFUL** (includes `DevicePairingRecoveryContractTest`) |
| **Independent Subagent Audit** | **PASS** | Verified by independent subagent (`358f003e-f30a-4993-83fe-8f8dcb924de8`) |
| **Real PostgreSQL CI Suite (`test:real-pg`)** | **PENDING CI** | Strict `tsc --noEmit` 0 errors; runs in GitHub Actions against ephemeral PostgreSQL |
| **Physical Device Scenarios A–G (Vivo I2220)** | **BLOCKED / NOT TESTED** | `100.80.27.76:5555` unreachable over Tailscale ADB (`10060` timeout) |

---

## 2. Implemented & Verified Corrections

- **Child Startup & Polling Removal (`MainActivity.kt`, `ConnectToParentScreen.kt`, `ChildRestClient.kt`)**:
  - Removed continuous 3-second `restoreBinding()` polling from `ConnectToParentScreen.kt`.
  - Consolidated Child startup into `classifyStartupDevice` (`NewDevice`, `UnboundDevice`, `IncompleteEnrollment`, `RecoveryRequired`, `RevokedOrSuspended`, `NetworkFailure`, `InvalidResponse`).
  - Failed or malformed backend responses now always show `StartupRetryScreen` (even after Clear Data) rather than routing to onboarding.
  - Added structured `try/catch/finally` with `CancellationException` rethrow in `DeviceRecoveryScreen`.
- **End-to-End QR Pairing (`enrollment.service.ts`, `child.routes.ts`, `device.routes.ts`, `DevicePairingScreen.kt`)**:
  - Child QR embeds an ephemeral installation-bound `claimToken`; Parent scans and sends it via `bindHardwareDevice`.
  - Child listens via bounded event-driven `POST /api/v1/child/qr-claim/wait` and claims credentials via `POST /api/v1/child/qr-claim`, followed by `/setup/ack` and direct navigation to `InitialSetupScreen` without requiring manual 9-digit entry.
- **Complete Recovery Architecture (`device.routes.ts`, `child.routes.ts`, `dashboard.routes.ts`, `FastifyRestClient.kt`, `PairedDeviceDashboard.kt`)**:
  - Added Parent-side recovery code generation (`FastifyRestClient.generateRecoveryCode` + `PairedDeviceDashboard.kt` device picker action + modal).
  - Migrated recovery tokens out of `parent_rate_limits` into `parent_verification_tokens` (`0021_child_device_recovery_tokens.sql`, `type = 'child_device_recovery'`) using keyed HMAC-SHA256 (`hashRecoveryCode`).
  - Enforced canonical lock order (`parentUsers -> childDevices -> parentVerificationTokens`), `requestId` lost-response retry idempotency, and invalidation on unpair, device removal, cross-family reassignment, and parent suspension.
- **Database & Parent Auth Security (`0020`, `0021`, `migrate.ts`, `parent-rate-limiter.ts`, `auth.routes.ts`, `auth-maintenance.service.ts`)**:
  - Removed `CASCADE` from `0020_retire_webauthn_recovery_tables.sql` and verified retired table absence in `migrate.ts`.
  - Rejected malformed `IDENTIFIER_RATE_LIMIT_PREVIOUS_KEY` and `VERIFICATION_OTP_PREVIOUS_KEY`.
  - Bounded legacy application-secret HMAC OTP fallback by `LEGACY_OTP_SHA256_CUTOFF`.
  - Enforced `PARENT_AUTH_RETENTION_POLICY_APPROVED === 'true'` in direct production calls to `pruneExpiredRefreshTokens` and `pruneExpiredVerificationTokens`.
