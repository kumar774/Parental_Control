-- Stores the child's own in-app policy acceptance per enrolled device and version.
-- This is distinct from the parent's parental-supervision consent record.
CREATE TABLE IF NOT EXISTS child_device_consents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  child_device_id uuid NOT NULL REFERENCES child_devices(id) ON DELETE CASCADE,
  policy_version varchar(32) NOT NULL,
  consented_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT child_device_consents_device_policy_unique UNIQUE (child_device_id, policy_version)
);

CREATE INDEX IF NOT EXISTS idx_child_device_consents_device
  ON child_device_consents(child_device_id);

GRANT SELECT, INSERT
  ON TABLE child_device_consents
  TO parental_admin;
