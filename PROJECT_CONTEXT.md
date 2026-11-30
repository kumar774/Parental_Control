# Project Context

## Product Architecture

- `Parent_app/` and `Child_app/` are Android applications; `core/` holds shared Android modules.
- `backend/` is the Fastify/TypeScript API, Drizzle schema, and PostgreSQL migrations.
- `Admin_panel/` contains the administration web client.
- Child initial pairing uses an authenticated parent enrollment session with the canonical 9-digit permanent binding code, bound to the requesting child installation.
- Existing-device recovery preserves the original `child_devices.id`, parent ownership, child profile, and parental controls with zero duplicate device rows and zero duplicate pairing sessions:
  - **Case A (Trusted Session Proof Available):** Existing credentials or refresh tokens validate the device association, confirm active status, and restore credentials without duplicate records.
  - **Case B (Trusted Proof Unavailable - Post Clear Data / Reinstall):** Hardware identification recognizes the existing association, transitions to a dedicated recovery state, and requires authenticated parent recovery authorization (short-lived, single-use, replay-resistant) to reissue credentials for the exact same `child_devices.id`.
  - Obsolete WebAuthn/passkey restore dependencies and challenge tables have been removed and retired.
- Child policy consent is recorded separately from parent supervision consent. A successful restore preserves the same child-device row and verified consent.

## Local Rules

Use only the user's physical phone (Vivo I2220) over Tailscale ADB (`100.80.27.76:5555`) for Android runtime testing. Never use an emulator. Use isolated disposable PostgreSQL databases for integration and safety tests; never run destructive suites against `parental_control_admin_db`. Keep evidence sanitized and within the app.

## Current Task Scope

Final pending fixes across 11 Phases (Tasks 01–32):
- Phase 1: Documentation reconciliation (Task 01).
- Phase 2: Actual Child recovery implementation (Tasks 02–04).
- Phase 3: Obsolete WebAuthn database structure retirement (Tasks 05–07).
- Phase 4: Initial pairing security & idempotent retry (Tasks 08–10).
- Phase 5: Child startup network error handling & unbind eligibility (Tasks 11–12).
- Phase 6: Session ACK, enrollment retirement & consent lifecycle (Tasks 13–15).
- Phase 7: Resolve all four genuine PostgreSQL integration test failures (Tasks 16–19).
- Phase 8: Parent auth transitions & retention approval gate (Tasks 20–23).
- Phase 9: Migration path & cross-component integration verification (Tasks 24–26).
- Phase 10: Before/after database verification & physical Android scenarios (Tasks 27–28).
- Phase 11: Full test suite execution, independent audit & consolidated push (Tasks 29–32).
No PR is merged, approved, or closed by this work.
