import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { pool } from '../../src/db';
import { hashVerificationOtp, isVerificationOtpMatch, getPreviousOtpSecret } from '../../src/routes/parent/auth.routes';

describe('Verification OTP key separation and legacy retirement', () => {
  const email = 'otp-security@example.test';
  const code = '582041';
  const cutoff = Date.parse('2026-12-31T23:59:59.999Z');

  it('uses HMAC bound to OTP purpose and normalized email', () => {
    const hash = hashVerificationOtp(code, 'email_verification', email.toUpperCase());
    assert.equal(isVerificationOtpMatch(code, 'email_verification', email, hash), true);
    assert.equal(isVerificationOtpMatch(code, 'password_reset', email, hash), false);
    assert.equal(isVerificationOtpMatch(code, 'email_verification', 'other@example.test', hash), false);
  });

  it('accepts legacy SHA-256 only for records created before the fixed cutoff and before retirement', () => {
    const legacyHash = crypto.createHash('sha256').update(code).digest('hex');
    assert.equal(isVerificationOtpMatch(code, 'password_reset', email, legacyHash, new Date('2026-01-01T00:00:00Z'), cutoff - 1), true);
    assert.equal(isVerificationOtpMatch(code, 'password_reset', email, legacyHash), false);
    assert.equal(isVerificationOtpMatch(code, 'password_reset', email, legacyHash, new Date(cutoff), cutoff - 1), false);
    assert.equal(isVerificationOtpMatch(code, 'password_reset', email, legacyHash, new Date('2026-01-01T00:00:00Z'), cutoff + 1), false);
  });

  it('verifies OTP generated under VERIFICATION_OTP_PREVIOUS_KEY during key rotation', () => {
    const prevKeyHex = '11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff';
    const originalPrevKey = process.env.VERIFICATION_OTP_PREVIOUS_KEY;
    try {
      process.env.VERIFICATION_OTP_PREVIOUS_KEY = prevKeyHex;
      const prevHash = crypto.createHmac('sha256', Buffer.from(prevKeyHex, 'hex'))
        .update(`email_verification:${email}:${code}`)
        .digest('hex');

      assert.equal(isVerificationOtpMatch(code, 'email_verification', email, prevHash), true);
      assert.equal(isVerificationOtpMatch('999999', 'email_verification', email, prevHash), false);
      assert.equal(isVerificationOtpMatch(code, 'password_reset', email, prevHash), false);
    } finally {
      if (originalPrevKey !== undefined) {
        process.env.VERIFICATION_OTP_PREVIOUS_KEY = originalPrevKey;
      } else {
        delete process.env.VERIFICATION_OTP_PREVIOUS_KEY;
      }
    }
  });

  it('rejects KNOWN_DEV_OTP_HMAC_KEY in VERIFICATION_OTP_PREVIOUS_KEY when NODE_ENV=production', () => {
    const knownDevKey = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';
    const originalPrevKey = process.env.VERIFICATION_OTP_PREVIOUS_KEY;
    const originalNodeEnv = process.env.NODE_ENV;
    try {
      process.env.VERIFICATION_OTP_PREVIOUS_KEY = knownDevKey;
      process.env.NODE_ENV = 'production';

      assert.throws(
        () => getPreviousOtpSecret(),
        /\[Security FATAL\] VERIFICATION_OTP_PREVIOUS_KEY cannot use known development default key in production/
      );
    } finally {
      if (originalPrevKey !== undefined) {
        process.env.VERIFICATION_OTP_PREVIOUS_KEY = originalPrevKey;
      } else {
        delete process.env.VERIFICATION_OTP_PREVIOUS_KEY;
      }
      process.env.NODE_ENV = originalNodeEnv;
    }
  });

  it('accepts pre-migration HMAC hashes (ENCRYPTION_MASTER_KEY or JWT_ACCESS_SECRET) during server rollout', () => {
    const legacySecret = 'transitional_legacy_encryption_master_key_for_testing_purposes_12345';
    const originalKey = process.env.ENCRYPTION_MASTER_KEY;
    try {
      process.env.ENCRYPTION_MASTER_KEY = legacySecret;
      const legacyHmac = crypto.createHmac('sha256', Buffer.from(legacySecret, 'utf8'))
        .update(`password_reset:${email}:${code}`)
        .digest('hex');

      assert.equal(isVerificationOtpMatch(code, 'password_reset', email, legacyHmac), true);
      assert.equal(isVerificationOtpMatch('123456', 'password_reset', email, legacyHmac), false);
      assert.equal(isVerificationOtpMatch(code, 'email_verification', email, legacyHmac), false);
    } finally {
      if (originalKey !== undefined) {
        process.env.ENCRYPTION_MASTER_KEY = originalKey;
      } else {
        delete process.env.ENCRYPTION_MASTER_KEY;
      }
    }
  });
});

after(async () => pool.end());
