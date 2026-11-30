-- Migration: 0020_retire_webauthn_recovery_tables.sql
-- Safely retires obsolete WebAuthn restore tables and challenges.
-- Child recovery is handled through cryptographic session recognition and parent-authorized recovery codes.

DROP TABLE IF EXISTS child_restore_challenges CASCADE;
DROP TABLE IF EXISTS child_device_restore_credentials CASCADE;
