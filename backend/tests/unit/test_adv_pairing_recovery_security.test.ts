import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool } from '../../src/db';
import { hashRecoveryCode } from '../../src/services/enrollment.service';
import { getPreviousRateLimitHmacKey } from '../../src/middleware/parent-rate-limiter';
import { getPreviousOtpSecret, isVerificationOtpMatch } from '../../src/routes/parent/auth.routes';
import { pruneExpiredRefreshTokens, pruneExpiredVerificationTokens } from '../../src/services/auth-maintenance.service';

describe('Adversarial Security, Recovery & Pairing Regression Suite', () => {
  it('AC-8C: hashRecoveryCode uses keyed HMAC bound to deviceId and rejects plain SHA-256', () => {
    const devA = crypto.randomUUID();
    const devB = crypto.randomUUID();
    const code = '482913';

    const hmacA = hashRecoveryCode(devA, code);
    const hmacB = hashRecoveryCode(devB, code);
    const plainSha = crypto.createHash('sha256').update(code).digest('hex');

    assert.equal(hmacA.length, 64);
    assert.notEqual(hmacA, plainSha, 'Recovery hash must never be plain SHA-256');
    assert.notEqual(hmacA, hmacB, 'Recovery hash must be bound to exact deviceId');
    assert.equal(hashRecoveryCode(devA, ` ${code} `), hmacA, 'Trimmed code must produce deterministic HMAC');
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
      const legacyHmac = crypto
        .createHmac('sha256', Buffer.from(legacySecret, 'utf8'))
        .update(`password_reset:${email}:${code}`)
        .digest('hex');

      const cutoff = Date.parse('2026-12-31T23:59:59.999Z');
      assert.equal(
        isVerificationOtpMatch(code, 'password_reset', email, legacyHmac, new Date('2026-06-01T00:00:00Z'), cutoff - 1),
        true
      );
      assert.equal(
        isVerificationOtpMatch(code, 'password_reset', email, legacyHmac, new Date('2026-06-01T00:00:00Z'), cutoff + 1),
        false,
        'Legacy application-secret HMAC fallback must stop working after retirement cutoff'
      );
    } finally {
      if (originalPrev !== undefined) process.env.VERIFICATION_OTP_PREVIOUS_KEY = originalPrev;
      else delete process.env.VERIFICATION_OTP_PREVIOUS_KEY;
      if (originalEnc !== undefined) process.env.ENCRYPTION_MASTER_KEY = originalEnc;
      else delete process.env.ENCRYPTION_MASTER_KEY;
    }
  });

  it('AC-14C: direct pruneExpiredRefreshTokens and pruneExpiredVerificationTokens enforce retention approval in production', async () => {
    const originalNodeEnv = process.env.NODE_ENV;
    const originalApproved = process.env.PARENT_AUTH_RETENTION_POLICY_APPROVED;
    try {
      process.env.NODE_ENV = 'production';
      delete process.env.PARENT_AUTH_RETENTION_POLICY_APPROVED;

      const deletedRefresh = await pruneExpiredRefreshTokens(30);
      const deletedOtp = await pruneExpiredVerificationTokens(48);

      assert.equal(deletedRefresh, 0, 'Direct refresh pruning in production must be blocked without approval');
      assert.equal(deletedOtp, 0, 'Direct OTP pruning in production must be blocked without approval');
    } finally {
      process.env.NODE_ENV = originalNodeEnv;
      if (originalApproved !== undefined) process.env.PARENT_AUTH_RETENTION_POLICY_APPROVED = originalApproved;
      else delete process.env.PARENT_AUTH_RETENTION_POLICY_APPROVED;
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
