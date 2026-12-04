-- Stores system-managed, discoverable WebAuthn restore credentials separately
-- from child session tokens. Public keys are safe to retain; private keys never leave Android.
CREATE TABLE IF NOT EXISTS child_device_restore_credentials (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  child_device_id uuid NOT NULL REFERENCES child_devices(id) ON DELETE CASCADE,
  parent_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  credential_id text NOT NULL UNIQUE,
  user_handle text NOT NULL,
  public_key text NOT NULL,
  signature_counter bigint NOT NULL DEFAULT 0 CHECK (signature_counter >= 0),
  transports jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(transports) = 'array'),
  device_brand varchar(64) NOT NULL,
  device_model varchar(255) NOT NULL,
  android_device_id varchar(128) NOT NULL,
  is_revoked boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);

CREATE INDEX IF NOT EXISTS idx_child_restore_credentials_device_active
  ON child_device_restore_credentials(child_device_id, created_at DESC)
  WHERE is_revoked = false;
CREATE INDEX IF NOT EXISTS idx_child_restore_credentials_user_handle
  ON child_device_restore_credentials(user_handle)
  WHERE is_revoked = false;

CREATE TABLE IF NOT EXISTS child_restore_challenges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  challenge varchar(128) NOT NULL UNIQUE,
  purpose varchar(20) NOT NULL CHECK (purpose IN ('registration', 'authentication')),
  child_device_id uuid REFERENCES child_devices(id) ON DELETE CASCADE,
  parent_id uuid REFERENCES users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  CHECK (expires_at > created_at),
  CHECK (
    (purpose = 'registration' AND child_device_id IS NOT NULL AND parent_id IS NOT NULL)
    OR (purpose = 'authentication' AND child_device_id IS NULL AND parent_id IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_child_restore_challenges_expiry
  ON child_restore_challenges(expires_at);

GRANT SELECT, INSERT, UPDATE, DELETE
  ON TABLE child_device_restore_credentials, child_restore_challenges
  TO parental_admin;
