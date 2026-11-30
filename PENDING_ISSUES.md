# Pending Issues and Required Evidence

- Provide a reachable physical Android phone over Tailscale wireless ADB to install and exercise Parent and Child debug APKs; save safe in-app screenshots and logs under `Project Work Proof/`.
- Provide an explicit loopback PostgreSQL URL for an isolated disposable test database (not the development or production database) to run real-Postgres suites, E2E maintenance behavior, and sanitized before/after evidence.
- Configure the deployed Child restore relying party domain and Android Digital Asset Links origins. Production startup validates these values; no production credentials belong in this repository.
- Run and confirm all GitHub Actions jobs for the final pushed commit. No final commit SHA or run URL is asserted here.
- Owner approval remains pending for retention policy: child refresh tokens 30 days; verification OTP records 48 hours.
- Physical recovery after app data clear/reinstall and restoration credential availability across the user's Android backup/provider need runtime confirmation. Identifier-only token restoration is intentionally rejected because Android ID and model strings are not cryptographic proof of device possession.
