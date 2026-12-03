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
- Documented `0027` upgrade edge case: if a pre-`0027` database has multiple `parent_login_security_states` rows sharing the same non-null `parent_id` (from prior HMAC rotation), `0027`'s ungrouped `INSERT ... ON CONFLICT DO UPDATE` would fail without pre-deduplication (`0027` was not silently modified per applied-migration policy).
- Documented privacy limitation: real-account permanent locks in `users` persist until authorized recovery, whereas unknown-email terminal-equivalent restrictions expire after 7 days (`NONEXISTENT_TERMINAL_RETENTION_MS`), creating residual long-term distinguishability.
- Physical Vivo `I2220` interactive UI scenarios (screen was locked during the latest automated UI dump) beyond initial APK install/launch and live API checks remain pending interactive unlock on-device.
