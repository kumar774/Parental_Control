# Project Context

## Product Architecture

- `Parent_app/` and `Child_app/` are Android applications; `Parent_app/core/` holds shared Android modules.
- `backend/` is the Fastify/TypeScript API, Drizzle schema, and PostgreSQL migrations.
- `Admin_panel/` contains the administration web client.
- **Parent App Startup**: After authentication, fetches connected Child devices. If connected devices exist, navigates directly to the Parent Dashboard without creating unnecessary pairing sessions or codes. Only explicit `Add Device` opens the pairing screen.
- **Child App Startup**: Performs a single centralized association classification during splash (`classifyStartupDevice`):
  - **Connected**: Navigates directly to the existing Permission Check Page (`InitialSetupScreen`). When trusted credentials are missing (e.g., after Clear Data or reinstall), keeps the association intact and out of ordinary pairing without fabricating backend authentication.
  - **New Device / Explicitly Unbound**: Follows the original onboarding/consent flow and opens the pairing screen (QR code + 9-digit binding-code input).
  - **Incomplete Enrollment**: Resumes/completes the existing enrollment without creating duplicate device rows.
  - **Parent Account Inactive**: Preserves the association and restricts protected operations without auto-unbinding.
  - **Backend Unavailable / Invalid Response**: Shows `StartupRetryScreen` without assuming the device is new or unbound.
- **QR & Manual Pairing**: Both QR pairing (using `pairing_sessions.qr_claim_hash` + `POST /api/v1/child/qr-claim/wait` + `POST /api/v1/child/qr-claim`, where `Child_app` generates and displays the QR code via `QrCodeGenerator` / ZXing and `Parent_app` scans it) and 9-digit manual code pairing share the same authoritative enrollment lifecycle and `/api/v1/child/setup/ack` completion.
- Enrollment credentials are delivered only for the current authorized enrollment. Manual enrollment requires an existing Parent-initiated session; the existing permanent code UI remains unchanged. Temporary delivery capabilities are scoped to the session, and only digests are persisted in the database. No recovery-code mechanism or new database structure is introduced.
- Obsolete WebAuthn restore tables (`child_device_restore_credentials`, `child_restore_challenges`) are retired via migration `0020`.
- Child policy consent is recorded separately from parent supervision consent (`child_device_consents`).
- **Child Basic Setup & Permission Sync (`0029_child_setup_and_permissions.sql`)**: Server-authoritative Child basic setup completion (`child_devices.basic_setup_completed`, `basic_setup_completed_at`, `POST /api/v1/child/setup/complete`) is decoupled from both enrollment ACK (`/child/setup/ack`) and permission skip history. Android remains the source of truth for actual permission grants (`PermissionManager.kt` + `DeviceCompatibilityProfile` across API 26–37), while `POST /api/v1/child/permissions` uses server-managed `permission_status_snapshot.revision` optimistic concurrency (`expectedRevision`) to record association-scoped skip history and change-detected permission snapshots (`permission_status_snapshot`, `permission_reported_at`). `POST_NOTIFICATIONS` is managed independently of Basic Permissions via `ChildHomeScreen` (`ACTION_APP_NOTIFICATION_SETTINGS`), `USAGE_ACCESS` (`PACKAGE_USAGE_STATS`) is integrated into `"Usage Limits"` alongside `ACCESSIBILITY` and `OVERLAY`, and OEM Auto-Start restricts `NOT_APPLICABLE` to `STANDARD_ANDROID_OEMS` (`google`) while treating unresolved OEM/unknown-manufacturer states as `AutoStartStatus.UNKNOWN` (non-blocking in onboarding, informational in Dashboard Basic Permissions and `ChildHomeScreen`, and distinct from `VERIFIED_DISABLED`).

## Local Rules

Use only the user's physical phone (Vivo I2220) over Tailscale ADB (`100.80.27.76:5555`) for Android runtime testing. Never use an emulator. Use isolated disposable PostgreSQL databases for integration and safety tests; never run destructive suites against `parental_control_admin_db`. Never merge, close, or approve PR #11 or PR #10.
