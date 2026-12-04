import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool } from '../../src/db';
import { envSchema } from '../../src/config/env';
import { getPreviousRateLimitHmacKey } from '../../src/middleware/parent-rate-limiter';
import { getPreviousOtpSecret, isVerificationOtpMatch } from '../../src/routes/parent/auth.routes';
import { pruneExpiredRefreshTokens, pruneExpiredVerificationTokens } from '../../src/services/auth-maintenance.service';

describe('Adversarial Security, Pairing & Migration Regression Suite', () => {
  it('AC-12: envSchema rejects malformed previous keys at startup', () => {
    const baseEnv = {
      NODE_ENV: 'production',
      DATABASE_URL: 'postgres://user:pass@127.0.0.1:5432/db',
      ENCRYPTION_MASTER_KEY: 'a'.repeat(64),
      IDENTIFIER_RATE_LIMIT_KEY: 'b'.repeat(64),
      JWT_ACCESS_SECRET: 'c'.repeat(64),
      VERIFICATION_OTP_HMAC_KEY: 'd'.repeat(64),
    };

    const badRl = envSchema.safeParse({ ...baseEnv, IDENTIFIER_RATE_LIMIT_PREVIOUS_KEY: 'invalid' });
    assert.equal(badRl.success, false, 'envSchema must reject malformed IDENTIFIER_RATE_LIMIT_PREVIOUS_KEY');

    const badOtp = envSchema.safeParse({ ...baseEnv, VERIFICATION_OTP_PREVIOUS_KEY: 'invalid' });
    assert.equal(badOtp.success, false, 'envSchema must reject malformed VERIFICATION_OTP_PREVIOUS_KEY');
  });

  it('AC-14A: getPreviousRateLimitHmacKey rejects malformed keys instead of silently ignoring them', () => {
    const original = process.env.IDENTIFIER_RATE_LIMIT_PREVIOUS_KEY;
    try {
      process.env.IDENTIFIER_RATE_LIMIT_PREVIOUS_KEY = 'not-a-valid-64-hex-key';
      assert.throws(
        () => getPreviousRateLimitHmacKey(),
        /\[Security FATAL\] IDENTIFIER_RATE_LIMIT_PREVIOUS_KEY must be a valid 64-character hex string/
      );
    } finally {
      if (original !== undefined) process.env.IDENTIFIER_RATE_LIMIT_PREVIOUS_KEY = original;
      else delete process.env.IDENTIFIER_RATE_LIMIT_PREVIOUS_KEY;
    }
  });

  it('AC-14B: getPreviousOtpSecret rejects malformed keys and legacy HMAC fallback respects cutoff', () => {
    const originalPrev = process.env.VERIFICATION_OTP_PREVIOUS_KEY;
    const originalEnc = process.env.ENCRYPTION_MASTER_KEY;
    try {
      process.env.VERIFICATION_OTP_PREVIOUS_KEY = 'bad-otp-key';
      assert.throws(
        () => getPreviousOtpSecret(),
        /\[Security FATAL\] VERIFICATION_OTP_PREVIOUS_KEY must be a valid 64-character hex string/
      );
      delete process.env.VERIFICATION_OTP_PREVIOUS_KEY;

      const legacySecret = 'legacy-test-secret-for-cutoff-check-123456';
      process.env.ENCRYPTION_MASTER_KEY = legacySecret;
      const email = 'cutoff-check@example.test';
      const code = '123456';
      const legacyEmailHmac = crypto
        .createHmac('sha256', Buffer.from(legacySecret, 'utf8'))
        .update(`email_verification:${email}:${code}`)
        .digest('hex');
      const legacyResetHmac = crypto
        .createHmac('sha256', Buffer.from(legacySecret, 'utf8'))
        .update(`password_reset:${email}:${code}`)
        .digest('hex');

      const cutoff = Date.parse('2026-12-31T23:59:59.999Z');
      assert.equal(
        isVerificationOtpMatch(code, 'email_verification', email, legacyEmailHmac, new Date('2026-06-01T00:00:00Z'), cutoff - 1),
        true
      );
      assert.equal(
        isVerificationOtpMatch(code, 'email_verification', email, legacyEmailHmac, new Date('2026-06-01T00:00:00Z'), cutoff + 1),
        false,
        'Legacy application-secret HMAC fallback must stop working after retirement cutoff'
      );
      assert.equal(
        isVerificationOtpMatch(code, 'password_reset', email, legacyResetHmac, new Date('2026-06-01T00:00:00Z'), cutoff - 1),
        false,
        'Legacy application-secret HMAC fallback is retired for password_reset'
      );
    } finally {
      if (originalPrev !== undefined) process.env.VERIFICATION_OTP_PREVIOUS_KEY = originalPrev;
      else delete process.env.VERIFICATION_OTP_PREVIOUS_KEY;
      if (originalEnc !== undefined) process.env.ENCRYPTION_MASTER_KEY = originalEnc;
      else delete process.env.ENCRYPTION_MASTER_KEY;
    }
  });

  it('AC-14C: direct pruneExpiredRefreshTokens and pruneExpiredVerificationTokens enforce retention approval even when ALLOW_UNSAFE flags are set', async () => {
    const originalNodeEnv = process.env.NODE_ENV;
    const originalApproved = process.env.PARENT_AUTH_RETENTION_POLICY_APPROVED;
    const originalUnsafeRefresh = process.env.ALLOW_UNSAFE_REFRESH_TOKEN_PRUNING;
    const originalUnsafeOtp = process.env.ALLOW_UNSAFE_OTP_PRUNING;
    try {
      process.env.NODE_ENV = 'production';
      delete process.env.PARENT_AUTH_RETENTION_POLICY_APPROVED;
      process.env.ALLOW_UNSAFE_REFRESH_TOKEN_PRUNING = 'true';
      process.env.ALLOW_UNSAFE_OTP_PRUNING = 'true';

      const deletedRefresh = await pruneExpiredRefreshTokens(30);
      const deletedOtp = await pruneExpiredVerificationTokens(48);

      assert.equal(deletedRefresh, 0, 'ALLOW_UNSAFE_REFRESH_TOKEN_PRUNING must not bypass owner approval');
      assert.equal(deletedOtp, 0, 'ALLOW_UNSAFE_OTP_PRUNING must not bypass owner approval');
    } finally {
      process.env.NODE_ENV = originalNodeEnv;
      if (originalApproved !== undefined) process.env.PARENT_AUTH_RETENTION_POLICY_APPROVED = originalApproved;
      else delete process.env.PARENT_AUTH_RETENTION_POLICY_APPROVED;
      if (originalUnsafeRefresh !== undefined) process.env.ALLOW_UNSAFE_REFRESH_TOKEN_PRUNING = originalUnsafeRefresh;
      else delete process.env.ALLOW_UNSAFE_REFRESH_TOKEN_PRUNING;
      if (originalUnsafeOtp !== undefined) process.env.ALLOW_UNSAFE_OTP_PRUNING = originalUnsafeOtp;
      else delete process.env.ALLOW_UNSAFE_OTP_PRUNING;
    }
  });

  it('AC-13: 0020_retire_webauthn_recovery_tables.sql does not use CASCADE', () => {
    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    const sqlPath = path.resolve(currentDir, '../../drizzle/0020_retire_webauthn_recovery_tables.sql');
    const content = fs.readFileSync(sqlPath, 'utf8');
    const sqlStatements = content.replace(/--.*$/gm, '');
    assert.equal(/\bCASCADE\b/i.test(sqlStatements), false, 'Migration 0020 must not use DROP TABLE ... CASCADE');
    assert.match(content, /DROP TABLE IF EXISTS public\.child_restore_challenges;/i);
    assert.match(content, /DROP TABLE IF EXISTS public\.child_device_restore_credentials;/i);
  });
});

after(async () => pool.end());
