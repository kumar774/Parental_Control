# Phase 3–9 Verification Evidence

Run date: 2026-11-30 (Asia/Kolkata)  
Branch: `feat/onboarding-auth-pairing`

CI verified commit sequence: #307 (89278b561465ee36237e8716689e656f622ccdcd) exposed the missing bootstrap migration ledger; #309 (6597c931bad1e16d00526e9b5532843d48c92264) verified that fix but found the preexisting UPDATE grant in 0018 guarantees caused a false partial-migration result. The CI ledger fix is in place; 0018 now checks only its new column and index, and the correction awaits another run.

## Local checks

| Check | Result | Evidence |
|---|---|---|
| Backend typecheck | PASS | `cd backend && npm run typecheck` exited 0. |
| Backend unit/mock/in-process suite | PASS, 160/160 | `phase-3-9-backend-tests.log`, `npm test`; 0 failures. |
| Database safety preflight suite | PASS, 22/22 | Same log; 0 failures. |
| Parent Android unit tests | PASS, 140/140 | Gradle XML under `Parent_app/app/build/test-results/testDebugUnitTest/`; all failure/error/skipped counts are 0. |
| Child Android unit tests | PASS, 57/57 | Gradle XML under `Child_app/app/build/test-results/testDebugUnitTest/`; all failure/error/skipped counts are 0. |
| Parent debug APK | PASS | `Parent_app/app/build/outputs/apk/debug/app-debug.apk` (`assembleDebug`). |
| Child debug APK | PASS | `Child_app/app/build/outputs/apk/debug/app-debug.apk` (`assembleDebug`). |
| Admin panel typecheck | PASS | `cd Admin_panel && npm run typecheck` exited 0. |
| Admin panel tests | PASS, 41/41 | `cd Admin_panel && npm test`; 0 failures. |
| Admin panel production build | PASS | `cd Admin_panel && npm run build` exited 0. |
| Diff whitespace check | PASS | `git diff --check`; only line-ending conversion notices. |

## Not tested in this environment

- Genuine PostgreSQL pairing, recovery, migration-upgrade, maintenance behavior, and sanitized before/after database evidence: NOT TESTED. The real-Postgres runner requires an explicit disposable loopback `DATABASE_URL`; it rejected `.env` fallback. No development database was accessed.
- Physical Android runtime and screenshots: NOT TESTED. `adb devices -l` showed no Tailscale-connected phone. APK build success is not runtime proof.
- WebAuthn restore on the actual Android Credential Manager/provider and recovery across clear-data/reinstall: NOT TESTED. Production relying-party DNS and Android signing-certificate origins must also be configured.
- GitHub Actions run #309: FAIL. Frontend CI PASS; Android CI PASS; backend typecheck and unit/mock suite PASS; genuine PostgreSQL migration preflight failed at the 0018 preexisting-grant issue. Run URL: https://github.com/kumar774/Parental_Control/actions/runs/46407416080.

## Task evidence summary

Tasks 10–20 have implementation and local regression evidence, but PostgreSQL- and device-dependent acceptance remains PARTIAL/NOT TESTED as applicable. Task 21 has restored modernized regression cases in the real-Postgres suite; those cases have not run against PostgreSQL. Task 22 has behavioral maintenance cases in the isolated E2E harness; database execution is pending. Tasks 23–24 are NOT TESTED for the reasons above. Task 25 is pending final SHA-matched CI. Task 26 has local static/type checks and component suites but awaits PostgreSQL/device compatibility evidence. Task 27 continuity files are present. Task 28 final delivery classification is in the assistant handoff after CI status is known.

## Task-by-task status (10–28)

| Task | Status | Files / implementation | Verification evidence |
|---|---|---|---|
| 10 | PARTIAL | Child restore service/routes, Android startup and storage, migrations 0017/0019 | Backend and Android suites/build pass; genuine PostgreSQL and physical Credential Manager recovery not tested. |
| 11 | PARTIAL | Enrollment routes/service | Recognition returns no tokens; unit/mocked suite passes; genuine cross-device/session PostgreSQL cases not executed. |
| 12 | PARTIAL | Enrollment and token lifecycle | Status-only/no-credential invariants in suite; real concurrency database run pending. |
| 13 | PARTIAL | Recognition endpoints/rate limiter | Minimal unauthenticated payload implemented; route/database privacy tests need real PostgreSQL execution. |
| 14 | PARTIAL | Child `MainActivity`/storage/navigation | Network/revocation/recovery states implemented; 57 Child tests pass; physical lifecycle not tested. |
| 15 | PASS | ACK manager/worker, MainActivity and storage | Child unit suite includes session-safe retry/storage coverage; 57/57 pass. |
| 16 | PARTIAL | Child consent API/storage/UI, migration 0019 | Consent sources separated and server verified; Android/backend suites pass; persistence behavior awaits PostgreSQL. |
| 17 | PARTIAL | Parent auth routes/config | OTP key separation, cutoff, atomic transaction and unit coverage included; PostgreSQL races not run. |
| 18 | PARTIAL | Enrollment retirement, migration 0018, real-PG regression cases | Session-scoped retirement and idempotence implemented; genuine DB suite not run. |
| 19 | PARTIAL | Enrollment/auth/device/admin lock ordering | Backend typecheck and 160/160 backend tests pass; multi-connection PostgreSQL race proof pending. |
| 20 | PARTIAL | Migration runner/tests and CI bootstrap | 2/2 tracking unit tests pass. CI run #309 confirmed the ledger fix and found a shared grant incorrectly counted as 0018-specific state; its guarantee was narrowed and awaits rerun. |
| 21 | PARTIAL | Real-Postgres pairing/consent tests | Modern cases added for consent, ownership, recovery, ACK and unpair races; suite not run against PostgreSQL. |
| 22 | PARTIAL | E2E maintenance behavior/harness | Required behavioral cases added; disposable database unavailable, so none are claimed as runtime passes. |
| 23 | NOT TESTED | Isolated E2E harness | `real-postgres-preflight.log` proves runner stopped before database access because explicit `DATABASE_URL` was missing. |
| 24 | NOT TESTED | Parent/Child debug APKs | APK builds pass; no phone in `adb devices -l`, so no installation, runtime flow, or screenshots. |
| 25 | PARTIAL | Branch `feat/onboarding-auth-pairing` | Commit 6597c931bad1e16d00526e9b5532843d48c92264 pushed; run #309 has Frontend and Android PASS, backend PostgreSQL preflight FAIL. Latest migration guarantee correction awaits push and SHA-matched CI rerun. |
| 26 | PARTIAL | Cross-component code and configuration | Backend/Admin typecheck, unit suites, and builds pass; PostgreSQL and physical compatibility evidence pending. |
| 27 | PASS | Four root continuity documents | `PROJECT_CONTEXT.md`, `CURRENT_STATUS.md`, `PENDING_ISSUES.md`, `DEVELOPMENT_HISTORY.md` created. |
| 28 | PARTIAL | This evidence report | Task-by-task statuses and test evidence documented; final SHA, CI URL, and device/DB evidence remain pending. |

## Security interpretation of Task 10

Exact Android ID, brand, and model checks confirm consistency with the stored row. Those identifiers are not secret cryptographic proof, so they are not used alone to issue bearer tokens. Existing-device restore uses the Android discoverable restore credential and server-side WebAuthn verification; normal successful recovery has no parent approval or pairing-code step. Missing proof fails closed. Successful restore returns the original device row and routes to the existing permission-check/setup screen after authoritative consent validation.
