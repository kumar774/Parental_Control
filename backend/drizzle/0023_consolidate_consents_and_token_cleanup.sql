-- Consolidate parent_consents and child_device_consents into a single consents table,
-- and drop unused last_used_at column from child_device_tokens.

CREATE TABLE IF NOT EXISTS consents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subject_type varchar(24) NOT NULL,
  parent_id uuid REFERENCES users(id) ON DELETE CASCADE,
  child_device_id uuid REFERENCES child_devices(id) ON DELETE CASCADE,
  consent_type varchar(64) NOT NULL DEFAULT 'parental_supervision',
  policy_version varchar(32) NOT NULL DEFAULT 'v1.0',
  ip_address varchar(45),
  consented_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT consents_subject_type_check CHECK (subject_type IN ('parent', 'child_device')),
  CONSTRAINT consents_subject_target_check CHECK (
    (subject_type = 'parent' AND parent_id IS NOT NULL AND child_device_id IS NULL) OR
    (subject_type = 'child_device' AND child_device_id IS NOT NULL AND parent_id IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_consents_parent
  ON consents(parent_id)
  WHERE parent_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_consents_child_device
  ON consents(child_device_id)
  WHERE child_device_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS consents_child_device_policy_unique
  ON consents(child_device_id, policy_version)
  WHERE subject_type = 'child_device';

DO $$
BEGIN
  IF to_regclass('public.parent_consents') IS NOT NULL THEN
    INSERT INTO consents (id, subject_type, parent_id, child_device_id, consent_type, policy_version, ip_address, consented_at)
    SELECT id, 'parent', parent_id, NULL, consent_type, policy_version, ip_address, consented_at
    FROM parent_consents
    ON CONFLICT (id) DO NOTHING;
  END IF;

  IF to_regclass('public.child_device_consents') IS NOT NULL THEN
    INSERT INTO consents (id, subject_type, parent_id, child_device_id, consent_type, policy_version, ip_address, consented_at)
    SELECT id, 'child_device', NULL, child_device_id, 'child_device_policy', policy_version, NULL, consented_at
    FROM child_device_consents
    ON CONFLICT DO NOTHING;
  END IF;
END $$;

DROP TABLE IF EXISTS child_device_consents;
DROP TABLE IF EXISTS parent_consents;

ALTER TABLE child_device_tokens
  DROP COLUMN IF EXISTS last_used_at;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'parental_admin') THEN
    GRANT SELECT, INSERT, DELETE ON TABLE consents TO parental_admin;
  END IF;
END $$;
