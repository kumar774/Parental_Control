# Architecture Decision Record: Child Device Recognition & Association Lifecycle

**Status:** Superseded (Case B `recovery_required` / Parent PIN / Recovery Code proposals rejected by owner; replaced by recognition-only `state: "connected"` + Permission Check Page routing)  
**Author:** Engineering Team  
**Date:** 2026-12-01  
**Target:** PR #11 (`feat/onboarding-auth-pairing`)

---

## 1. Context & Motivation

In previous iterations, Android Credential Manager Restore Credentials (WebAuthn/passkey via `@simplewebauthn/server`) was introduced to achieve automatic child device recovery after Clear Data or app reinstall.

However, an independent architectural and security audit revealed critical flaws:
1. **Unreliable Local Survival:** Android Clear Data or app uninstallation purges local keystores, app data, and private cryptographic key material on child devices lacking an authenticated user passkey provider.
2. **Brittle Implementation:** Required fragile WebAuthn challenge tables (`child_device_restore_credentials`, `child_restore_challenges`), heavy third-party server dependencies (`@simplewebauthn/server`), and complex Android Credential Manager dependencies.
3. **Severe Logic Regression:** Device matching logic was tied to the child's editable profile name (`device.childName === brand + ' ' + model`), which permanently broke recovery whenever a parent renamed their child's device profile.
4. **Infinite Pairing Loop:** Failure during recovery routed the child app to `RepairRequiredScreen` with a "Pair Again" button. Entering the permanent family code caused `activateByChildCdkey` to unconditionally reject the request with `409 DEVICE_ALREADY_ENROLLED`, creating a dead-end loop.

---

## 2. Core Security & Privacy Invariants

- **Invariant 1 (Recognition vs Authentication):**  
  `Settings.Secure.ANDROID_ID`, hardware brand, model, and installation ID are **recognition metadata**, NOT cryptographic proof of device possession.  
  *Never issue replacement access or refresh tokens solely because hardware metadata matches an existing database record.*

- **Invariant 2 (Permanent Association Integrity):**  
  Once a child device is paired with a parent account, that association remains authoritative until an explicit, authenticated parent unbind or removal occurs.  
  Events such as app restart, phone reboot, temporary network failure, backend restart, local credential loss, app update, or child profile rename **must NEVER create a new device row, a new pairing association, or a new permanent binding code**.

- **Invariant 3 (Permission Check Page Routing):**  
  Successful recovery must route directly to the existing `InitialSetupScreen` (Permission Check Page) after verifying legitimate existing consent, never into fresh onboarding.

---

## 3. Two-Tier Recovery Architecture

```mermaid
flowchart TD
    Start[Child App Startup] --> CheckCreds{Local Session Credential Present?}
    CheckCreds -- Yes --> ValidateActive[Case A: Validate Session with Backend]
    ValidateActive -- Valid --> PermissionPage[InitialSetupScreen: Permission Check Page]
    ValidateActive -- Revoked/Unpaired --> UnboundScreen[RevokedAssociationScreen: Unbound State]
    
    CheckCreds -- No --> ReconQuery[Query Backend Recognition /device/restore-binding]
    ReconQuery --> ReconResult{Backend Recognition Result}
    
    ReconResult -- Genuinely New Device --> OnboardingFlow[New Device: Permanent Code Pairing]
    ReconResult -- Device Unpaired --> UnboundEligible[Eligible for Fresh Enrollment]
    ReconResult -- Recognized Active Association --> CaseB[Case B: Recovery Required State]
    
    CaseB --> RecoveryScreen[Child App: Device Recovery Screen]
    RecoveryScreen --> ParentAuth[Parent Authorizes Recovery via Parent PIN or Parent App Approval]
    ParentAuth --> MintTokens[Backend Mints New Tokens for SAME deviceId]
    MintTokens --> PermissionPage
```

### Case A — Trusted Session Proof Available (Normal Restarts, Network Blips, Sleep/Wake)
- **Conditions:** Local credentials / session token intact.
- **Protocol:**
  1. Child app calls `/systems/active` with its bearer access or refresh token.
  2. Backend verifies token authenticity against `child_device_tokens`.
  3. Backend confirms `is_unpaired = false` on `child_devices`.
  4. Response confirms active status.
  5. Navigation routes directly to `InitialSetupScreen` (Permission Check Page).
- **Database mutations:** Zero. No new rows in `child_devices`, `pairing_sessions`, or `child_device_tokens`.

### Case B — Trusted Proof Unavailable (Post-Clear Data, Reinstall, or Keystore Wipe) [SUPERSEDED]
> **Owner Decision (2026-12-01):** The proposed `recovery_required` state, `DeviceRecoveryScreen`, Parent PIN-on-Child-device, and one-time recovery-code workflows below were **rejected and removed**.
>
> **Approved Behavior:**
> 1. Child app calls `/api/v1/child/device/restore-binding` or `/api/v1/child/device-users/signin` during splash.
> 2. Backend returns `state: "connected"` (with `IsGuardBind: true`, zero tokens minted, zero sensitive family data exposed).
> 3. Child app navigates directly to `InitialSetupScreen` (Permission Check Page) without entering ordinary pairing and without fabricating backend authentication (`!storage.isPaired()`).
> 4. Protected operations remain paused when local credentials are missing; no recovery-code UI or recovery endpoints exist.

*(Historical rejected proposal retained for audit traceability only:)*
- **Conditions:** Local credentials are completely absent, but device hardware ID matches an active `child_devices` row (`is_unpaired = false`).
- **Protocol:**
  1. Child app calls `/device/restore-binding` with hardware metadata.
  2. Backend identifies existing device and parent association.
  3. Backend previously proposed returning:
     ```json
     {
       "restored": false,
       "state": "recovery_required",
       "recoveryRequired": true,
       "deviceId": "sanitized_opaque_ref"
     }
     ```
     *(Zero tokens minted; zero sensitive family data exposed).*
  4. Child app shows **"Device Recovery Required"** UI (NOT "Pair Again", NOT asking for permanent binding code).
  5. **Parent Authorization:** Parent provides authorization via:
     - **Parent PIN / Credentials on Child Device:** Parent enters their account PIN or password to authorize credential reissue for the existing child association.
     - **OR One-Time Recovery Code:** Parent app generates an association-bound 6-digit recovery code entered on the child device.
  6. Backend verifies parent authorization, binds it to the requesting installation, and issues fresh credentials **for the exact same `child_devices.id`**.
  7. Navigates directly to `InitialSetupScreen` (Permission Check Page).
- **Database mutations:**
  - `child_devices`: Updated `last_seen_at` (same row ID preserved).
  - `child_device_tokens`: Previous unrevoked tokens revoked with reason `recovery_reissue`; new token pair created linked to same `deviceId`.
  - `pairing_sessions`: Zero new rows created.

---

## 4. Database Structure Reuse (Zero New Tables)

All required functionality is fully satisfied by existing canonical tables:
- `child_devices`: Preserves permanent association, `parent_id`, `child_name`, `device_model`, `android_device_id`, `installation_id`.
- `child_device_tokens`: Stores active and historical credential sets with `pairing_session_id` linkage (Migration 0018).
- `parent_users`: Stores parent account credentials and permanent family binding code.

**Tables to Retire (Task 05):**
- `child_device_restore_credentials` (Migration 0017)
- `child_restore_challenges` (Migration 0017)
- Unused WebAuthn server dependencies (`@simplewebauthn/server`) and Android Credential Manager restore dependencies will be cleanly removed in Task 04.

---

## 5. Explicit Unbind Lifecycle

- When a parent explicitly unbinds a device from the Parent App (`DELETE /api/v1/devices/:id`):
  1. `child_devices.is_unpaired` is set to `true`.
  2. All active tokens are revoked (`revocation_reason = 'parent_unpair'`).
  3. Child app receives `unpaired` / `revoked` state.
  4. The device is now explicitly eligible for authorized fresh enrollment under any parent account without 409 conflict.
