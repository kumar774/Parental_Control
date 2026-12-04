-- Migration: 0020_retire_webauthn_recovery_tables.sql
-- Safely retires obsolete WebAuthn restore tables and challenges without CASCADE.
-- Child recovery is handled through cryptographic session recognition and parent-authorized recovery verification tokens.

DROP TABLE IF EXISTS public.child_restore_challenges;
DROP TABLE IF EXISTS public.child_device_restore_credentials;
