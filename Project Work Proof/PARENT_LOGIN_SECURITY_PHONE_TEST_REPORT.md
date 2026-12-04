# Physical Phone Test Report — Parent Login Security Hardening

- **Device:** Vivo `I2220` via Tailscale Wireless ADB (`100.80.27.76:5555`)
- **APK Installed:** `Parent_app/app/build/outputs/apk/debug/app-debug.apk` (`com.parentalcontrol.parent.debug`, `50,454,536` bytes)
- **Backend Target:** Local Fastify dev server (`100.86.72.5:3000` / `adb reverse tcp:3000 tcp:3000`) connected to PostgreSQL 16 (`parental_control_admin_db` with `0025_parent_login_security_hardening.sql` applied)
- **Date:** 2026-12-03

## Observed Test Results on Physical Device

| Step | Action on Phone | Phone UI Observed (`uiautomator` dump) | Backend Response & Audit Log |
|---|---|---|---|
| 1 | Fresh launch (`pm clear` + launch) | Onboarding screen -> tapped **Skip** -> `AuthMethodScreen` (`Sign in with Google`, `Sign in with Email`) | — |
| 2 | Tapped **Sign in with Email** | Bottom sheet opened (`Sign in with Email`, `Email`, `Password`, `Forgot password?`, `Sign in`) | — |
| 3 | Wrong password Attempts 1–4 (`phone-hardening-test@example.test`) | Error banner: `"Incorrect email or password."` (`Sign in` button remains enabled) | `POST /api/v1/auth/login` -> `HTTP 401` (`attemptCount: 1..4`) |
| 4 | Wrong password Attempt 5 | Error banner: `"Too many incorrect attempts. Please try again in 30 seconds."`; Sign-in button disabled (`enabled="false"`) showing live countdown `"Try again in 00:27"` | `POST /api/v1/auth/login` -> `HTTP 429`, `AUTH_SECURITY_EVENT` (`attemptCount: 5`, `cooldownCategory: "account"`, HMAC `emailHash`/`ipHash` only) |

## Evidence Artifacts Saved in `Project Work Proof/`
- `01_parent_auth_landing.png` (AuthMethodScreen screenshot)
- `02_parent_email_sheet.png` (Email Sign-In modal bottom sheet screenshot)
- `parent_login_uidump1.xml` through `parent_login_uidump6_attempt5_cooldown.xml` (UI hierarchy dumps; note Android OS `FLAG_SECURE` intentionally blocks `screencap` while password sheet is open, verified via `uiautomator` dumps + backend logs)
