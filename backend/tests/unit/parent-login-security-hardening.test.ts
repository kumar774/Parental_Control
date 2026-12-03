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
  checkChallengeIssuanceAdmission,
  checkRefreshSessionLimit,
  setLifecycleCapacityForTest,
  getActiveLifecycleCountsForTest,
  acquireLoginProcessingSlot,
  acquireChallengeProcessingSlot,
  resetLoginSecurityMemoryForTest,
  setLoginSecurityClockForTest,
  normalizeIpForRateLimit,
  PROGRESSIVE_COOLDOWN_SECONDS,
  TERMINAL_LOCK_THRESHOLD,
  NONEXISTENT_TERMINAL_RETENTION_MS,
  INSTALLATION_BINDING_TTL_MS,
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

  it('14. installation binding uses 365d rolling inactivity expiry, renews on valid activity, ignores invalid activity, and expires cleanly', async () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const { publicKey: roguePub } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const roguePem = roguePub.export({ type: 'spki', format: 'pem' }).toString();
    const installationId = 'inst-retention-test-1';

    const c1 = await issueInstallationChallenge({ installationId, publicKeyPem, operation: 'login' });
    assert.ok(c1);
    const s1 = crypto.createSign('SHA256').update(`login|${installationId}|${c1.challenge}`).sign(privateKey, 'base64');
    assert.equal(
      await verifyInstallationEcdsaProof({ challenge: c1.challenge, signatureBase64: s1, publicKeyPem, installationId, operation: 'login' }),
      true,
    );

    // Advance 100 days (>65 days elapsed, <300 days remaining) -> valid proof renews expiry by +365d
    fakeNowMs += 100 * 24 * 60 * 60 * 1000;
    const c2 = await issueInstallationChallenge({ installationId, publicKeyPem, operation: 'login' });
    assert.ok(c2);
    const s2 = crypto.createSign('SHA256').update(`login|${installationId}|${c2.challenge}`).sign(privateKey, 'base64');
    assert.equal(
      await verifyInstallationEcdsaProof({ challenge: c2.challenge, signatureBase64: s2, publicKeyPem, installationId, operation: 'login' }),
      true,
    );

    // Advance 300 more days (<365d from c2, >365d from c1): rogue key must STILL be rejected because c2 renewed expiry!
    fakeNowMs += 300 * 24 * 60 * 60 * 1000;
    assert.equal(await issueInstallationChallenge({ installationId, publicKeyPem: roguePem, operation: 'login' }), null);

    // Advance past full 365d inactivity without valid proof -> binding expires cleanly
    fakeNowMs += INSTALLATION_BINDING_TTL_MS + 1000;
    const c3 = await issueInstallationChallenge({ installationId, publicKeyPem: roguePem, operation: 'login' });
    assert.ok(c3, 'Expired inactive binding should allow clean re-establishment');
  });

  it('15. unknown-email activates bounded 7-day terminal-equivalent restriction on 11th failure and decays after 7 days', async () => {
    const email = 'unknown-terminal@example.test';
    const ip = '198.51.100.44';

    for (let n = 1; n <= 10; n++) {
      const adm = await admitLoginAttempt({ normalizedEmail: email, rawIp: ip });
      assert.equal(adm.allowed, true);
      const out = await completeLoginReservation({
        reservationId: adm.reservationId,
        normalizedEmail: email,
        outcome: 'failed_password',
        rawIp: ip,
      });
      if (out.cooldownSeconds > 0) fakeNowMs += (out.cooldownSeconds + 1) * 1000;
    }

    const adm11 = await admitLoginAttempt({ normalizedEmail: email, rawIp: ip });
    assert.equal(adm11.allowed, true);
    const out11 = await completeLoginReservation({
      reservationId: adm11.reservationId,
      normalizedEmail: email,
      outcome: 'failed_password',
      rawIp: ip,
    });
    assert.equal(out11.terminalLock, true);

    // Active within 7 days -> blocked with PASSWORD_LOGIN_LOCKED without extending restriction
    fakeNowMs += 2 * 24 * 60 * 60 * 1000;
    const blocked = await admitLoginAttempt({ normalizedEmail: email, rawIp: ip });
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.terminalLock, true);
    assert.equal(blocked.code, 'PASSWORD_LOGIN_LOCKED');

    // After full 7-day retention -> decays cleanly
    fakeNowMs += NONEXISTENT_TERMINAL_RETENTION_MS + 1000;
    const afterExpiry = await admitLoginAttempt({ normalizedEmail: email, rawIp: ip });
    assert.equal(afterExpiry.allowed, true);
    assert.equal(afterExpiry.remainingBeforeNextCooldown, 5);
  });

  it('16. installation 10th failure near end of 5m window still enforces full 300s cooldown without retriggering after expiry', async () => {
    const instId = 'inst-exact-cooldown-1';
    const ip = '198.51.100.55';

    // 9 failures spread across 4m50s (near end of 5m window)
    for (let i = 1; i <= 9; i++) {
      const adm = await admitLoginAttempt({ normalizedEmail: `u${i}@example.test`, rawIp: ip, installationId: instId });
      assert.equal(adm.allowed, true);
      await completeLoginReservation({
        reservationId: adm.reservationId,
        normalizedEmail: `u${i}@example.test`,
        outcome: 'failed_password',
        rawIp: ip,
        installationId: instId,
      });
      if (i === 1) fakeNowMs += 280 * 1000; // jump to 4m40s into window
    }

    // 10th failure at 4m40s -> must activate FULL 300s restriction (not remaining 20s!)
    const adm10 = await admitLoginAttempt({ normalizedEmail: 'u10@example.test', rawIp: ip, installationId: instId });
    assert.equal(adm10.allowed, true);
    await completeLoginReservation({
      reservationId: adm10.reservationId,
      normalizedEmail: 'u10@example.test',
      outcome: 'failed_password',
      rawIp: ip,
      installationId: instId,
    });

    const duringBlock = await admitLoginAttempt({ normalizedEmail: 'other@example.test', rawIp: ip, installationId: instId });
    assert.equal(duringBlock.allowed, false);
    assert.equal(duringBlock.code, 'INSTALLATION_RATE_LIMITED');
    assert.equal(duringBlock.retryAfterSeconds, 300);

    // Repeated blocked requests must not extend 300s cooldown; after 301s it must allow again
    fakeNowMs += 150 * 1000;
    const stillBlocked = await admitLoginAttempt({ normalizedEmail: 'other2@example.test', rawIp: ip, installationId: instId });
    assert.equal(stillBlocked.allowed, false);
    assert.equal(stillBlocked.retryAfterSeconds, 150);

    fakeNowMs += 151 * 1000;
    const afterCooldown = await admitLoginAttempt({ normalizedEmail: 'other3@example.test', rawIp: ip, installationId: instId });
    assert.equal(afterCooldown.allowed, true);
  });

  it('17. HMAC rotation continuity preserves unknown-email state, installation bindings, and challenge replay across key change', async () => {
    const origKey = process.env.IDENTIFIER_RATE_LIMIT_KEY;
    const origPrev = process.env.IDENTIFIER_RATE_LIMIT_PREVIOUS_KEY;
    const key1 = '1111111111111111111111111111111111111111111111111111111111111111';
    const key2 = '2222222222222222222222222222222222222222222222222222222222222222';
    try {
      process.env.IDENTIFIER_RATE_LIMIT_KEY = key1;
      delete process.env.IDENTIFIER_RATE_LIMIT_PREVIOUS_KEY;

      const email = 'rotate-unknown@example.test';
      const ip = '198.51.100.77';
      for (let i = 1; i <= 4; i++) {
        const adm = await admitLoginAttempt({ normalizedEmail: email, rawIp: ip });
        assert.equal(adm.allowed, true);
        await completeLoginReservation({ reservationId: adm.reservationId, normalizedEmail: email, outcome: 'failed_password', rawIp: ip });
      }

      const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      const { publicKey: roguePub } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
      const roguePem = roguePub.export({ type: 'spki', format: 'pem' }).toString();
      const instId = 'inst-rotate-1';
      const ch = await issueInstallationChallenge({ installationId: instId, publicKeyPem: pubPem, operation: 'login' });
      assert.ok(ch);
      const sig = crypto.createSign('SHA256').update(`login|${instId}|${ch.challenge}`).sign(privateKey, 'base64');
      assert.equal(await verifyInstallationEcdsaProof({ challenge: ch.challenge, signatureBase64: sig, publicKeyPem: pubPem, installationId: instId, operation: 'login' }), true);

      // Rotate HMAC key1 -> key2 (with key1 as previous)
      process.env.IDENTIFIER_RATE_LIMIT_KEY = key2;
      process.env.IDENTIFIER_RATE_LIMIT_PREVIOUS_KEY = key1;

      // 5th failure on unknown email must trigger 30s cooldown (continuity of 4 prior attempts!)
      const adm5 = await admitLoginAttempt({ normalizedEmail: email, rawIp: ip });
      assert.equal(adm5.allowed, true);
      const out5 = await completeLoginReservation({ reservationId: adm5.reservationId, normalizedEmail: email, outcome: 'failed_password', rawIp: ip });
      assert.equal(out5.cooldownSeconds, 30);

      // Rogue key for same installationId must STILL be rejected after rotation
      assert.equal(await issueInstallationChallenge({ installationId: instId, publicKeyPem: roguePem, operation: 'login' }), null);

      // Previously consumed challenge must STILL be rejected as replay after rotation
      assert.equal(await verifyInstallationEcdsaProof({ challenge: ch.challenge, signatureBase64: sig, publicKeyPem: pubPem, installationId: instId, operation: 'login' }), false);
    } finally {
      if (origKey !== undefined) process.env.IDENTIFIER_RATE_LIMIT_KEY = origKey; else delete process.env.IDENTIFIER_RATE_LIMIT_KEY;
      if (origPrev !== undefined) process.env.IDENTIFIER_RATE_LIMIT_PREVIOUS_KEY = origPrev; else delete process.env.IDENTIFIER_RATE_LIMIT_PREVIOUS_KEY;
    }
  });

  it('18. CGNAT per-installation challenge quota & per-session refresh quota isolate unrelated users', async () => {
    const sharedIp = '203.0.113.88';
    for (let i = 0; i < 15; i++) {
      const ok = await checkChallengeIssuanceAdmission({ installationId: 'noisy-inst', rawIp: sharedIp });
      assert.equal(ok.allowed, true);
    }
    const noisyBlocked = await checkChallengeIssuanceAdmission({ installationId: 'noisy-inst', rawIp: sharedIp });
    assert.equal(noisyBlocked.allowed, false);
    assert.equal(noisyBlocked.statusCode, 429);

    // Unrelated installation on same IP still succeeds
    const cleanAllowed = await checkChallengeIssuanceAdmission({ installationId: 'clean-inst', rawIp: sharedIp });
    assert.equal(cleanAllowed.allowed, true);

    // Per-session refresh quota
    for (let i = 0; i < 30; i++) {
      assert.equal((await checkRefreshSessionLimit('sid-noisy')).allowed, true);
    }
    assert.equal((await checkRefreshSessionLimit('sid-noisy')).allowed, false);
    assert.equal((await checkRefreshSessionLimit('sid-clean')).allowed, true);
  });

  it('19. full-lifecycle Login & Challenge capacity leases enforce 503 on exhaustion and release on all paths without leaks', async () => {
    const app = await buildApp();
    try {
      setLifecycleCapacityForTest({ loginMax: 1, challengeMax: 1 });

      // Hold the single Login slot -> incoming HTTP /login must return 503 AUTH_SERVICE_BUSY
      const heldLogin = acquireLoginProcessingSlot();
      assert.ok(heldLogin);
      assert.equal(acquireLoginProcessingSlot(), null);

      const busyLoginRes = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email: 'busy@example.test', password: 'SomePassword!123' },
      });
      assert.equal(busyLoginRes.statusCode, 503);
      assert.equal(busyLoginRes.json().code, 'AUTH_SERVICE_BUSY');

      // Double-release is idempotent and never goes negative
      heldLogin.release();
      heldLogin.release();
      assert.equal(getActiveLifecycleCountsForTest().login, 0);

      // Early-return paths (400 bad payload, 401/429 failed login) must release slots cleanly
      const badRes = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email: 'not-an-email', password: '' },
      });
      assert.equal(badRes.statusCode, 400);
      assert.equal(getActiveLifecycleCountsForTest().login, 0);

      // Hold the single Challenge slot -> incoming HTTP /challenge must return 503 AUTH_SERVICE_BUSY
      const heldChal = acquireChallengeProcessingSlot();
      assert.ok(heldChal);
      const { publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      const busyChalRes = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/challenge',
        payload: {
          installationId: 'inst-busy-test',
          publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
          operation: 'login',
        },
      });
      assert.equal(busyChalRes.statusCode, 503);
      assert.equal(busyChalRes.json().code, 'AUTH_SERVICE_BUSY');

      heldChal.release();
      heldChal.release();
      assert.equal(getActiveLifecycleCountsForTest().challenge, 0);

      // Normal challenge succeeds and releases slot
      const okChalRes = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/challenge',
        payload: {
          installationId: 'inst-ok-test',
          publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
          operation: 'login',
        },
      });
      assert.equal(okChalRes.statusCode, 200);
      assert.equal(getActiveLifecycleCountsForTest().challenge, 0);
    } finally {
      setLifecycleCapacityForTest(null);
      await app.close();
    }
  });
});
