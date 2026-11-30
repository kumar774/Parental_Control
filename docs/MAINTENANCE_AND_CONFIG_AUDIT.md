# Authentication Maintenance and Configuration Audit (Phase 8: Tasks 25 & 26)

## 1. Executive Summary

This document records the architectural and security audit of the authentication maintenance service (`backend/src/services/auth-maintenance.service.ts`) and environment configuration validation (`backend/src/config/env.ts` and `.env.example`), fulfilling the requirements of **TASK 25** and **TASK 26**.

---

## 2. TASK 25 — Authentication Maintenance Service Audit

### 2.1 Codebase Structure and Complexity Analysis
- **File:** `backend/src/services/auth-maintenance.service.ts`
- **Total Lines:** 1019 lines (including extensive JSDoc contracts and safety invariants).
- **Core Abstractions:**
  1. `validateSchedulerConfig`: Pure input sanitizer ensuring `intervalMs`, `batchSize`, and `maxBatches` are positive finite integers.
  2. `runBoundedPruneBatches`: Reusable bounded batch execution engine utilizing `FOR UPDATE SKIP LOCKED` and parameterized batch bounds.
  3. Table Pruners:
     - `pruneExpiredRateLimits`: Prunes elapsed windows while strictly preserving renewed/active counters.
     - `pruneExpiredRefreshTokens`: Prunes revoked tokens past the 30-day retention window while strictly shielding active credentials and rotation lineage.
     - `pruneExpiredVerificationTokens`: Prunes consumed/invalidated OTPs past the 48-hour retention window using actual lifecycle timestamps (`used_at`).
  4. `runAllAuthMaintenance`: Primary coordinator managing PostgreSQL session advisory lock (`847291`) over a dedicated connection, handling graceful shutdown, and recording granular per-table metrics.
  5. `startAuthMaintenanceScheduler`: Non-overlapping interval timer with Fastify `onClose` lifecycle integration.

### 2.2 Preservation of Required Invariants
- **Dedicated PostgreSQL Connection:** Lock acquisition uses `client = await targetPool.connect()`, ensuring advisory lock ownership is bound to a single database backend process.
- **Same-Connection Unlock & Socket Destruction Fallback:** Session unlock executes `SELECT pg_advisory_unlock(847291)` on the exact same client. If the unlock query fails or does not return `true`, `client.release(true)` destroys the physical socket, forcing the PostgreSQL server backend to release all session-level advisory locks.
- **Single-Table Fault Isolation:** If one table encounters a database error (e.g., table missing `42P01` or statement timeout `57014`), remaining tables are pruned and the report status is marked `partial`, never `success` or `no_op`.
- **Atomic Deletion Eligibility:** Deletion queries verify current timestamp conditions (`expires_at < now`, `used_at < cutoff`) at execution time inside the `DELETE` statement, preventing race conditions with concurrently refreshed tokens or renewed rate limits.
- **Overlap Prevention:** The scheduler tracks `isRunning` and skips overlapping execution if a prior maintenance run is still active.
- **Graceful Shutdown:** Respects `AbortSignal` and checks `pool.ending`/`pool.ended` before starting each batch, throwing `AuthMaintenanceShutdownError` to terminate immediately.

### 2.3 Recovery-Related Challenge Cleanup
- Per `docs/RECOVERY_ARCHITECTURE_DECISION.md`, legacy WebAuthn-based restore credential architecture has been permanently retired in favor of hardware-bound recognition and permanent family binding code re-association.
- While the table structure `child_restore_challenges` remains recorded in migration 0017 and schema for backwards compatibility, no active application runtime writes or reads to this table, and no active challenge cleanup is required.

---

## 3. TASK 26 — Configuration Hardening and Dead Secret Elimination

### 3.1 Removal of Obsolete WebAuthn Settings
- Audited `backend/src/config/env.ts`:
  - `CHILD_RESTORE_RP_ID`: **Confirmed Absent**.
  - `CHILD_RESTORE_ANDROID_ORIGINS`: **Confirmed Absent**.
- Neither variable is required or referenced anywhere in application runtime or test suites.

### 3.2 Cryptographic Secret Enforcement
All four mandatory cryptographic secrets are validated with fail-closed rules in `NODE_ENV=production`:
1. `ENCRYPTION_MASTER_KEY`: Mandatory 64-hex string (32 bytes AES-256-GCM); rejected if using `KNOWN_DEV_ENCRYPTION_KEY`.
2. `IDENTIFIER_RATE_LIMIT_KEY`: Mandatory 64-hex string (32 bytes HMAC-SHA256); rejected if using `KNOWN_DEV_RATE_LIMIT_KEY`.
3. `JWT_ACCESS_SECRET`: Mandatory string >= 32 characters; rejected if using `KNOWN_DEV_JWT_SECRET`.
4. `VERIFICATION_OTP_HMAC_KEY`: Mandatory 64-hex string; rejected if using `KNOWN_DEV_OTP_HMAC_KEY`.

### 3.3 `.env.example` and Secret Hygiene
- `backend/.env.example` contains only configuration templates with dummy development keys.
- Real secrets are strictly excluded from git tracking.
- Clear instructions are provided for generating production secrets via `openssl rand -hex 32`.
