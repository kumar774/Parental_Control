-- Migration: 0021_pairing_session_qr_claim.sql
-- Stores installation-bound QR claim hash on pairing_sessions so QR enrollment
-- survives backend restarts and works across multiple backend instances.

ALTER TABLE public.pairing_sessions
  ADD COLUMN IF NOT EXISTS qr_claim_hash varchar(64);
