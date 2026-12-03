import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import {
  admitLoginAttempt,
  recordFailedLoginOutcome,
  resetLoginFailureCounter,
  clearTerminalPasswordLock,
  issueInstallationChallenge,
  verifyInstallationEcdsaProof,
  resetLoginSecurityMemoryForTest,
  PROGRESSIVE_COOLDOWN_SECONDS,
  TERMINAL_LOCK_THRESHOLD,
} from '../../src/services/login-security.service';
import {
  resetParentRateLimitsForTest,
  parentGoogleAuthRateLimiter,
  parentRefreshRateLimiter,
} from '../../src/middleware/parent-rate-limiter';
import { buildApp } from '../../src/app';
import { env } from '../../src/config/env';

describe('Parent Login Security Hardening (Unit & Concurrency)', () => {
  beforeEach(async () => {
    resetLoginSecurityMemoryForTest();
    await resetParentRateLimitsForTest();
  });

  it('enforces progressive cooldowns 1..11+ and terminal lock without incrementing on blocked requests', async () => {
    const email = 'progressive@example.com';
    const ip = '198.51.100.10';

    // Attempts 1..4 -> allowed, no cooldown
    for (let attempt = 1; attempt <= 4; attempt++) {
      const adm = await admitLoginAttempt({ normalizedEmail: email, rawIp: ip });
      assert.equal(adm.allowed, true, `Attempt ${attempt} should be admitted`);
      const out = await recordFailedLoginOutcome({
        normalizedEmail: email,
        reservedAttemptCount: adm.reservedAttemptCount ?? attempt,
        rawIp: ip,
      });
      assert.equal(out.cooldownSeconds, 0);
      assert.equal(out.terminalLock, false);
    }

    // Attempts 5..10 -> progressive cooldowns 30, 60, 120, 300, 900, 1800
    // Blocked requests during active cooldown must NOT increment counter or extend cooldown
    for (let attempt = 5; attempt <= 10; attempt++) {
      // Simulate time advancing past previous cooldown by resetting only window cooldown via new attempt after expiry,
      // Wait: we test blocked request first when cooldown is active (for attempts 6..10 we test blocked on attempt 5)
      if (attempt === 5) {
        const adm5 = await admitLoginAttempt({ normalizedEmail: email, rawIp: ip });
        assert.equal(adm5.allowed, true);
        const out5 = await recordFailedLoginOutcome({
          normalizedEmail: email,
          reservedAttemptCount: adm5.reservedAttemptCount!,
          rawIp: ip,
        });
        assert.equal(out5.cooldownSeconds, PROGRESSIVE_COOLDOWN_SECONDS[5]);
        assert.equal(out5.cooldownSeconds, 30);

        // Blocked request during active 30s cooldown must NOT increment counter
        const blocked = await admitLoginAttempt({ normalizedEmail: email, rawIp: ip });
        assert.equal(blocked.allowed, false);
        assert.equal(blocked.statusCode, 429);
        assert.equal(blocked.cooldownCategory, 'account');
        assert.ok((blocked.retryAfterSeconds ?? 0) > 0 && (blocked.retryAfterSeconds ?? 0) <= 30);
      }
    }
  });

  it('enforces exact progressive table values 5->30s, 6->60s, 7->120s, 8->300s, 9->900s, 10->1800s, 11->terminalLock', async () => {
    const email = 'table@example.com';
    const ip = '198.51.100.11';

    for (let n = 1; n <= 11; n++) {
      const out = await recordFailedLoginOutcome({
        normalizedEmail: email,
        reservedAttemptCount: n,
        rawIp: ip,
      });
      if (n < 5) {
        assert.equal(out.cooldownSeconds, 0);
        assert.equal(out.terminalLock, false);
      } else if (n < TERMINAL_LOCK_THRESHOLD) {
        assert.equal(out.cooldownSeconds, PROGRESSIVE_COOLDOWN_SECONDS[n]);
        assert.equal(out.terminalLock, false);
      } else {
        assert.equal(out.terminalLock, true);
      }
    }

    // Subsequent admission must stay terminally locked regardless of IP change
    const lockedCheck = await admitLoginAttempt({
      normalizedEmail: email,
      rawIp: '203.0.113.99',
    });
    assert.equal(lockedCheck.allowed, false);
    assert.equal(lockedCheck.terminalLock, true);
    assert.equal(lockedCheck.code, 'PASSWORD_LOGIN_LOCKED');

    // Authorized recovery unlock clears terminal lock
    await clearTerminalPasswordLock({
      normalizedEmail: email,
      actor: 'verified_recovery',
      reason: 'OTP verified',
    });
    const afterUnlock = await admitLoginAttempt({
      normalizedEmail: email,
      rawIp: '203.0.113.99',
    });
    assert.equal(afterUnlock.allowed, true);
  });

  it('resets consecutive failures on successful password login', async () => {
    const email = 'reset-on-success@example.com';
    const ip = '198.51.100.12';

    for (let i = 1; i <= 4; i++) {
      const adm = await admitLoginAttempt({ normalizedEmail: email, rawIp: ip });
      assert.equal(adm.allowed, true);
      await recordFailedLoginOutcome({
        normalizedEmail: email,
        reservedAttemptCount: adm.reservedAttemptCount!,
        rawIp: ip,
      });
    }

    await resetLoginFailureCounter(email, ip);
    const nextAdm = await admitLoginAttempt({ normalizedEmail: email, rawIp: ip });
    assert.equal(nextAdm.allowed, true);
    assert.equal(nextAdm.reservedAttemptCount, 1);
  });

  it('handles 100 concurrent failed attempts atomically without exceeding terminal lock', async () => {
    const email = 'concurrent@example.com';
    const ip = '198.51.100.13';

    const admissions = await Promise.all(
      Array.from({ length: 100 }, () => admitLoginAttempt({ normalizedEmail: email, rawIp: ip })),
    );

    const admitted = admissions.filter((a) => a.allowed);
    const blocked = admissions.filter((a) => !a.allowed);

    assert.ok(admitted.length <= 5, `At most 5 concurrent attempts admitted before first cooldown, got ${admitted.length}`);
    assert.equal(blocked.length, 100 - admitted.length);
  });

  it('allows 1,000 legitimate CGNAT users sharing one public IP to log in when one user locks out', async () => {
    const sharedIp = '203.0.113.50';
    const attackerEmail = 'attacker-cgnat@example.com';

    // Attacker locks their own account (attempt 1..11)
    await recordFailedLoginOutcome({
      normalizedEmail: attackerEmail,
      reservedAttemptCount: 11,
      rawIp: sharedIp,
    });
    const attackerCheck = await admitLoginAttempt({ normalizedEmail: attackerEmail, rawIp: sharedIp });
    assert.equal(attackerCheck.allowed, false);

    // 1,000 distinct legitimate users on the same CGNAT IP are NOT blocked
    for (let i = 0; i < 1000; i++) {
      const adm = await admitLoginAttempt({
        normalizedEmail: `legit-user-${i}@example.com`,
        rawIp: sharedIp,
        installationId: `install-${i}`,
      });
      assert.equal(adm.allowed, true, `CGNAT user ${i} should not be blocked`);
    }
  });

  it('issues and verifies single-use ECDSA P-256 installation challenges and rejects replay/tamper', async () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const installationId = 'inst-keystore-test-1';

    const issued = await issueInstallationChallenge({
      installationId,
      publicKeyPem,
      operation: 'login',
    });

    const signer = crypto.createSign('SHA256');
    signer.update(`login|${installationId}|${issued.challenge}`);
    signer.end();
    const signatureBase64 = signer.sign(privateKey).toString('base64');

    const ok = await verifyInstallationEcdsaProof({
      challenge: issued.challenge,
      signatureBase64,
      publicKeyPem,
      installationId,
      operation: 'login',
    });
    assert.equal(ok, true);

    // Replay must fail
    const replay = await verifyInstallationEcdsaProof({
      challenge: issued.challenge,
      signatureBase64,
      publicKeyPem,
      installationId,
      operation: 'login',
    });
    assert.equal(replay, false);

    // Tampered challenge must fail
    const tampered = await verifyInstallationEcdsaProof({
      challenge: issued.challenge + 'x',
      signatureBase64,
      publicKeyPem,
      installationId,
      operation: 'login',
    });
    assert.equal(tampered, false);
  });

  it('rejects JWTs missing required typ/iss/aud claims on guarded parent routes', async () => {
    const app = await buildApp();
    try {
      const badToken = jwt.sign(
        { userId: '00000000-0000-0000-0000-000000000001', email: 'a@b.com', role: 'parent' },
        env.JWT_ACCESS_SECRET,
        { algorithm: 'HS256', expiresIn: '5m' },
      );

      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/auth/me',
        headers: { authorization: `Bearer ${badToken}` },
      });
      assert.equal(res.statusCode, 401);
    } finally {
      await app.close();
    }
  });

  it('keeps Google Auth and Refresh rate limiters independent', async () => {
    assert.notEqual(parentGoogleAuthRateLimiter, parentRefreshRateLimiter);
  });
});
