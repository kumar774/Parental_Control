-- 0026_parent_login_security_state_machine.sql
-- Additive state machine tables for reservation-based parent login security,
-- separate cooldown/retention/terminal-lock tracking, and session family revocation.

CREATE TABLE IF NOT EXISTS parent_login_security_states (
  email_hmac VARCHAR(128) PRIMARY KEY,
  parent_id UUID REFERENCES users(id) ON DELETE CASCADE,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  last_failed_at BIGINT,
  blocked_until BIGINT NOT NULL DEFAULT 0,
  retention_expires_at BIGINT NOT NULL DEFAULT 0,
  terminal_locked_at BIGINT,
  terminal_lock_reason VARCHAR(128),
  state_version BIGINT NOT NULL DEFAULT 1,
  reset_generation BIGINT NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_plss_retention_expires_at
  ON parent_login_security_states (retention_expires_at);

CREATE INDEX IF NOT EXISTS idx_plss_parent_id
  ON parent_login_security_states (parent_id)
  WHERE parent_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS parent_login_reservations (
  id UUID PRIMARY KEY,
  email_hmac VARCHAR(128) NOT NULL,
  reset_generation BIGINT NOT NULL DEFAULT 1,
  status VARCHAR(24) NOT NULL DEFAULT 'pending',
  expires_at BIGINT NOT NULL,
  created_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_plr_email_status_exp
  ON parent_login_reservations (email_hmac, status, expires_at);

CREATE INDEX IF NOT EXISTS idx_plr_expires_at
  ON parent_login_reservations (expires_at);

ALTER TABLE parent_refresh_tokens
  ADD COLUMN IF NOT EXISTS session_family_id UUID;

CREATE INDEX IF NOT EXISTS idx_parent_refresh_tokens_family
  ON parent_refresh_tokens (session_family_id)
  WHERE session_family_id IS NOT NULL;
