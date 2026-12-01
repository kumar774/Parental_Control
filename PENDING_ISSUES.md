# Pending Issues and Resolution Status

Last updated: 2026-12-01 (Asia/Kolkata)

## 1. Resolved Issues

1. **Unwanted Recovery-Code System Removed**: Removed Parent recovery-code generation UI/API, Child `DeviceRecoveryScreen` / `recoverDevice()`, backend recovery-code endpoints, `recentRecoveryResponses` cache, and `0021_child_device_recovery_tokens.sql`.
2. **Migration `0021` & Constraint Verification Fixed**: Replaced with `0021_pairing_session_qr_claim.sql` (`pairing_sessions.qr_claim_hash`) and added `pg_get_constraintdef` verification in `migrate.ts`.
3. **Child Startup Classification Simplified**: Replaced `RevokedOrSuspended`/`RecoveryRequired` with authoritative `Connected`, `NewDevice`, `UnboundDevice`, `IncompleteEnrollment`, `ParentInactive`, `NetworkFailure`, and `InvalidResponse` states.
4. **QR Pairing Persistence & Expiry**: Stored `qrClaimHash` on `pairing_sessions` in PostgreSQL; coordinated QR expiry rotation and QR/manual concurrency in `ConnectToParentScreen.kt`.
5. **Parent Auth Security Gates**: Centralized startup validation for previous keys in `env.ts`; enforced `PARENT_AUTH_RETENTION_POLICY_APPROVED === 'true'` in production regardless of `ALLOW_UNSAFE_*` flags.

## 2. Remaining Verification / Limitations

1. **Unauthenticated Post-Clear-Data Limitation (Android Security Boundary)**: When Clear Data or uninstall/reinstall removes all local trusted credentials on the Child device, the Child recognizes the existing association and navigates directly to the Permission Check Page (`InitialSetupScreen`) without entering ordinary pairing, but remains unauthenticated (`!storage.isPaired()`) and does not activate protected backend operations without valid credentials.
2. **GitHub Actions CI (`test:real-pg`)**: Pending remote CI execution on the new consolidated commit.
3. **Pull Request #11**: Remains open and unmerged as instructed.
