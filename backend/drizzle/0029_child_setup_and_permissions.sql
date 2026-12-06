ALTER TABLE child_devices
  ADD COLUMN IF NOT EXISTS basic_setup_completed boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS basic_setup_completed_at timestamptz,
  ADD COLUMN IF NOT EXISTS permission_skip_history jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS permission_status_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS permission_reported_at timestamptz;
