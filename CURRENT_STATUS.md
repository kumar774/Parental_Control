# Current status and verification ledger

Baseline: `62d061c834bfc9d488bf5923028eaa926ae45310` — PR #11, feat/onboarding-auth-pairing.

The baseline remote run 46598477158 passed 169 unit and 22 database safety tests, and 196/197 real PostgreSQL tests. Test 10b failed on immediate post-unbind state (HTTP 200 before transaction commit). Android and Admin CI passed.

This correction addresses the transaction response boundary, association navigation, QR and manual enrollment delivery, stale refresh-token handling, Admin revocation UI/audit and Parent dashboard priority. No new tables, recovery screens, recovery APIs or generic startup polling. Existing permanent binding code and approved screen layout preserved.

**Verification: PENDING CI.** Regression tests were added/updated, not executed locally in this GitHub-only environment. Do not mark the branch ready to merge until the exact commit passes CI and actual physical QR/manual pairing, Clear Data, reinstall, unbind and Admin revoke are demonstrated.

**Known blocker:** Android recognition is not authentication. If all trusted credentials disappear, the existing Permission Check Page may be displayed, but protected backend functions cannot be authenticated without trusted proof. Owner rejects recovery codes, Parent recovery actions and new recovery mechanisms. Do not bypass authentication or claim full recovery.

## Physical-phone runtime follow-up

Parent Dashboard decouples authenticated device listing from optional onboarding metadata; unknown consent remains false. Device-list errors use theme-aware text, sanitized HTTP status and sign-out. Child missing-credential UI explains the existing guardian-authorized remove/re-pair path, and changed incomplete/inactive association states return through the centralized startup router. This does not restore erased credentials. No new database structure or authentication bypass. Added navigation regression tests; build/CI and physical tests are pending. Actual local API error, database state, credential-loss restoration, suspension/reactivation and security boundary tests remain unverified.
