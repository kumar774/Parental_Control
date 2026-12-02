-- Migration 0024: Add hardware-backed Widevine MediaDrm identifier for child device restore matching
ALTER TABLE "child_devices" ADD COLUMN IF NOT EXISTS "widevine_id" varchar(128);
CREATE INDEX IF NOT EXISTS "idx_child_devices_widevine_id" ON "child_devices" ("widevine_id") WHERE "widevine_id" IS NOT NULL;
