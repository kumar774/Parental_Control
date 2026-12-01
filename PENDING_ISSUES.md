# Pending Issues and Resolution Status

Last updated: 2026-12-01 (Asia/Kolkata)

## 1. Resolved Automated & Architectural Issues

1. **QR Pairing Completion & 3-Second Polling Removal**: **PASS** (Backend + Child App + Parent App + unit/integration tests).
2. **Child Startup Classification & Coroutine Error Handling**: **PASS** (Network/5xx/malformed responses stay on retry screen; `CancellationException` preserved).
3. **Parent-Side Recovery Integration & Security**: **PASS** (`PairedDeviceDashboard.kt` recovery code UI, keyed HMAC-SHA256 in `parent_verification_tokens` via `0021`, canonical locking, `requestId` retry idempotency, invalidation on unpair/removal/reassignment/suspension).
4. **Migration `0020` & Parent Auth Security Gates**: **PASS** (Removed `CASCADE`, verified retired table absence in `migrate.ts`, rejected malformed previous keys, bounded legacy OTP fallback, enforced retention approval on direct production pruning calls).

## 2. Remaining Pending / Blocked Items

1. **Physical Device Acceptance Testing (Scenarios A–G on Vivo I2220)**: **BLOCKED / NOT TESTED** — Physical device `100.80.27.76:5555` is unreachable over Tailscale ADB (`10060` connection timeout).
2. **GitHub Actions CI Verification on New Commit**: **PENDING PUSH** — Will trigger automatically upon pushing to `feat/onboarding-auth-pairing` (including `npm run test:real-pg` against ephemeral PostgreSQL).
3. **Pull Request #11**: Remains open and unmerged as instructed.
