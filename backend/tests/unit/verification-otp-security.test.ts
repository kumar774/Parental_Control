import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { pool } from '../../src/db';
import {
  hashVerificationOtp,
  isVerificationOtpMatch,
  getPreviousOtpSecret,
  hashResetGrantToken,
  isResetGrantMatch,
} from '../../src/routes/parent/auth.routes';
import {
  admitPasswordResetSend,
  checkResetOtpVerifyAdmission,
  recordResetOtpFailure,
  acquireRecoveryProcessingSlot,
  acquireSmtpDispatchSlot,
  setLifecycleCapacityForTest,
  setLoginSecurityClockForTest,
  resetLoginSecurityMemoryForTest,
} from '../../src/services/login-security.service';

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

  it('hashes and verifies 256-bit password_reset_grant with rotation and rejects legacy SHA-256', () => {
    const rawGrant = crypto.randomBytes(32).toString('hex');
    const grantHash = hashResetGrantToken(rawGrant);
    assert.equal(grantHash.length, 64);
    assert.equal(isResetGrantMatch(rawGrant, grantHash), true);
    assert.equal(isResetGrantMatch('0'.repeat(64), grantHash), false);

    // Never accepts raw SHA-256 of grant token
    const rawSha = crypto.createHash('sha256').update(rawGrant).digest('hex');
    assert.equal(isResetGrantMatch(rawGrant, rawSha), false);

    // Supports rotation via VERIFICATION_OTP_PREVIOUS_KEY
    const prevKeyHex = '223344556677889900aabbccddeeff11223344556677889900aabbccddeeff11';
    const originalPrevKey = process.env.VERIFICATION_OTP_PREVIOUS_KEY;
    try {
      process.env.VERIFICATION_OTP_PREVIOUS_KEY = prevKeyHex;
      const prevGrantHash = crypto
        .createHmac('sha256', Buffer.from(prevKeyHex, 'hex'))
        .update(`password_reset_grant:${rawGrant}`)
        .digest('hex');
      assert.equal(isResetGrantMatch(rawGrant, prevGrantHash), true);
    } finally {
      if (originalPrevKey !== undefined) {
        process.env.VERIFICATION_OTP_PREVIOUS_KEY = originalPrevKey;
      } else {
        delete process.env.VERIFICATION_OTP_PREVIOUS_KEY;
      }
    }
  });

  it('enforces rolling account (1/60s, 3/15m, 5/60m, 10/24h), installation (5/15m), and CGNAT risk thresholds', async () => {
    resetLoginSecurityMemoryForTest();
    let fakeNow = Date.parse('2026-06-01T12:00:00Z');
    setLoginSecurityClockForTest(() => fakeNow);
    try {
      const email = 'rolling-forgot@example.test';
      const ip = '198.51.100.42';
      const inst = 'install-forgot-1';

      // 1st request allowed
      const r1 = await admitPasswordResetSend({ normalizedEmail: email, rawIp: ip, installationId: inst });
      assert.equal(r1.allowed, true);

      // Immediate 2nd request blocked by 60s resend interval
      const r2 = await admitPasswordResetSend({ normalizedEmail: email, rawIp: ip, installationId: inst });
      assert.equal(r2.allowed, false);
      assert.equal(r2.code, 'RESEND_COOLDOWN_ACTIVE');
      assert.equal(r2.cooldownCategory, 'account');
      assert.ok((r2.retryAfterSeconds ?? 0) > 0 && (r2.retryAfterSeconds ?? 0) <= 60);

      // Advance 61s -> 2nd & 3rd allowed (spaced 61s apart)
      fakeNow += 61_000;
      assert.equal((await admitPasswordResetSend({ normalizedEmail: email, rawIp: ip, installationId: inst })).allowed, true);
      fakeNow += 61_000;
      assert.equal((await admitPasswordResetSend({ normalizedEmail: email, rawIp: ip, installationId: inst })).allowed, true);

      // Advance 61s -> 4th within 15m blocked by 3/15m account limit
      fakeNow += 61_000;
      const r4 = await admitPasswordResetSend({ normalizedEmail: email, rawIp: ip, installationId: inst });
      assert.equal(r4.allowed, false);
      assert.equal(r4.code, 'ACCOUNT_RECOVERY_RATE_LIMITED');
      assert.equal(r4.cooldownCategory, 'account');

      // Installation limit: 5/15m across distinct emails
      for (let i = 0; i < 2; i++) {
        const ok = await admitPasswordResetSend({ normalizedEmail: `other-${i}@example.test`, rawIp: ip, installationId: inst });
        assert.equal(ok.allowed, true);
      }
      const instBlocked = await admitPasswordResetSend({ normalizedEmail: 'other-6@example.test', rawIp: ip, installationId: inst });
      assert.equal(instBlocked.allowed, false);
      assert.equal(instBlocked.code, 'INSTALLATION_RECOVERY_RATE_LIMITED');
      assert.equal(instBlocked.cooldownCategory, 'installation');

      // CGNAT 30/5m elevates risk & requiresChallenge without blanket IP blocking
      const sharedIp = '203.0.113.99';
      for (let i = 0; i < 30; i++) {
        const res = await admitPasswordResetSend({
          normalizedEmail: `cgnat-${i}@example.test`,
          rawIp: sharedIp,
          installationId: `cgnat-inst-${i}`,
        });
        assert.equal(res.allowed, true);
      }
      const cgnat31 = await admitPasswordResetSend({
        normalizedEmail: 'cgnat-31@example.test',
        rawIp: sharedIp,
        installationId: 'cgnat-inst-31',
      });
      assert.equal(cgnat31.allowed, true);
      assert.equal(cgnat31.riskLevel, 'high');
      assert.equal(cgnat31.requiresChallenge, true);
    } finally {
      setLoginSecurityClockForTest(null);
    }
  });

  it('enforces cumulative OTP verification failure cooldown (9/30m) and bounded recovery/SMTP capacity', async () => {
    resetLoginSecurityMemoryForTest();
    let fakeNow = Date.parse('2026-06-01T14:00:00Z');
    setLoginSecurityClockForTest(() => fakeNow);
    try {
      const email = 'otp-cumulative@example.test';
      for (let i = 1; i <= 8; i++) {
        const res = await recordResetOtpFailure(email);
        assert.equal(res.blockedUntil, 0);
        assert.equal((await checkResetOtpVerifyAdmission(email)).allowed, true);
      }
      const ninth = await recordResetOtpFailure(email);
      assert.ok(ninth.blockedUntil > fakeNow);
      assert.equal(ninth.code, 'OTP_VERIFY_COOLDOWN_ACTIVE');
      const blocked = await checkResetOtpVerifyAdmission(email);
      assert.equal(blocked.allowed, false);
      assert.equal(blocked.code, 'OTP_VERIFY_COOLDOWN_ACTIVE');

      // Capacity leases fail closed when exhausted and release cleanly
      setLifecycleCapacityForTest({ recoveryMax: 1, smtpMax: 1 });
      const rLease = acquireRecoveryProcessingSlot();
      assert.ok(rLease);
      assert.equal(acquireRecoveryProcessingSlot(), null);
      rLease.release();
      assert.ok(acquireRecoveryProcessingSlot());

      const sLease = acquireSmtpDispatchSlot();
      assert.ok(sLease);
      assert.equal(acquireSmtpDispatchSlot(), null);
      sLease.release();
      assert.ok(acquireSmtpDispatchSlot());
    } finally {
      setLifecycleCapacityForTest(null);
      setLoginSecurityClockForTest(null);
    }
  });
});

after(async () => pool.end());
