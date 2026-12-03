-- 0028_add_password_reset_grant_type.sql
-- Allow 'password_reset_grant' in parent_verification_tokens.type CHECK constraint
-- to store single-use password reset authorization grants in the existing table.

ALTER TABLE parent_verification_tokens
  DROP CONSTRAINT IF EXISTS parent_verification_tokens_type_check;

ALTER TABLE parent_verification_tokens
  DROP CONSTRAINT IF EXISTS parent_verification_tokens_type_v2_check;

ALTER TABLE parent_verification_tokens
  ADD CONSTRAINT parent_verification_tokens_type_v2_check
  CHECK (type IN ('password_reset', 'password_reset_grant', 'email_verification'));
