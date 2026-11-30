# Current Status

Last updated: 2026-11-30 (Asia/Kolkata)

## Task 10 recovery decision

The Child app attempts Android restore-credential recovery at startup when the backend recognizes an existing association and local credentials are absent. Successful cryptographic proof restores credentials for the original device association, validates the stored parent and child consent, and routes to `InitialSetupScreen` (the existing Permission Check Page). Android ID, brand, and model must match the recorded device metadata exactly. Those identifiers alone do not authorize token issuance. If no restore credential is available, the app fails closed and shows a recovery-required message; it does not ask for a pairing code or silently mint credentials.

## Verification performed in this continuation

- Backend `npm run typecheck`: PASS.
- Backend `npm test`: PASS, 160/160; safety preflight PASS, 22/22.
- Parent `gradlew testDebugUnitTest assembleDebug`: PASS.
- Child `gradlew testDebugUnitTest assembleDebug`: PASS.
- Admin panel typecheck, tests (41/41), and production build: PASS.
- `git diff --check`: PASS (Git emitted only CRLF conversion notices).
- Physical Android runtime: NOT TESTED; Tailscale ADB reported no connected devices.
- Real PostgreSQL integration/E2E: NOT TESTED; no explicit isolated `DATABASE_URL` was configured. The harness refused `.env` fallback, and no development database was accessed.
- Current branch: `feat/onboarding-auth-pairing`.
- Pushed branch head before CI workflow fix: `89278b561465ee36237e8716689e656f622ccdcd`.
- GitHub Actions run #307: Frontend CI PASS; Backend CI FAIL at fresh PostgreSQL migration preflight because the CI job manually applied migrations 0000–0016 without recording them in `schema_migrations`, so migration 0004's retired index was misdiagnosed as partial drift. Android CI PASS; backend typecheck and unit/mock suite PASS.
- Ledger correction is pushed as 6597c931bad1e16d00526e9b5532843d48c92264. Run #309 passed Frontend and Android and backend unit/mock checks, then failed at migration 0018 because a preexisting UPDATE grant was counted as a partially applied migration. Migration 0018 now checks only its new column and index; correction awaits push and rerun.

## Change status

Implementation changes for Tasks 10–22 are present in the working tree. Final real-Postgres proof, physical phone evidence, final CI, cross-component audit, commit SHA, and push status remain pending until documented in the proof report.

- Commit b5f6708b256bd8fc4d577159b9156aac2f2d5f08 was pushed. Runs #310/#311 passed migration setup and reached genuine PostgreSQL tests; failures exposed an outdated pairing fixture token source and a known development HMAC key in the production-mode CI test. Both fixes are local and await push/re-run.

## 2026-11-30 continuation addendum
The current remote branch remains at b5f6708b256bd8fc4d577159b9156aac2f2d5f08; GitHub run #311 is the failing run for that SHA. Its backend failures were reproduced from the workflow logs. This working tree contains uncommitted fixes to migration-runner test counts and real prerequisite migration setup, the recognition-only signin fixture, invalid/replayed OTP expected status, and the CI limiter test key. Backend `npm run typecheck` and esbuild transpilation of all four edited real-Postgres test files pass; these do not count as genuine PostgreSQL runtime proof.