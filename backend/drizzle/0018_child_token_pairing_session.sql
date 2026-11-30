-- Associate provisional child credentials with the exact enrollment session that issued them.
ALTER TABLE child_device_tokens
  ADD COLUMN IF NOT EXISTS pairing_session_id uuid REFERENCES pairing_sessions(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_child_device_tokens_pairing_session
  ON child_device_tokens(pairing_session_id)
  WHERE pairing_session_id IS NOT NULL;

GRANT SELECT, INSERT, UPDATE ON TABLE child_device_tokens TO parental_admin;
