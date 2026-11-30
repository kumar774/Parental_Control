# Project Context

## Product architecture

- `Parent_app/` and `Child_app/` are Android applications; `core/` holds shared Android modules.
- `backend/` is the Fastify/TypeScript API, Drizzle schema, and PostgreSQL migrations.
- `frontend/` contains the administration web client.
- Child pairing starts with a parent-authorized enrollment session. Device recognition does not issue credentials.
- Existing-device restore uses a discoverable Android restore credential (WebAuthn/passkey). Android ID, brand, and model are exact association checks, not the proof used to mint tokens.
- Child policy consent is recorded separately from parent supervision consent. A successful restore preserves the same child-device row and verified consent.

## Local rules

Use only the user's physical phone over Tailscale ADB for Android runtime testing. Do not use an emulator. Use isolated disposable PostgreSQL databases for destructive/E2E tests; never run them against `parental_control_admin_db`. Keep evidence sanitized and within the app.

## Current task scope

This continuation covers the attached remaining Tasks 10–28. See `CURRENT_STATUS.md` for evidence and `PENDING_ISSUES.md` for unverified requirements. No PR is merged, approved, or closed by this work.
