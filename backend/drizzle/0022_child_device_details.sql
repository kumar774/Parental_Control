-- Migration: 0022_child_device_details.sql
-- Stores full hardware & distribution metadata on child_devices (brand, manufacturer,
-- MAC address, MDM type, channel, country code) and indexes android_device_id for fast lookup.

ALTER TABLE public.child_devices
  ADD COLUMN IF NOT EXISTS device_brand varchar(100),
  ADD COLUMN IF NOT EXISTS manufacturer varchar(100),
  ADD COLUMN IF NOT EXISTS mac_address varchar(64),
  ADD COLUMN IF NOT EXISTS mdm_type varchar(50),
  ADD COLUMN IF NOT EXISTS channel varchar(50),
  ADD COLUMN IF NOT EXISTS country_code varchar(16);

CREATE INDEX IF NOT EXISTS idx_child_devices_android_id
  ON public.child_devices(android_device_id)
  WHERE android_device_id IS NOT NULL;
