# Current status and verification ledger

Baseline: `62d061c834bfc9d488bf5923028eaa926ae45310` — PR #11, feat/onboarding-auth-pairing.

The baseline remote run 46598477158 passed 169 unit and 22 database safety tests, and 196/197 real PostgreSQL tests. Test 10b failed on immediate post-unbind state (HTTP 200 before transaction commit). Android and Admin CI passed.

This correction addresses the transaction response boundary, association navigation, QR and manual enrollment delivery, stale refresh-token handling, Admin revocation UI/audit and Parent dashboard priority. No new tables, recovery screens, recovery APIs or generic startup polling. Existing permanent binding code and approved screen layout preserved.

**Verification: PENDING CI.** Regression tests were added/updated, not executed locally in this GitHub-only environment. Do not mark the branch ready to merge until the exact commit passes CI and actual physical QR/manual pairing, Clear Data, reinstall, unbind and Admin revoke are demonstrated.

**Known blocker:** Android recognition is not authentication. If all trusted credentials disappear, the existing Permission Check Page may be displayed, but protected backend functions cannot be authenticated without trusted proof. Owner rejects recovery codes, Parent recovery actions and new recovery mechanisms. Do not bypass authentication or claim full recovery.

## Physical-phone runtime follow-up

Parent Dashboard decouples authenticated device listing from optional onboarding metadata; unknown consent remains false. Device-list errors use theme-aware text, sanitized HTTP status and sign-out. Child missing-credential UI explains the existing guardian-authorized remove/re-pair path, and changed incomplete/inactive association states return through the centralized startup router. This does not restore erased credentials. No new database structure or authentication bypass. Added navigation regression tests; build/CI and physical tests are pending. Actual local API error, database state, credential-loss restoration, suspension/reactivation and security boundary tests remain unverified.

## Runtime follow-up: QR claim schema and Dashboard-first routing

Physical phone reported PostgreSQL undefined-column qr_claim_hash. Existing migration 0021 adds it; do not remove it, recreate the database, or grant DDL to the runtime role. Run the existing migration runner with the authorized migration connection against the intended database. If 0021 is recorded but its column is absent, the explicit opt-in `npm run db:migrate -- --repair-missing-qr-claim-column` repairs only that additive column; other drift fails closed. Backend checks the column before startup and pairing routes hide internal DB errors. Parent Dashboard shows acknowledged devices before optional onboarding metadata, including unfinished profiles. Full trusted credential loss still requires guardian-authorized re-enrollment; no Android-ID-only authentication or full parent-email disclosure. CI and actual local DB/phone verification pending.

CI follow-up: the first version failed backend TypeScript checking on a possibly undefined migration guarantee and unsupported pg QueryConfig query_timeout. Both were corrected; startup probe uses a read-only transaction with a server-side local statement timeout. The original QR claim column was introduced by 73328c76e6a126f46bf2d8c6e58112c63fb83241, not by the previously physically verified e69a6ada phase. Its continued necessity versus a schema-neutral alternative remains an architectural review item. No local migration was executed. New CI result pending.

## 2026-12-03 — Parent Login Security Completion (Atomic Installation Binding, Lifecycle Leases, CGNAT & 0027 Upgrade)

- **Permanent Architecture Rules**: Zero new database tables, zero new columns, zero unnecessary files or duplicate services (`login-security.service.ts` + `auth-maintenance.service.ts` separation preserved).
- **Authoritative Concurrent Installation Binding**: `verifyInstallationEcdsaProof()` in `login-security.service.ts` now performs an authoritative `SELECT binding_fingerprint, record_type, expires_at FROM parent_rate_limits WHERE "key" = $1 FOR UPDATE` re-read across all binding paths and uses `RollbackProofError` so any conflicting binding or replay rejection rolls back all binding mutations inside the transaction.
- **Full-Lifecycle Processing Capacity & CGNAT Protection**:
  - `acquireLoginProcessingSlot()` (`128` per backend instance) and `acquireChallengeProcessingSlot()` (`200` per backend instance) are held for the complete `POST /login` and `POST /challenge` lifecycles via route-level `try/finally` (not released on client disconnect while work is pending, validated via `parseBoundedPositiveInt`).
  - `parentChallengeRateLimiter` (`600/60s` emergency network ceiling) + per-installation `checkChallengeIssuanceAdmission()` (`15/60s`); `parentRefreshRateLimiter` (`1200/60s` emergency network ceiling) + per-`sessionFamilyId` `checkRefreshSessionLimit()` (`30/60s`) + `recordInvalidRefreshAttempt()` (`60/60s` network throttle without per-token DB rows); `InstallationCapacityExceededError` returns `503 INSTALLATION_BINDING_CAPACITY_EXCEEDED` instead of invalid-signature.
- **0027 Historical Upgrade Compatibility**: `migrate.ts` deduplicates multi-HMAC `parent_login_security_states` rows per `parent_id` inside the `0027` transaction before `INSERT ... ON CONFLICT DO UPDATE`, preserving max failure counts, active cooldowns, and durable `users.password_login_locked_at` locks.
- **Verification**: `backend` `typecheck` (0 errors), `npm test` (`194/194` + `22/22` preflight), `parent-auth-real-pg.test.ts` (`29/29` on PG 16, including 100-request concurrency `4`x401/`96`x429/`0`x500/`0` leaked slots, concurrent first-time binding races, and CGNAT >60 challenge & >120 refresh), `migration-runner.test.ts` Test 9 (`0026`→`0027` duplicate `parent_id`), `Admin_panel` `npm run build`, `Parent_app` `testDebugUnitTest assembleDebug`, `Child_app` `testDebugUnitTest`. Vivo `I2220` (`100.80.27.76:5555`) was offline/locked during this run (`adb.exe: device offline`). Pushing to `feat/onboarding-auth-pairing` for CI verification.
