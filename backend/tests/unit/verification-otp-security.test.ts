import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { pool } from '../../src/db';
import { hashVerificationOtp, isVerificationOtpMatch } from '../../src/routes/parent/auth.routes';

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
});

after(async () => pool.end());
