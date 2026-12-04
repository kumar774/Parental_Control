# Pending issues

- Verify exact final SHA in GitHub Actions; baseline had one real PostgreSQL failure in cross-family reassignment following unbind. The immediate database assertion remains unchanged.
- Verify physical Android QR and manual enrollment, existing-device startup, Clear Data/reinstall, and authorized unbind/revoke with before/after synthetic database records. No physical or persistent database access in the direct GitHub correction environment.
- Full authenticated restoration after complete trusted-credential loss remains blocked under the owner's constraints. Recognition and routing are separate from authentication. Do not add recovery codes, Parent recovery UI, or identifier-only authentication.
- Parent suspension intentionally revokes Child credentials under the existing security policy. Reactivation must not imply fresh pairing or silently restore revoked credentials. Review this policy separately if the owner approves a different lifecycle.
- Verify historical migration 0021 was never applied with the retired recovery-token schema in any persistent environment, and verify local database role privileges were not unintentionally changed by earlier testing.
- Verify rolling key rotation, consent history and all enrollment concurrency cases. Do not weaken retention approval or remove the three approved Parent authentication tables.
- PR #11 remains open and unmerged; no force push.
- Play Integrity hardware attestation & full MFA/passkeys for Parent high-risk logins remain deployment-dependent enhancements (currently gated via ECDSA P-256 installation proof pinning & `429 CHALLENGE_REQUIRED`).
- Legacy pre-`0026` Parent access tokens without a `sid` claim expire naturally within 15 minutes; all newly issued tokens carry `sid` and enforce immediate revocation.
- Documented privacy limitation: real-account permanent locks in `users` persist until authorized recovery, whereas unknown-email terminal-equivalent restrictions expire after 7 days (`NONEXISTENT_TERMINAL_RETENTION_MS`), creating residual long-term distinguishability.
- Process-local capacity limits (`LOGIN_ADMISSION_GLOBAL_INFLIGHT_MAX = 128`, `CHALLENGE_GLOBAL_INFLIGHT_MAX = 200`) are per-backend-instance controls; deployment-wide distributed throttling and TLS/WAF/Play Integrity remain external production infrastructure items.
- Physical Vivo `I2220` (`100.80.27.76:5555`) interactive UI scenarios (1–17 and Forgot Password end-to-end device checks) remain pending device reconnection/unlock (`adb.exe devices` returned no attached devices during latest run).
- In-process bounded SMTP dispatch (`dispatchPasswordResetBounded` in `auth.routes.ts`) decouples HTTP 200 latency from SMTP while remaining process-local; a sudden Node.js crash between transaction commit and SMTP completion drops that email until the user requests resend after cooldown (a durable DB outbox would require an approved queue design).
