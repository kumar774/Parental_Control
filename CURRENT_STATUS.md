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
