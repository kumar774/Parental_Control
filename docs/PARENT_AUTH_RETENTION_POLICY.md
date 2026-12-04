# Parent Authentication Database Retention Policy Proposal

## 1. Overview and Security Objectives

The parental control platform maintains three dedicated tables supporting authentication security, abuse prevention, and auditing:

1. `parent_rate_limits`: Ephemeral sliding-window counters for rate limiting and replay defense.
2. `parent_refresh_tokens`: Parent refresh token issuance, rotation lineage, and reuse/replay detection.
3. `parent_verification_tokens`: Time-bound one-time passwords (OTPs) for email verification and password reset.

This document formalizes the proposed retention durations, separates active credential validity from historical audit records, and establishes the owner approval gate required before permanent deletion is enabled in production.

---

## 2. Proposed Retention Durations and Technical Rationale

### Table 1: `parent_rate_limits`

- **Proposed Retention:** Immediate upon window expiration (`expires_at <= now`).
- **Default TTL:** 900 seconds (15 minutes), with longer bounded TTLs for security-state rows (`24 hours` for rolling auth/OTP/registration admission events, `7 days` for `rl:register:event:inst_created` installation created-account quota and unknown-email terminal restrictions, and `365 days` rolling inactivity for `installation_binding`).
- **Security Rationale:**
  - Rate limit counters and rolling event buckets represent short-term or bounded security throttle windows; `pruneExpiredRateLimits()` deletes strictly by `expires_at <= now` so 7-day registration creation quotas naturally survive 24-hour cleanups until their 7-day `expires_at` elapses.
  - Once a throttle window has elapsed, the record has no continuing operational or cryptographic significance.
  - Immediate pruning prevents unbounded table growth without impacting security posture.
- **Production Status:** Continuously enabled.

### Table 2: `parent_refresh_tokens`

- **Active Validity Duration:** 30 days (`expires_at = issued_at + 30 days`).
- **Proposed Historical Retention Duration:** 30 days after revocation (`revoked_at < now - 30 days` or `expires_at < now - 30 days`).
- **Minimum Enforced Guard:** 7 days (`MIN_REFRESH_TOKEN_RETENTION_DAYS = 7`).
- **Security Rationale:**
  - Active refresh tokens (`is_revoked = false`) are **never** deleted by retention maintenance.
  - When a refresh token is rotated, the old token is marked `is_revoked = true` with a timestamp.
  - Retaining revoked refresh token records for 30 days is essential for **Token Reuse Detection**: if a stolen or compromised refresh token is replayed after rotation, the backend identifies the replayed hash, detects breach attempts, and can invalidate the active family session.
  - Premature deletion of revoked tokens destroys this replay-detection history, making replayed tokens appear merely "unknown" rather than compromised.
- **Production Status:** **Pending Project Owner Approval**. In production environments, automated deletion remains safely disabled unless `PARENT_AUTH_RETENTION_POLICY_APPROVED=true` is explicitly set in configuration.

### Table 3: `parent_verification_tokens`

- **Active Validity Duration:** 15 minutes (`expires_at = created_at + 15 minutes`).
- **Proposed Historical Retention Duration:** 48 hours after consumption or invalidation (`used_at < now - 48 hours`).
- **Minimum Enforced Guard:** 24 hours (`MIN_OTP_RETENTION_HOURS = 24`).
- **Security Rationale:**
  - Active pending OTPs (`is_used = false AND expires_at >= now`) are strictly shielded and never pruned.
  - Consumed (`is_used = true, status = 'consumed'`) and invalidated tokens are retained for 48 hours to:
    1. Provide abuse analysis and audit trails for brute-force attempt patterns (`attempts` counter).
    2. Prevent immediate replay or race conditions during multi-instance email validation.
    3. Allow customer support verification of recent registration/reset events.
  - 48 hours provides sufficient operational headroom while bounding table volume.
- **Production Status:** **Pending Project Owner Approval**. In production environments, automated deletion remains safely disabled unless `PARENT_AUTH_RETENTION_POLICY_APPROVED=true` is explicitly set in configuration.

---

## 3. Formal Owner Approval Gate

To prevent unapproved irreversible data loss in production, automated maintenance enforces the following rule:

```typescript
const isRetentionApprovedInProd = 
  process.env.NODE_ENV !== 'production' || 
  process.env.PARENT_AUTH_RETENTION_POLICY_APPROVED === 'true';
```

- When running in production without `PARENT_AUTH_RETENTION_POLICY_APPROVED=true`:
  - `parent_rate_limits` pruning executes normally.
  - `parent_refresh_tokens` and `parent_verification_tokens` pruning steps are marked `status: 'skipped'`.
  - A warning is emitted indicating owner approval is required before historical records can be permanently deleted.
- When the project owner formally approves the policy and sets `PARENT_AUTH_RETENTION_POLICY_APPROVED=true`, bounded batch pruning of records exceeding the 30-day and 48-hour cutoffs is activated.
