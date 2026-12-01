-- Migration: 0021_child_device_recovery_tokens.sql
-- Reuses parent_verification_tokens for keyed-HMAC single-use child device recovery authorization.

ALTER TABLE public.parent_verification_tokens
  ADD COLUMN IF NOT EXISTS child_device_id uuid REFERENCES public.child_devices(id) ON DELETE CASCADE;

ALTER TABLE public.parent_verification_tokens
  DROP CONSTRAINT IF EXISTS parent_verification_tokens_type_check;

ALTER TABLE public.parent_verification_tokens
  ADD CONSTRAINT parent_verification_tokens_type_check
  CHECK (type IN ('password_reset', 'email_verification', 'child_device_recovery'));

CREATE INDEX IF NOT EXISTS idx_parent_verification_tokens_child_device
  ON public.parent_verification_tokens (child_device_id, type, is_used);
