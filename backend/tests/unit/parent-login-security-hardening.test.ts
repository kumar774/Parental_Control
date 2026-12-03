import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import {
  admitLoginAttempt,
  completeLoginReservation,
  clearTerminalPasswordLock,
  issueInstallationChallenge,
  verifyInstallationEcdsaProof,
  resetLoginSecurityMemoryForTest,
  setLoginSecurityClockForTest,
  normalizeIpForRateLimit,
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
  let fakeNowMs = 1_750_000_000_000;

  beforeEach(async () => {
    fakeNowMs = 1_750_000_000_000;
    setLoginSecurityClockForTest(() => fakeNowMs);
    resetLoginSecurityMemoryForTest();
    await resetParentRateLimitsForTest();
  });

  afterEach(() => {
    setLoginSecurityClockForTest(null);
  });

  it('1. reservation-based lifecycle: non-password outcomes never increment failed_attempts', async () => {
    const email = 'non-password@example.com';
    const ip = '198.51.100.10';

    const nonPasswordOutcomes = [
      'invalid_proof',
      'challenge_required',
      'overload',
      'db_error',
      'cancelled',
      'internal_error',
      'aborted',
    ] as const;

    for (const outcome of nonPasswordOutcomes) {
      const adm = await admitLoginAttempt({ normalizedEmail: email, rawIp: ip });
      assert.equal(adm.allowed, true, `Should admit before ${outcome}`);
      const res = await completeLoginReservation({
        reservationId: adm.reservationId,
        normalizedEmail: email,
        outcome,
        rawIp: ip,
      });
      assert.equal(res.cooldownSeconds, 0);
      assert.equal(res.terminalLock, false);
    }

    // Verify account still has full 5 attempts remaining before cooldown
    const checkAfterNonPassword = await admitLoginAttempt({ normalizedEmail: email, rawIp: ip });
    assert.equal(checkAfterNonPassword.allowed, true);
    assert.equal(checkAfterNonPassword.remainingBeforeNextCooldown, 5);

    // Idempotent duplicate completion must not fail or increment
    const dup = await completeLoginReservation({
      reservationId: '00000000-0000-0000-0000-000000000001',
      normalizedEmail: email,
      outcome: 'aborted',
      rawIp: ip,
    });
    assert.equal(dup.terminalLock, false);
  });

  it('2. enforces exact progressive table 1..11+ with 11th attempt allowed after 30m cooldown and terminal lock on 11th failure', async () => {
    const email = 'table@example.com';
    const ip = '198.51.100.11';

    // Attempts 1..4 -> no cooldown
    for (let n = 1; n <= 4; n++) {
      const adm = await admitLoginAttempt({ normalizedEmail: email, rawIp: ip });
      assert.equal(adm.allowed, true);
      const out = await completeLoginReservation({
        reservationId: adm.reservationId,
        normalizedEmail: email,
        outcome: 'failed_password',
        rawIp: ip,
      });
      assert.equal(out.remainingBeforeNextCooldown, 5 - n);
      assert.equal(out.cooldownSeconds, 0);
      assert.equal(out.terminalLock, false);
    }

    // Attempts 5..10 -> 30, 60, 120, 300, 900, 1800
    for (let n = 5; n <= 10; n++) {
      const adm = await admitLoginAttempt({ normalizedEmail: email, rawIp: ip });
      assert.equal(adm.allowed, true, `Attempt ${n} should be admitted after prior cooldown`);
      const out = await completeLoginReservation({
        reservationId: adm.reservationId,
        normalizedEmail: email,
        outcome: 'failed_password',
        rawIp: ip,
      });
      const expectedCooldown = PROGRESSIVE_COOLDOWN_SECONDS[n]!;
      assert.equal(out.remainingBeforeNextCooldown, 0);
      assert.equal(out.cooldownSeconds, expectedCooldown);
      assert.equal(out.terminalLock, false);

      // Blocked request during active cooldown must NOT increment counter or extend cooldown
      const blocked = await admitLoginAttempt({ normalizedEmail: email, rawIp: ip });
      assert.equal(blocked.allowed, false);
      assert.equal(blocked.statusCode, 429);
      assert.equal(blocked.cooldownCategory, 'account');
      assert.equal(Boolean(blocked.terminalLock), false);

      // Advance clock past cooldown (note: < 24h retention so counter is preserved)
      fakeNowMs += (expectedCooldown + 1) * 1000;
    }

    // 11th attempt MUST be admitted after 1800s cooldown expires
    const adm11 = await admitLoginAttempt({ normalizedEmail: email, rawIp: '203.0.113.77' });
    assert.equal(adm11.allowed, true, '11th attempt must be permitted after 30m cooldown');
    const out11 = await completeLoginReservation({
      reservationId: adm11.reservationId,
      normalizedEmail: email,
      outcome: 'failed_password',
      rawIp: '203.0.113.77',
    });
    assert.equal(out11.remainingBeforeNextCooldown, 0);
    assert.equal(out11.terminalLock, true);

    // Subsequent admission must stay terminally locked regardless of IP change or advancing 48h
    fakeNowMs += 48 * 60 * 60 * 1000;
    const lockedCheck = await admitLoginAttempt({ normalizedEmail: email, rawIp: '203.0.113.99' });
    assert.equal(lockedCheck.allowed, false);
    assert.equal(lockedCheck.terminalLock, true);
    assert.equal(lockedCheck.code, 'PASSWORD_LOGIN_LOCKED');

    // Authorized recovery unlock clears terminal lock
    await clearTerminalPasswordLock({
      normalizedEmail: email,
      actor: 'verified_recovery',
      reason: 'OTP verified',
    });
    const afterUnlock = await admitLoginAttempt({ normalizedEmail: email, rawIp: '203.0.113.99' });
    assert.equal(afterUnlock.allowed, true);
  });

  it('3. correct 11th password after 30m cooldown succeeds and resets state without terminal lock', async () => {
    const email = 'eleventh-success@example.com';
    const ip = '198.51.100.12';

    for (let n = 1; n <= 10; n++) {
      const adm = await admitLoginAttempt({ normalizedEmail: email, rawIp: ip });
      assert.equal(adm.allowed, true);
      const out = await completeLoginReservation({
        reservationId: adm.reservationId,
        normalizedEmail: email,
        outcome: 'failed_password',
        rawIp: ip,
      });
      if (out.cooldownSeconds > 0) {
        fakeNowMs += (out.cooldownSeconds + 1) * 1000;
      }
    }

    const adm11 = await admitLoginAttempt({ normalizedEmail: email, rawIp: ip });
    assert.equal(adm11.allowed, true);
    const success = await completeLoginReservation({
      reservationId: adm11.reservationId,
      normalizedEmail: email,
      outcome: 'succeeded',
      rawIp: ip,
    });
    assert.equal(success.remainingBeforeNextCooldown, 5);
    assert.equal(success.terminalLock, false);
  });

  it('4. out-of-order stale failure after successful login cannot re-increment counter (reset_generation guard)', async () => {
    const email = 'stale-race@example.com';
    const ip = '198.51.100.14';

    const slowAdm = await admitLoginAttempt({ normalizedEmail: email, rawIp: ip });
    const fastAdm = await admitLoginAttempt({ normalizedEmail: email, rawIp: ip });
    assert.equal(slowAdm.allowed, true);
    assert.equal(fastAdm.allowed, true);

    // Fast request succeeds first -> bumps resetGeneration
    await completeLoginReservation({
      reservationId: fastAdm.reservationId,
      normalizedEmail: email,
      outcome: 'succeeded',
      rawIp: ip,
    });

    // Slow request finishes later with failed_password -> must be ignored due to stale resetGeneration
    await completeLoginReservation({
      reservationId: slowAdm.reservationId,
      normalizedEmail: email,
      outcome: 'failed_password',
      rawIp: ip,
    });
    const nextAdmAfterStale = await admitLoginAttempt({ normalizedEmail: email, rawIp: ip });
    assert.equal(nextAdmAfterStale.allowed, true);
    assert.equal(nextAdmAfterStale.remainingBeforeNextCooldown, 5);
  });

  it('5. handles 100 concurrent admission attempts atomically within pending budget', async () => {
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

  it('6. allows 1,000 legitimate CGNAT users sharing one public IP to log in when one user locks out', async () => {
    const sharedIp = '203.0.113.50';
    const attackerEmail = 'attacker-cgnat@example.com';

    for (let n = 1; n <= 11; n++) {
      const adm = await admitLoginAttempt({ normalizedEmail: attackerEmail, rawIp: sharedIp });
      assert.equal(adm.allowed, true);
      const out = await completeLoginReservation({
        reservationId: adm.reservationId,
        normalizedEmail: attackerEmail,
        outcome: 'failed_password',
        rawIp: sharedIp,
      });
      if (out.cooldownSeconds > 0) {
        fakeNowMs += (out.cooldownSeconds + 1) * 1000;
      }
    }

    const attackerCheck = await admitLoginAttempt({ normalizedEmail: attackerEmail, rawIp: sharedIp });
    assert.equal(attackerCheck.allowed, false);
    assert.equal(attackerCheck.terminalLock, true);

    for (let i = 0; i < 1000; i++) {
      const adm = await admitLoginAttempt({
        normalizedEmail: `legit-user-${i}@example.com`,
        rawIp: sharedIp,
        installationId: `install-${i}`,
      });
      assert.equal(adm.allowed, true, `CGNAT user ${i} should not be blocked`);
    }
  });

  it('7. normalizes IPv6 addresses to /64 prefixes safely', () => {
    assert.equal(normalizeIpForRateLimit('2001:db8:85a3::1'), '2001:0db8:85a3:0000::/64');
    assert.equal(normalizeIpForRateLimit('2001:db8:85a3:0:abcd::99'), '2001:0db8:85a3:0000::/64');
    assert.equal(normalizeIpForRateLimit('::ffff:192.0.2.10'), '192.0.2.10');
  });

  it('8. issues and verifies single-use ECDSA P-256 challenges, enforces public-key pinning, and rejects replay/tamper', async () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const installationId = 'inst-keystore-test-1';

    const issued = await issueInstallationChallenge({
      installationId,
      publicKeyPem,
      operation: 'login',
    });
    assert.ok(issued, 'Valid P-256 key should issue challenge');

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

    // Different keypair for same pinned installationId must be rejected
    const { publicKey: roguePub } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const roguePem = roguePub.export({ type: 'spki', format: 'pem' }).toString();
    const pinnedReject = await issueInstallationChallenge({
      installationId,
      publicKeyPem: roguePem,
      operation: 'login',
    });
    assert.equal(pinnedReject, null, 'Mismatched key for pinned installation must be rejected');
  });

  it('9. rejects JWTs missing required typ/iss/aud claims on guarded parent routes', async () => {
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

  it('10. keeps Google Auth and Refresh rate limiters independent', async () => {
    assert.notEqual(parentGoogleAuthRateLimiter, parentRefreshRateLimiter);
  });

  it('11. rejects stale or expired successful reservations with authorized: false', async () => {
    const email = 'stale-success@example.com';
    const ip = '198.51.100.19';

    const adm1 = await admitLoginAttempt({ normalizedEmail: email, rawIp: ip });
    const adm2 = await admitLoginAttempt({ normalizedEmail: email, rawIp: ip });
    assert.equal(adm1.allowed, true);
    assert.equal(adm2.allowed, true);

    // adm2 succeeds first, bumping resetGeneration and aborting pending reservations
    const out2 = await completeLoginReservation({
      reservationId: adm2.reservationId,
      normalizedEmail: email,
      outcome: 'succeeded',
      rawIp: ip,
    });
    assert.equal(out2.authorized, true);

    // adm1 completes later -> must NOT authorize session issuance
    const out1 = await completeLoginReservation({
      reservationId: adm1.reservationId,
      normalizedEmail: email,
      outcome: 'succeeded',
      rawIp: ip,
    });
    assert.equal(out1.authorized, false);

    // Expired reservation must NOT authorize session issuance
    const adm3 = await admitLoginAttempt({ normalizedEmail: email, rawIp: ip });
    assert.equal(adm3.allowed, true);
    fakeNowMs += 31_000;
    const out3 = await completeLoginReservation({
      reservationId: adm3.reservationId,
      normalizedEmail: email,
      outcome: 'succeeded',
      rawIp: ip,
    });
    assert.equal(out3.authorized, false);
  });

  it('12. invalid ECDSA signature neither binds installationId nor consumes challenge nonce', async () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const { publicKey: secondPub, privateKey: secondPriv } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const secondPubPem = secondPub.export({ type: 'spki', format: 'pem' }).toString();
    const installationId = 'inst-order-test-1';

    const issued = await issueInstallationChallenge({
      installationId,
      publicKeyPem,
      operation: 'login',
    });
    assert.ok(issued);

    // Attempt with invalid signature first -> must fail without pinning key or consuming nonce
    const badVerify = await verifyInstallationEcdsaProof({
      challenge: issued.challenge,
      signatureBase64: Buffer.from('invalid-sig').toString('base64'),
      publicKeyPem,
      installationId,
      operation: 'login',
    });
    assert.equal(badVerify, false);

    // Now the real signature for the same challenge must still succeed
    const signer = crypto.createSign('SHA256');
    signer.update(`login|${installationId}|${issued.challenge}`);
    signer.end();
    const goodSig = signer.sign(privateKey).toString('base64');

    const goodVerify = await verifyInstallationEcdsaProof({
      challenge: issued.challenge,
      signatureBase64: goodSig,
      publicKeyPem,
      installationId,
      operation: 'login',
    });
    assert.equal(goodVerify, true);

    // Also verify second installation wasn't poisoned by a failed bad-signature probe using secondPubPem
    const inst2 = 'inst-order-test-2';
    const issued2 = await issueInstallationChallenge({ installationId: inst2, publicKeyPem: secondPubPem, operation: 'login' });
    assert.ok(issued2);
    const bad2 = await verifyInstallationEcdsaProof({
      challenge: issued2.challenge,
      signatureBase64: Buffer.from('forged').toString('base64'),
      publicKeyPem: secondPubPem,
      installationId: inst2,
      operation: 'login',
    });
    assert.equal(bad2, false);
    const s2 = crypto.createSign('SHA256');
    s2.update(`login|${inst2}|${issued2.challenge}`);
    s2.end();
    assert.equal(
      await verifyInstallationEcdsaProof({
        challenge: issued2.challenge,
        signatureBase64: s2.sign(secondPriv).toString('base64'),
        publicKeyPem: secondPubPem,
        installationId: inst2,
        operation: 'login',
      }),
      true,
    );
  });

  it('13. normalizes IPv4-mapped IPv6 hex form uniformly', () => {
    assert.equal(normalizeIpForRateLimit('::ffff:c000:020a'), '192.0.2.10');
    assert.equal(normalizeIpForRateLimit('0:0:0:0:0:ffff:192.0.2.10'), '192.0.2.10');
  });
});
