-- Migration 0025: Enterprise parent login security hardening
-- Adds terminal password-login lock columns on users (preserving general account status)
-- and an index on parent_rate_limits(expires_at) for bounded cleanup.
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "password_login_locked_at" timestamp with time zone;
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "password_login_lock_reason" varchar(64);
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "password_login_unlocked_at" timestamp with time zone;
CREATE INDEX IF NOT EXISTS "idx_parent_rate_limits_expires_at" ON "parent_rate_limits" ("expires_at");
