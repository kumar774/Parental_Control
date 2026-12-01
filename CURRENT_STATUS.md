# Current Status & Task Ledger

Last updated: 2026-12-01 (Asia/Kolkata)
Current Branch: `feat/onboarding-auth-pairing`
Baseline Commit: `73328c76e6a126f46bf2d8c6e58112c63fb83241`

---

## 1. Verification Status

| Component / Area | Status | Notes |
|---|---|---|
| **Backend Typecheck & Unit/Mock Suite** | **PASS** | `tsc --noEmit`: 0 errors; `npm test`: **169/169 PASS** + **22/22** safety preflight PASS |
| **Admin Panel Typecheck, Tests & Build** | **PASS** | `tsc --noEmit`: 0 errors; `npm test`: **41/41 PASS**; `vite build`: PASS |
| **Child App Build & Unit Tests** | **PASS** | `testDebugUnitTest` & `assembleDebug`: **BUILD SUCCESSFUL** |
| **Parent App Build & Unit Tests** | **PASS** | `testDebugUnitTest` & `assembleDebug`: **BUILD SUCCESSFUL** |
| **Real PostgreSQL CI Suite (`test:real-pg`)** | **PENDING CI** | Migration runner `0000..0021` (22/22) applied cleanly on `auth001_local_disposable_test`; Test 11 updated to `state: 'connected'`. Full 13-suite run executes in GitHub Actions on push (local PG `parental_admin` superuser role hits `0001` grant check when re-invoked per suite). |
| **Physical Device APKs & Install** | **PASS** | Both `com.parentalcontrol.child.debug` & `com.parentalcontrol.parent.debug` built, installed, and launched on `100.80.27.76:5555` |
