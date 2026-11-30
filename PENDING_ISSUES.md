# Pending Issues and Required Evidence

- Provide a reachable physical Android phone over Tailscale wireless ADB to install and exercise Parent and Child debug APKs; save safe in-app screenshots and logs under `Project Work Proof/`.
- Provide an explicit loopback PostgreSQL URL for an isolated disposable test database (not the development or production database) to run real-Postgres suites, E2E maintenance behavior, and sanitized before/after evidence.
- Configure the deployed Child restore relying party domain and Android Digital Asset Links origins. Production startup validates these values; no production credentials belong in this repository.
- Re-run GitHub Actions after the PostgreSQL fixture and test-key corrections and confirm all jobs pass on the final pushed SHA. Runs #310/#311 executed the genuine PostgreSQL suite and exposed both issues documented in `CURRENT_STATUS.md`.
- Owner approval remains pending for retention policy: child refresh tokens 30 days; verification OTP records 48 hours.
- Physical recovery after app data clear/reinstall and restoration credential availability across the user's Android backup/provider need runtime confirmation. Identifier-only token restoration is intentionally rejected because Android ID and model strings are not cryptographic proof of device possession.
- Current continuation checkpoint (2026-11-30): remote and local HEAD are both b5f6708b256bd8fc4d577159b9156aac2f2d5f08; #311 is failed on that SHA. Corrections are uncommitted and backend typecheck/transpilation pass, but genuine PostgreSQL runtime and rerun CI remain pending.