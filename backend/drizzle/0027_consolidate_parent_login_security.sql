-- 0027_consolidate_parent_login_security.sql
-- Consolidates parent_login_security_states and parent_login_reservations into
-- existing parent_rate_limits + authoritative users lock columns, then drops the two redundant tables.

-- 1. Extend parent_rate_limits with minimal columns for account login state, reservations, and full SHA-256 installation binding
ALTER TABLE parent_rate_limits
  ADD COLUMN IF NOT EXISTS blocked_until BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_failed_at BIGINT,
  ADD COLUMN IF NOT EXISTS state_generation BIGINT,
  ADD COLUMN IF NOT EXISTS record_type VARCHAR(32) NOT NULL DEFAULT 'counter',
  ADD COLUMN IF NOT EXISTS reservation_owner_key VARCHAR(255),
  ADD COLUMN IF NOT EXISTS binding_fingerprint VARCHAR(128);

-- 2. Enforce integrity constraints (idempotent)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'parent_rate_limits_record_type_check'
  ) THEN
    ALTER TABLE parent_rate_limits
      ADD CONSTRAINT parent_rate_limits_record_type_check
      CHECK (record_type IN ('counter', 'login_account', 'login_reservation', 'installation_binding', 'challenge_replay'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'parent_rate_limits_count_nonneg_check'
  ) THEN
    ALTER TABLE parent_rate_limits
      ADD CONSTRAINT parent_rate_limits_count_nonneg_check
      CHECK (count >= 0);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'parent_rate_limits_reservation_owner_check'
  ) THEN
    ALTER TABLE parent_rate_limits
      ADD CONSTRAINT parent_rate_limits_reservation_owner_check
      CHECK (record_type <> 'login_reservation' OR reservation_owner_key IS NOT NULL);
  END IF;
END $$;

-- 3. Indexes for bounded maintenance cleanup & reservation lookups
CREATE INDEX IF NOT EXISTS idx_parent_rate_limits_type_expires
  ON parent_rate_limits (record_type, expires_at);

CREATE INDEX IF NOT EXISTS idx_parent_rate_limits_res_owner_exp
  ON parent_rate_limits (reservation_owner_key, expires_at)
  WHERE record_type = 'login_reservation';

-- 4. Safely migrate any existing state from 0026 tables before dropping them
DO $$
BEGIN
  IF to_regclass('public.parent_login_security_states') IS NOT NULL THEN
    -- Preserve real-account permanent password-login locks in authoritative users table
    UPDATE users u
    SET
      password_login_locked_at = COALESCE(
        u.password_login_locked_at,
        to_timestamp(s.terminal_locked_at / 1000.0)
      ),
      password_login_lock_reason = COALESCE(
        u.password_login_lock_reason,
        LEFT(s.terminal_lock_reason, 64)
      )
    FROM parent_login_security_states s
    WHERE s.parent_id = u.id
      AND s.terminal_locked_at IS NOT NULL;

    -- Migrate real-account failure counters and cooldowns to stable UUID-keyed parent_rate_limits rows
    INSERT INTO parent_rate_limits (
      "key", "count", "window_started_at", "expires_at",
      "blocked_until", "last_failed_at", "state_generation", "record_type"
    )
    SELECT
      'rl:login:acct:uid:' || s.parent_id::text,
      GREATEST(0, s.failed_attempts),
      COALESCE(s.last_failed_at, (EXTRACT(EPOCH FROM NOW()) * 1000)::bigint),
      CASE
        WHEN s.retention_expires_at > 0 THEN s.retention_expires_at
        ELSE (EXTRACT(EPOCH FROM NOW()) * 1000)::bigint + 86400000
      END,
      GREATEST(0, s.blocked_until),
      s.last_failed_at,
      GREATEST(1, s.reset_generation),
      'login_account'
    FROM parent_login_security_states s
    WHERE s.parent_id IS NOT NULL
      AND (s.failed_attempts > 0 OR s.blocked_until > 0 OR s.reset_generation > 1)
    ON CONFLICT ("key") DO UPDATE
    SET
      "count" = GREATEST(parent_rate_limits.count, EXCLUDED.count),
      "blocked_until" = GREATEST(parent_rate_limits.blocked_until, EXCLUDED.blocked_until),
      "last_failed_at" = COALESCE(EXCLUDED.last_failed_at, parent_rate_limits.last_failed_at),
      "expires_at" = GREATEST(parent_rate_limits.expires_at, EXCLUDED.expires_at),
      "state_generation" = GREATEST(COALESCE(parent_rate_limits.state_generation, 1), EXCLUDED.state_generation),
      "record_type" = 'login_account';

    -- Migrate unknown-email temporary security records with bounded 7-day retention
    INSERT INTO parent_rate_limits (
      "key", "count", "window_started_at", "expires_at",
      "blocked_until", "last_failed_at", "state_generation", "record_type"
    )
    SELECT
      'rl:login:acct:hmac:' || s.email_hmac,
      GREATEST(0, s.failed_attempts),
      COALESCE(s.last_failed_at, (EXTRACT(EPOCH FROM NOW()) * 1000)::bigint),
      CASE
        WHEN s.retention_expires_at > 0 THEN s.retention_expires_at
        ELSE (EXTRACT(EPOCH FROM NOW()) * 1000)::bigint + 604800000
      END,
      GREATEST(0, s.blocked_until),
      s.last_failed_at,
      GREATEST(1, s.reset_generation),
      'login_account'
    FROM parent_login_security_states s
    WHERE s.parent_id IS NULL
      AND (s.failed_attempts > 0 OR s.blocked_until > 0 OR s.terminal_locked_at IS NOT NULL)
    ON CONFLICT ("key") DO UPDATE
    SET
      "count" = GREATEST(parent_rate_limits.count, EXCLUDED.count),
      "blocked_until" = GREATEST(parent_rate_limits.blocked_until, EXCLUDED.blocked_until),
      "last_failed_at" = COALESCE(EXCLUDED.last_failed_at, parent_rate_limits.last_failed_at),
      "expires_at" = GREATEST(parent_rate_limits.expires_at, EXCLUDED.expires_at),
      "state_generation" = GREATEST(COALESCE(parent_rate_limits.state_generation, 1), EXCLUDED.state_generation),
      "record_type" = 'login_account';
  END IF;
END $$;

-- 5. Drop the two redundant login security tables
DROP TABLE IF EXISTS parent_login_reservations;
DROP TABLE IF EXISTS parent_login_security_states;
