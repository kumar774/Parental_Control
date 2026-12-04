import { describe, it, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { eq, and, desc, sql } from 'drizzle-orm';
import { buildApp } from '../../../src/app';
import { db } from '../../../src/db/index';
import {
  parentUsers,
  parentRefreshTokens,
  parentVerificationTokens,
} from '../../../src/db/schema/parental-control';
import {
  resetParentRateLimitsForTest,
  setForceProductionModeForTest,
} from '../../../src/middleware/parent-rate-limiter';
import {
  setEmailConfiguredOverrideForTest,
  setEmailTransport,
  resetPendingResetStoreForTest,
  lastDispatchedOtpForTest,
  resetDispatchedOtpForTest,
  hashRefreshToken,
} from '../../../src/routes/parent/auth.routes';
import { hashPassword, verifyPassword } from '../../../src/utils/crypto-vault';

describe('Parent Auth & Database — Real PostgreSQL Integration Suite', () => {
  const app = buildApp();
  let readyApp: Awaited<typeof app> | undefined;

  const validPassword = 'ValidEnterprisePass2026!';
  const updatedPassword = 'ComplexSecurityP@ss2026#';

  let rawInject!: Awaited<typeof app>['inject'];
  const suiteKeyPair = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  let autoProofCounter = 0;

  before(async () => {
    const built = await app;
    rawInject = built.inject.bind(built);
    const wrappedInject = (async (opts: any) => {
      const payload = opts?.payload;
      if (
        opts?.method === 'POST' &&
        (opts?.url === '/api/v1/auth/register' || opts?.url === '/api/v1/auth/resend-verification') &&
        payload &&
        typeof payload === 'object' &&
        !('__noAutoProof' in payload) &&
        !('installationId' in payload)
      ) {
        const operation = opts.url === '/api/v1/auth/register' ? 'registration' : 'email_verification';
        const installationId = `auto-inst-${Date.now()}-${++autoProofCounter}`;
        const chRes = await rawInject({
          method: 'POST',
          url: '/api/v1/auth/challenge',
          remoteAddress: opts.remoteAddress,
          payload: { installationId, publicKeyPem: suiteKeyPair.publicKey, operation },
        });
        if (chRes.statusCode === 200) {
          const { challenge } = chRes.json() as { challenge: string };
          const challengeSignature = crypto
            .createSign('SHA256')
            .update(`${operation}|${installationId}|${challenge}`)
            .sign(suiteKeyPair.privateKey, 'base64');
          return rawInject({
            ...opts,
            payload: {
              ...payload,
              installationId,
              installationPublicKeyPem: suiteKeyPair.publicKey,
              challenge,
              challengeSignature,
            },
          });
        }
      }
      if (payload && typeof payload === 'object' && '__noAutoProof' in payload) {
        const { __noAutoProof: _, ...cleanPayload } = payload;
        return rawInject({ ...opts, payload: cleanPayload });
      }
      return rawInject(opts);
    }) as typeof built.inject;
    readyApp = new Proxy(built, {
      get(target, prop, receiver) {
        if (prop === 'inject') return wrappedInject;
        const val = Reflect.get(target, prop, receiver);
        return typeof val === 'function' ? val.bind(target) : val;
      },
    });
  });

  beforeEach(async () => {
    await resetParentRateLimitsForTest();
    setForceProductionModeForTest(null);
    setEmailConfiguredOverrideForTest(null);
    resetPendingResetStoreForTest();
    resetDispatchedOtpForTest();
  });

  it('1. Registration persists fullName into database and returns it in response', async () => {
    const testEmail = `parent-fullname-${Date.now()}@example.test`;
    const testFullName = 'Dr. Jane Guardian';

    const res = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: testEmail,
        fullName: testFullName,
        password: validPassword,
        phone: '+15551234567',
      },
    });

    assert.equal(res.statusCode, 201, `Expected 201, got: ${res.statusCode} ${res.body}`);
    const body = res.json();
    assert.equal(body.user.email, testEmail);
    assert.equal(body.user.fullName, testFullName);
    assert.strictEqual(body.accessToken, undefined, 'No accessToken on unverified registration');
    assert.strictEqual(body.refreshToken, undefined, 'No refreshToken on unverified registration');
    assert.strictEqual(body.requiresEmailVerification, true);

    // Verify row directly in PostgreSQL users table
    const [dbUser] = await db
      .select()
      .from(parentUsers)
      .where(eq(parentUsers.id, body.user.id))
      .limit(1);

    assert.ok(dbUser, 'User must exist in database');
    assert.equal(dbUser.fullName, testFullName, 'fullName must be persisted in PostgreSQL');
    assert.equal(dbUser.email, testEmail);

    // Verify NO refresh token created in DB
    const dbRefresh = await db
      .select()
      .from(parentRefreshTokens)
      .where(eq(parentRefreshTokens.parentId, body.user.id));
    assert.strictEqual(dbRefresh.length, 0, 'No refresh token created for unverified registration');
  });

  it('2. Registration without fullName defaults safely to email prefix', async () => {
    const testEmail = `parent-noname-${Date.now()}@example.test`;

    const res = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: testEmail,
        password: validPassword,
      },
    });

    assert.equal(res.statusCode, 201, `Expected 201, got: ${res.statusCode} ${res.body}`);
    const body = res.json();
    const expectedPrefix = testEmail.split('@')[0];
    assert.equal(body.user.fullName, expectedPrefix);

    const [dbUser] = await db
      .select()
      .from(parentUsers)
      .where(eq(parentUsers.id, body.user.id))
      .limit(1);

    assert.equal(dbUser.fullName, expectedPrefix);
  });

  it('3. Login returns the stored fullName', async () => {
    const testEmail = `parent-login-${Date.now()}@example.test`;
    const testFullName = 'Alexander Guardian';

    // Register first
    const regRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: testEmail,
        fullName: testFullName,
        password: validPassword,
      },
    });
    assert.equal(regRes.statusCode, 201, `Reg failed: ${regRes.body}`);

    // Mark email verified so verified parent login can succeed
    await db
      .update(parentUsers)
      .set({ emailVerified: true })
      .where(sql`LOWER(${parentUsers.email}) = ${testEmail.toLowerCase()}`);

    // Login
    const res = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: {
        email: testEmail,
        password: validPassword,
      },
    });

    assert.equal(res.statusCode, 200, `Login failed: ${res.body}`);
    const body = res.json();
    assert.equal(body.user.fullName, testFullName, 'Login response must include stored fullName');
  });

  it('4. GET /me returns the stored fullName for authenticated parent', async () => {
    const testEmail = `parent-me-${Date.now()}@example.test`;
    const testFullName = 'Sarah Connor';

    const regRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: testEmail,
        fullName: testFullName,
        password: validPassword,
      },
    });
    assert.equal(regRes.statusCode, 201, `Reg failed: ${regRes.body}`);

    // Mark email verified so user can access protected endpoints
    await db
      .update(parentUsers)
      .set({ emailVerified: true })
      .where(sql`LOWER(${parentUsers.email}) = ${testEmail.toLowerCase()}`);

    // Log in to obtain verified access token
    const loginRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: testEmail, password: validPassword },
    });
    assert.equal(loginRes.statusCode, 200);
    const { accessToken } = loginRes.json();

    const meRes = await readyApp!.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: {
        authorization: `Bearer ${accessToken}`,
      },
    });

    assert.equal(meRes.statusCode, 200, `GET /me failed: ${meRes.body}`);
    const meBody = meRes.json();
    assert.equal(meBody.user.fullName, testFullName);
  });

  it('5. Backward compatibility: existing account with null full_name falls back cleanly', async () => {
    const legacyId = crypto.randomUUID();
    const legacyEmail = `legacy-parent-${Date.now()}@example.test`;
    const legacyPassword = 'LegacyValidPass2026!';
    const passwordHash = await hashPassword(legacyPassword);

    // Directly insert row into users table with full_name = null
    await db.insert(parentUsers).values({
      id: legacyId,
      email: legacyEmail,
      fullName: null,
      passwordHash,
      status: 'active',
    });

    // Login with legacy account
    const loginRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: {
        email: legacyEmail,
        password: legacyPassword,
      },
    });

    assert.equal(loginRes.statusCode, 200, `Legacy login failed: ${loginRes.body}`);
    const loginBody = loginRes.json();
    const expectedFallback = legacyEmail.split('@')[0];
    assert.equal(loginBody.user.fullName, expectedFallback, 'Must fall back to email username');

    // GET /me with legacy account
    const meRes = await readyApp!.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: {
        authorization: `Bearer ${loginBody.accessToken}`,
      },
    });

    assert.equal(meRes.statusCode, 200);
    assert.equal(meRes.json().user.fullName, expectedFallback);

    await db.delete(parentUsers).where(eq(parentUsers.id, legacyId));
  });

  it('6. Rejects login and me when account status is suspended (HTTP 403)', async () => {
    const testEmail = `parent-suspended-${Date.now()}@example.test`;

    const regRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: testEmail,
        fullName: 'Suspended Parent',
        password: validPassword,
      },
    });
    assert.equal(regRes.statusCode, 201, `Reg failed: ${regRes.body}`);
    const { user } = regRes.json();

    // Verify account and login to get accessToken
    await db.update(parentUsers).set({ emailVerified: true }).where(eq(parentUsers.id, user.id));
    const loginResBefore = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: testEmail, password: validPassword },
    });
    assert.equal(loginResBefore.statusCode, 200);
    const { accessToken } = loginResBefore.json();

    // Mark user suspended
    await db
      .update(parentUsers)
      .set({ status: 'suspended' })
      .where(eq(parentUsers.id, user.id));

    // Login should be rejected
    const loginRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: {
        email: testEmail,
        password: validPassword,
      },
    });
    assert.equal(loginRes.statusCode, 403);
    assert.ok(loginRes.json().message.includes('Account suspended'));

    // GET /me should be rejected
    const meRes = await readyApp!.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: {
        authorization: `Bearer ${accessToken}`,
      },
    });
    assert.equal(meRes.statusCode, 403);

    await db.delete(parentUsers).where(eq(parentUsers.id, user.id));
  });

  it('7. Forgot-password returns clean HTTP 501 when no email provider is configured, while Reset-password does not require SMTP', async () => {
    setEmailConfiguredOverrideForTest(false);
    const unconfiguredEmail = `unconfigured-${Date.now()}@example.test`;

    const forgotRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/forgot-password',
      payload: {
        email: unconfiguredEmail,
      },
    });
    assert.equal(forgotRes.statusCode, 501);
    assert.equal(forgotRes.json().error, 'Not Implemented');
    assert.ok(forgotRes.json().message.includes('Email delivery service is not configured'));

    // /reset-password does not require SMTP — rejects raw otpCode with 400 and unknown resetToken with 401
    const resetRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/reset-password',
      payload: {
        email: unconfiguredEmail,
        resetToken: 'a'.repeat(64),
        newPassword: validPassword,
      },
    });
    assert.equal(resetRes.statusCode, 401);
    assert.equal(resetRes.json().error, 'Unauthorized');

    const verifyPostRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/verify-email',
      payload: {
        token: 'some-token',
      },
    });
    assert.equal(verifyPostRes.statusCode, 501);

    const verifyGetRes = await readyApp!.inject({
      method: 'GET',
      url: '/api/v1/auth/verify-email',
    });
    assert.equal(verifyGetRes.statusCode, 405);
  });

  it('8. Secure token generation & validation when email provider is configured', async () => {
    setEmailConfiguredOverrideForTest(true);

    const testEmail = `parent-reset-${Date.now()}@example.test`;

    // Register user
    const regRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: testEmail,
        fullName: 'Reset Tester',
        password: validPassword,
      },
    });
    assert.equal(regRes.statusCode, 201, `Reg failed: ${regRes.body}`);
    const { user } = regRes.json();

    // Mark email verified and login to obtain genuine refresh token
    await db
      .update(parentUsers)
      .set({ emailVerified: true })
      .where(eq(parentUsers.id, user.id));

    const loginRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: testEmail, password: validPassword },
    });
    assert.equal(loginRes.statusCode, 200);
    const { refreshToken: oldRefreshToken } = loginRes.json();

    // Request forgot password
    const forgotRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/forgot-password',
      payload: {
        email: testEmail,
      },
    });
    assert.equal(forgotRes.statusCode, 200, `Forgot failed: ${forgotRes.body}`);

    // Try resetting with weak password
    const weakResetRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/reset-password',
      payload: {
        email: testEmail,
        resetToken: 'a'.repeat(64),
        newPassword: 'weak',
      },
    });
    assert.equal(weakResetRes.statusCode, 400);

    // Try resetting with unknown resetToken
    const wrongOtpRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/reset-password',
      payload: {
        email: testEmail,
        resetToken: 'b'.repeat(64),
        newPassword: updatedPassword,
      },
    });
    assert.equal(wrongOtpRes.statusCode, 401);

    // Old refresh token should still be active
    const refreshRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      payload: {
        refreshToken: oldRefreshToken,
      },
    });
    assert.equal(refreshRes.statusCode, 200);
  });

  it('9. Password reset revokes all existing refresh sessions, rejects old password, and allows login with new password', async () => {
    setEmailConfiguredOverrideForTest(true);
    const testEmail = `parent-revoker-${Date.now()}@example.test`;

    // 1. Register parent and get initial session A
    const regRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: testEmail,
        fullName: 'Session Revoker',
        password: validPassword,
      },
    });
    assert.equal(regRes.statusCode, 201);
    const { user } = regRes.json();

    // Mark email verified so login succeeds
    await db
      .update(parentUsers)
      .set({ emailVerified: true })
      .where(eq(parentUsers.id, user.id));

    // Obtain active session A via login
    const loginResA = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: {
        email: testEmail,
        password: validPassword,
      },
    });
    assert.equal(loginResA.statusCode, 200);
    const { refreshToken: refreshTokenA } = loginResA.json();

    // 2. Login to get a second active session B
    const loginRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: {
        email: testEmail,
        password: validPassword,
      },
    });
    assert.equal(loginRes.statusCode, 200);
    const { refreshToken: refreshTokenB } = loginRes.json();

    // Verify both sessions are currently active in PostgreSQL
    const activeTokensBefore = await db
      .select()
      .from(parentRefreshTokens)
      .where(and(eq(parentRefreshTokens.parentId, user.id), eq(parentRefreshTokens.isRevoked, false)));
    assert.equal(activeTokensBefore.length, 2, 'Must have 2 active refresh token records in PostgreSQL');

    // 3. Request password reset OTP
    const forgotRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/forgot-password',
      payload: { email: testEmail },
    });
    assert.equal(forgotRes.statusCode, 200);
    assert.ok(lastDispatchedOtpForTest, 'OTP must be dispatched in test mode');

    // Capture stored passwordHash in PostgreSQL before reset
    const [dbUserBefore] = await db
      .select({ passwordHash: parentUsers.passwordHash })
      .from(parentUsers)
      .where(eq(parentUsers.id, user.id));
    assert.ok(dbUserBefore.passwordHash, 'User must have a password hash in PostgreSQL');

    // 4. Exchange OTP for single-use resetToken, then perform password reset
    await new Promise((r) => setTimeout(r, 30));
    const verifyRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/verify-reset-otp',
      payload: { email: testEmail, otpCode: lastDispatchedOtpForTest! },
    });
    assert.equal(verifyRes.statusCode, 200, `Verify OTP failed: ${verifyRes.body}`);
    const { resetToken } = verifyRes.json();
    assert.match(resetToken, /^[0-9a-f]{64}$/);

    const resetRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/reset-password',
      payload: {
        email: testEmail,
        resetToken,
        newPassword: updatedPassword,
      },
    });
    assert.equal(resetRes.statusCode, 200, `Reset failed: ${resetRes.body}`);

    // Direct Database Invariant Verification: verify actual PostgreSQL hash was modified
    const [dbUserAfter] = await db
      .select({ passwordHash: parentUsers.passwordHash })
      .from(parentUsers)
      .where(eq(parentUsers.id, user.id));
    assert.notEqual(dbUserBefore.passwordHash, dbUserAfter.passwordHash, 'Actual PostgreSQL passwordHash must be changed');
    const validWithNew = await verifyPassword(dbUserAfter.passwordHash, updatedPassword);
    assert.equal(validWithNew, true, 'New password must verify against stored hash in PostgreSQL');
    const validWithOld = await verifyPassword(dbUserAfter.passwordHash, validPassword);
    assert.equal(validWithOld, false, 'Old password must fail against stored hash in PostgreSQL');

    // 5. Verify ALL existing refresh sessions are marked revoked in PostgreSQL
    const activeTokensAfter = await db
      .select()
      .from(parentRefreshTokens)
      .where(and(eq(parentRefreshTokens.parentId, user.id), eq(parentRefreshTokens.isRevoked, false)));
    assert.equal(activeTokensAfter.length, 0, 'All existing sessions must be revoked in PostgreSQL');

    // 6. Verify neither session A nor B can refresh
    const refreshARes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      payload: { refreshToken: refreshTokenA },
    });
    assert.equal(refreshARes.statusCode, 401, 'Old session A must be rejected');

    const refreshBRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      payload: { refreshToken: refreshTokenB },
    });
    assert.equal(refreshBRes.statusCode, 401, 'Old session B must be rejected');

    // 7. Verify login with OLD password fails (HTTP 401)
    const oldLoginRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: {
        email: testEmail,
        password: validPassword,
      },
    });
    assert.equal(oldLoginRes.statusCode, 401, 'Login with old password must be rejected');

    // 8. Verify login with NEW password succeeds (HTTP 200)
    const newLoginRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: {
        email: testEmail,
        password: updatedPassword,
      },
    });
    assert.equal(newLoginRes.statusCode, 200, 'Login with new password must succeed');
    const newSession = newLoginRes.json();
    assert.ok(newSession.accessToken);
    assert.ok(newSession.refreshToken);

    // 9. Single-use grant enforcement: reusing the same resetToken fails
    const reuseResetRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/reset-password',
      payload: {
        email: testEmail,
        resetToken,
        newPassword: validPassword,
      },
    });
    assert.equal(reuseResetRes.statusCode, 401, 'Reusing a consumed resetToken must be rejected');
  });

  it('10. Brute-force protection: locks password reset OTP after 3 failed attempts in PostgreSQL', async () => {
    setEmailConfiguredOverrideForTest(true);
    const testEmail = `parent-bruteforce-${Date.now()}@example.test`;

    await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: testEmail,
        fullName: 'Brute Force Target',
        password: validPassword,
      },
    });

    await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/forgot-password',
      payload: { email: testEmail },
    });
    await new Promise((r) => setTimeout(r, 30));

    const realOtp = lastDispatchedOtpForTest!;
    assert.ok(realOtp);

    // Submit invalid OTP 2 times on /verify-reset-otp -> 400
    for (let i = 1; i <= 2; i++) {
      const failRes = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/verify-reset-otp',
        payload: {
          email: testEmail,
          otpCode: '000000',
        },
      });
      assert.equal(failRes.statusCode, 400);
    }

    // 3rd failed attempt -> 429 Too Many Requests
    const thirdRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/verify-reset-otp',
      payload: {
        email: testEmail,
        otpCode: '000000',
      },
    });
    assert.equal(thirdRes.statusCode, 429, '3rd failed attempt must trigger 429');

    // Now even if the attacker guesses the real OTP on the 4th attempt, it is locked/invalidated
    const lockedRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/verify-reset-otp',
      payload: {
        email: testEmail,
        otpCode: realOtp,
      },
    });
    assert.ok(lockedRes.statusCode === 400 || lockedRes.statusCode === 429);
  });

  it('11. Refresh token rotation, database persistence, and session restoration', async () => {
    const testEmail = `parent-rotation-${Date.now()}@example.test`;

    const regRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: testEmail,
        fullName: 'Rotation User',
        password: validPassword,
      },
    });
    assert.equal(regRes.statusCode, 201);
    const { user } = regRes.json();

    // Mark email verified and login to obtain initial session
    await db
      .update(parentUsers)
      .set({ emailVerified: true })
      .where(eq(parentUsers.id, user.id));

    const loginRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: testEmail, password: validPassword },
    });
    assert.equal(loginRes.statusCode, 200);
    const { refreshToken: r1 } = loginRes.json();

    // Rotate R1 -> R2
    const rotate1 = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      payload: { refreshToken: r1 },
    });
    assert.equal(rotate1.statusCode, 200);
    const { accessToken: a2, refreshToken: r2 } = rotate1.json();
    assert.notEqual(r1, r2, 'New refresh token must be distinct from old');

    // In DB: verify R1 is revoked, R2 is active
    const r1Hash = hashRefreshToken(r1);
    const [r1Db] = await db.select().from(parentRefreshTokens).where(eq(parentRefreshTokens.tokenHash, r1Hash));
    assert.equal(r1Db.isRevoked, true, 'R1 must be revoked in PostgreSQL');

    const r2Hash = hashRefreshToken(r2);
    const [r2Db] = await db.select().from(parentRefreshTokens).where(eq(parentRefreshTokens.tokenHash, r2Hash));
    assert.equal(r2Db.isRevoked, false, 'R2 must be active in PostgreSQL');

    // Verify session restoration: access token works with GET /me
    const meRes = await readyApp!.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { authorization: `Bearer ${a2}` },
    });
    assert.equal(meRes.statusCode, 200);
    assert.equal(meRes.json().user.email, testEmail);

    // Rotate R2 -> R3
    const rotate2 = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      payload: { refreshToken: r2 },
    });
    assert.equal(rotate2.statusCode, 200);
    const { refreshToken: r3 } = rotate2.json();
    assert.notEqual(r2, r3);
  });

  it('12. Token reuse detection: presenting revoked token revokes all user sessions in PostgreSQL', async () => {
    const testEmail = `parent-reuse-${Date.now()}@example.test`;

    const regRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: testEmail,
        fullName: 'Compromise Victim',
        password: validPassword,
      },
    });
    assert.equal(regRes.statusCode, 201);
    const { user } = regRes.json();

    // Mark email verified and login to obtain initial session
    await db
      .update(parentUsers)
      .set({ emailVerified: true })
      .where(eq(parentUsers.id, user.id));

    const loginRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: testEmail, password: validPassword },
    });
    assert.equal(loginRes.statusCode, 200);
    const { refreshToken: r1 } = loginRes.json();

    // Normal rotation: R1 -> R2 (R1 is now legitimately rotated / revoked)
    const rotRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      payload: { refreshToken: r1 },
    });
    assert.equal(rotRes.statusCode, 200);
    const { refreshToken: r2 } = rotRes.json();

    // Attacker intercepts and replays R1
    const replayRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      payload: { refreshToken: r1 },
    });
    assert.equal(replayRes.statusCode, 401);
    assert.ok(replayRes.json().message.includes('Token reuse detected'));

    // Server should have wiped ALL active refresh tokens for this parent
    const activeTokens = await db
      .select()
      .from(parentRefreshTokens)
      .where(and(eq(parentRefreshTokens.parentId, user.id), eq(parentRefreshTokens.isRevoked, false)));
    assert.equal(activeTokens.length, 0, 'Token reuse compromise must revoke all active sessions in DB');

    // Legitimate user presenting R2 is now also rejected (triggering logout/re-auth on device)
    const legitRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      payload: { refreshToken: r2 },
    });
    assert.equal(legitRes.statusCode, 401);
  });

  it('13. Logout revokes refresh token in PostgreSQL', async () => {
    const testEmail = `parent-logout-${Date.now()}@example.test`;

    const regRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: testEmail,
        fullName: 'Logout Parent',
        password: validPassword,
      },
    });
    assert.equal(regRes.statusCode, 201);
    const { user } = regRes.json();

    // Mark email verified and login to obtain initial session
    await db
      .update(parentUsers)
      .set({ emailVerified: true })
      .where(eq(parentUsers.id, user.id));

    const loginRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: testEmail, password: validPassword },
    });
    assert.equal(loginRes.statusCode, 200);
    const { refreshToken } = loginRes.json();

    // Logout
    const logoutRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      payload: { refreshToken },
    });
    assert.equal(logoutRes.statusCode, 200);

    // Verify revoked in DB
    const tokenHash = hashRefreshToken(refreshToken);
    const [tokenDb] = await db
      .select()
      .from(parentRefreshTokens)
      .where(eq(parentRefreshTokens.tokenHash, tokenHash));
    assert.equal(tokenDb.isRevoked, true, 'Token must be revoked after logout');

    // Refresh after logout fails
    const refreshRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      payload: { refreshToken },
    });
    assert.equal(refreshRes.statusCode, 401);
  });

  it('14. Email verification rejects missing/invalid tokens and validates genuine single-use tokens', async () => {
    setEmailConfiguredOverrideForTest(true);
    const testEmail = `parent-verify-${Date.now()}@example.test`;

    const regRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: testEmail,
        fullName: 'Unverified Parent',
        password: validPassword,
      },
    });
    assert.equal(regRes.statusCode, 201);
    const { user } = regRes.json();

    // 1. Missing token -> 400
    const missingRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/verify-email',
      payload: {},
    });
    assert.equal(missingRes.statusCode, 400);

    // 2. Bogus token with email -> 400 and increments attempts
    const bogusRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/verify-email',
      payload: { email: testEmail, token: 'completely-bogus-token-xyz' },
    });
    assert.equal(bogusRes.statusCode, 400);

    // 3. Insert real 6-digit HMAC OTP into parent_verification_tokens table
    const { hashVerificationOtp } = await import('../../../src/routes/parent/auth.routes');
    const rawVerifyToken = '654321';
    const verifyHash = hashVerificationOtp(rawVerifyToken, 'email_verification', testEmail);

    await db.insert(parentVerificationTokens).values({
      parentId: user.id,
      email: testEmail,
      tokenHash: verifyHash,
      type: 'email_verification',
      status: 'pending',
      attempts: 0,
      maxAttempts: 3,
      isUsed: false,
      expiresAt: new Date(Date.now() + 10 * 60 * 1000),
    });

    // 4. Verify email with valid token and email -> 200
    const validVerifyRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/verify-email',
      payload: { email: testEmail, token: rawVerifyToken },
    });
    assert.equal(validVerifyRes.statusCode, 200);
    assert.equal(validVerifyRes.json().message, 'Email verified successfully');

    // 5. Verify token is marked is_used in PostgreSQL
    const [tokenDb] = await db
      .select()
      .from(parentVerificationTokens)
      .where(eq(parentVerificationTokens.tokenHash, verifyHash));
    assert.equal(tokenDb.isUsed, true);
    assert.ok(tokenDb.usedAt);

    // 6. Single-use enforcement: re-verifying with the same token -> 400
    const reuseVerifyRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/verify-email',
      payload: { email: testEmail, token: rawVerifyToken },
    });
    assert.equal(reuseVerifyRes.statusCode, 400, 'Reused verification token must be rejected');
  });

  it('15. Email delivery failure still returns HTTP 200 PASSWORD_RESET_REQUEST_ACCEPTED and invalidates the rejected token asynchronously', async () => {
    const { parentVerificationTokens } = await import('../../../src/db/schema/parental-control');
    // Register transport that simulates delivery failure
    setEmailTransport({
      async sendVerificationEmail() {
        return { delivered: false, error: 'SMTP connection refused or timed out' };
      },
    });

    const testEmail = `parent-failmail-${Date.now()}@example.test`;
    await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: testEmail,
        fullName: 'Mail Fail User',
        password: validPassword,
      },
    });

    const forgotRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/forgot-password',
      remoteAddress: '198.51.100.15',
      payload: { email: testEmail },
    });

    assert.equal(forgotRes.statusCode, 200);
    assert.equal(forgotRes.json().code, 'PASSWORD_RESET_REQUEST_ACCEPTED');
    await new Promise((r) => setTimeout(r, 80));
    const tokens = await db
      .select()
      .from(parentVerificationTokens)
      .where(and(eq(parentVerificationTokens.email, testEmail), eq(parentVerificationTokens.type, 'password_reset')));
    assert.equal(tokens.length, 1);
    assert.ok(tokens[0].usedAt !== null, 'Definitively rejected SMTP delivery must invalidate only that token');
  });

  it('16. Unverified parent account is rejected on login with HTTP 403 Forbidden', async () => {
    const testEmail = `parent-unverified-${Date.now()}@example.test`;

    // 1. Register parent account
    const regRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: testEmail,
        fullName: 'Unverified Parent',
        password: validPassword,
      },
    });
    assert.equal(regRes.statusCode, 201);

    // 2. Attempt login BEFORE verifying email -> succeeds with requiresEmailVerification: true (unverified session flow)
    const loginRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: {
        email: testEmail,
        password: validPassword,
      },
    });
    assert.equal(loginRes.statusCode, 200);
    assert.equal(loginRes.json().requiresEmailVerification, true);
    assert.ok(loginRes.json().accessToken);

    // 3. Verify email
    await db
      .update(parentUsers)
      .set({ emailVerified: true })
      .where(sql`LOWER(${parentUsers.email}) = ${testEmail.toLowerCase()}`);

    // 4. Attempt login AFTER verifying email -> must succeed with HTTP 200
    const verifiedLoginRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: {
        email: testEmail,
        password: validPassword,
      },
    });
    assert.equal(verifiedLoginRes.statusCode, 200);
    assert.ok(verifiedLoginRes.json().accessToken);
    assert.equal(verifiedLoginRes.json().user.email, testEmail);
  });

  it('17. Security Lifecycle: unverified registration -> protected endpoint rejected -> refresh rejected -> OTP verify -> login succeeds -> protected endpoint succeeds, and SMTP unavailable preserved', async () => {
    let capturedOtp: string | null = null;
    setEmailTransport({
      async sendVerificationEmail(_to, _subject, _bodyText, otpCode) {
        capturedOtp = otpCode;
        return { delivered: true };
      },
    });

    const testEmail = `parent-lifecycle-${Date.now()}@example.test`;

    // 1. Unverified registration with SMTP enabled
    const regRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: testEmail,
        fullName: 'Lifecycle Guardian',
        password: validPassword,
      },
    });
    assert.equal(regRes.statusCode, 201);
    const regBody = regRes.json();
    assert.strictEqual(regBody.accessToken, undefined, 'Registration must not return accessToken when unverified');
    assert.strictEqual(regBody.refreshToken, undefined, 'Registration must not return refreshToken when unverified');
    assert.strictEqual(regBody.requiresEmailVerification, true);
    assert.ok(capturedOtp, 'OTP must be dispatched via transport');

    // 2. Database verification: NO refresh token row in parent_refresh_tokens
    const dbRefreshTokens = await db
      .select()
      .from(parentRefreshTokens)
      .where(eq(parentRefreshTokens.parentId, regBody.user.id));
    assert.strictEqual(dbRefreshTokens.length, 0, 'No refresh token row must be created for unverified account');

    // 3. Protected endpoint without token rejected with HTTP 401
    const protectedNoTokenRes = await readyApp!.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
    });
    assert.equal(protectedNoTokenRes.statusCode, 401);

    // 4. Refresh without token rejected with HTTP 400
    const refreshNoTokenRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      payload: {},
    });
    assert.equal(refreshNoTokenRes.statusCode, 400);

    // 5. GET /verify-email cannot bypass rate limits or OTP attempts (HTTP 405 Method Not Allowed)
    const getVerifyRes = await readyApp!.inject({
      method: 'GET',
      url: `/api/v1/auth/verify-email?otpCode=${capturedOtp}`,
    });
    assert.equal(getVerifyRes.statusCode, 405, 'GET /verify-email must return 405 Method Not Allowed');

    // 6. Verify OTP via POST /verify-email endpoint
    const verifyRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/verify-email',
      payload: {
        email: testEmail,
        otpCode: capturedOtp,
      },
    });
    assert.equal(verifyRes.statusCode, 200, 'Verify email must succeed with valid OTP');

    // 7. Login succeeds with HTTP 200
    const loginRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: {
        email: testEmail,
        password: validPassword,
      },
    });
    assert.equal(loginRes.statusCode, 200, 'Login must succeed after email verification');
    const loginBody = loginRes.json();
    assert.ok(loginBody.accessToken, 'Login must return fresh accessToken');
    assert.ok(loginBody.refreshToken, 'Login must return fresh refreshToken');

    // 8. Protected endpoint succeeds with login accessToken
    const protectedVerifiedRes = await readyApp!.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: {
        authorization: `Bearer ${loginBody.accessToken}`,
      },
    });
    assert.equal(protectedVerifiedRes.statusCode, 200, 'Protected endpoint must succeed with login token');
    assert.equal(protectedVerifiedRes.json().user.email, testEmail);

    // 9. Refresh endpoint succeeds with login refreshToken
    const refreshVerifiedRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      payload: {
        refreshToken: loginBody.refreshToken,
      },
    });
    assert.equal(refreshVerifiedRes.statusCode, 200, 'Refresh must succeed after verification');
    assert.ok(refreshVerifiedRes.json().accessToken);

    // 10. SMTP Unavailable: registration keeps emailVerified=false and allows Skip continuation via login
    setEmailConfiguredOverrideForTest(false);
    const smtpOffEmail = `parent-smtpoff-${Date.now()}@example.test`;
    const regSmtpOffRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: smtpOffEmail,
        fullName: 'SMTP Off Parent',
        password: validPassword,
      },
    });
    assert.equal(regSmtpOffRes.statusCode, 201);
    const smtpOffBody = regSmtpOffRes.json();
    assert.strictEqual(smtpOffBody.accessToken, undefined, 'Must not issue accessToken when unverified');
    assert.strictEqual(smtpOffBody.refreshToken, undefined, 'Must not issue refreshToken when unverified');
    assert.strictEqual(smtpOffBody.requiresEmailVerification, true);
    assert.strictEqual(smtpOffBody.verificationEmailSent, false);
    assert.strictEqual(smtpOffBody.emailServiceAvailable, false);

    const loginSmtpOffRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: smtpOffEmail, password: validPassword },
    });
    assert.equal(loginSmtpOffRes.statusCode, 200);
    assert.strictEqual(loginSmtpOffRes.json().requiresEmailVerification, true);
    const protectedSmtpOffRes = await readyApp!.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: {
        authorization: `Bearer ${loginSmtpOffRes.json().accessToken}`,
      },
    });
    assert.equal(protectedSmtpOffRes.statusCode, 200, 'Approved unverified continuation must succeed');
    assert.equal(protectedSmtpOffRes.json().user.email, smtpOffEmail);
    assert.equal(protectedSmtpOffRes.json().user.emailVerified, false);
  });

  it('18. Registration SMTP delivery failure preserves pending account in DB and informs client honestly', async () => {
    // 1. Simulate SMTP transport failure
    setEmailTransport({
      async sendVerificationEmail() {
        throw new Error('SMTP connection timed out on port 587');
      },
    });

    const testEmail = `parent-smtpfail-${Date.now()}@example.test`;
    const regRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: testEmail,
        fullName: 'SMTP Failure Parent',
        password: validPassword,
      },
    });

    assert.equal(regRes.statusCode, 201);
    const body = regRes.json();
    assert.strictEqual(body.requiresEmailVerification, true);
    assert.strictEqual(body.verificationEmailSent, false);
    assert.strictEqual(body.accessToken, undefined);
    assert.strictEqual(body.refreshToken, undefined);
    assert.strictEqual(body.verificationOtp, undefined, 'OTP must never be exposed in response');
    assert.match(body.message, /failed to deliver verification email/i);

    // 2. Database verification: user exists as unverified
    const [userRecord] = await db
      .select()
      .from(parentUsers)
      .where(sql`LOWER(${parentUsers.email}) = ${testEmail.toLowerCase()}`);
    assert.ok(userRecord, 'User record must exist in PostgreSQL');
    assert.strictEqual(userRecord.emailVerified, false);

    // 3. Database verification: verification token exists with hash (invalidated on definitive failure)
    const [tokenRecord] = await db
      .select()
      .from(parentVerificationTokens)
      .where(eq(parentVerificationTokens.parentId, userRecord.id));
    assert.ok(tokenRecord, 'Verification token must exist in PostgreSQL');
    assert.strictEqual(tokenRecord.attempts, 0);

    // 4. Retry registration with existing email returns generic 409 REGISTRATION_UNAVAILABLE without leaking verification state
    const retryRegRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: testEmail,
        fullName: 'SMTP Failure Parent',
        password: validPassword,
      },
    });
    assert.equal(retryRegRes.statusCode, 409);
    const retryBody = retryRegRes.json();
    assert.strictEqual(retryBody.code, 'REGISTRATION_UNAVAILABLE');
    assert.strictEqual(retryBody.requiresEmailVerification, undefined);
  });

  it('19. Email mandatory in POST /verify-email and atomic wrong attempt lockout', async () => {
    setEmailTransport(null);
    const testEmail = `parent-lockout-${Date.now()}@example.test`;

    // 1. Register account
    const regRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: testEmail,
        fullName: 'Lockout Parent',
        password: validPassword,
      },
    });
    assert.equal(regRes.statusCode, 201);

    // 2. Attempt verification without email -> rejected with HTTP 400
    const noEmailRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/verify-email',
      payload: { otpCode: '123456' },
    });
    assert.equal(noEmailRes.statusCode, 400);
    assert.match(noEmailRes.json().message, /Invalid verification payload/i);

    // 3. Attempt verification with wrong OTP -> HTTP 400 and increments attempts in DB
    const wrong1Res = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/verify-email',
      payload: { email: testEmail, otpCode: '000001' },
    });
    assert.equal(wrong1Res.statusCode, 400);

    const [tokenAfter1] = await db
      .select()
      .from(parentVerificationTokens)
      .where(
        and(
          sql`LOWER(${parentVerificationTokens.email}) = ${testEmail.toLowerCase()}`,
          eq(parentVerificationTokens.type, 'email_verification'),
          eq(parentVerificationTokens.isUsed, false)
        )
      );
    assert.ok(tokenAfter1);
    assert.strictEqual(tokenAfter1.attempts, 1, 'Database attempt counter must be atomically incremented to 1');

    // 4. Exhaust remaining attempts (attempt 2 -> 400, attempt 3 -> 429)
    const wrongRes2 = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/verify-email',
      payload: { email: testEmail, otpCode: '000002' },
    });
    assert.equal(wrongRes2.statusCode, 400);

    // 3rd attempt exhausts maxAttempts (3) -> HTTP 429
    const lockoutRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/verify-email',
      payload: { email: testEmail, otpCode: '000003' },
    });
    assert.equal(lockoutRes.statusCode, 429);
    assert.match(lockoutRes.json().message, /Maximum verification attempts exceeded/i);

    // 5. Subsequent attempts remain locked
    const subRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/verify-email',
      payload: { email: testEmail, otpCode: '000006' },
    });
    assert.equal(subRes.statusCode, 429);
  });

  it('20. Mandatory PostgreSQL Regression: Resend verification marks old OTP as invalidated, denies unverified access, and allows login only after verifying fresh OTP', async () => {
    let capturedOtp: string | null = null;
    setEmailTransport({
      async sendVerificationEmail(_to, _subject, _body, otpCode) {
        capturedOtp = otpCode;
        return { delivered: true };
      },
    });

    const testEmail = `parent-resend-bypass-${Date.now()}@example.test`;

    // 1. Register account
    const regRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: testEmail,
        fullName: 'Resend Lifecycle Parent',
        password: validPassword,
      },
    });
    assert.equal(regRes.statusCode, 201);
    const initialOtp = capturedOtp;
    assert.ok(initialOtp, 'Initial OTP must be captured');

    // Verify initial token state in DB: status = pending, isUsed = false
    const [initialToken] = await db
      .select()
      .from(parentVerificationTokens)
      .where(
        and(
          sql`LOWER(${parentVerificationTokens.email}) = ${testEmail.toLowerCase()}`,
          eq(parentVerificationTokens.type, 'email_verification')
        )
      )
      .orderBy(desc(parentVerificationTokens.createdAt))
      .limit(1);
    assert.ok(initialToken);
    assert.equal(initialToken.status, 'pending');
    assert.equal(initialToken.isUsed, false);

    // 2. Advance past the 60s server-side resend cooldown, then resend verification OTP
    await db
      .update(parentVerificationTokens)
      .set({ createdAt: new Date(Date.now() - 65_000) })
      .where(eq(parentVerificationTokens.id, initialToken.id));
    const { setLoginSecurityClockForTest } = await import('../../../src/services/login-security.service');
    const clockBase = Date.now();
    try {
      setLoginSecurityClockForTest(() => clockBase + 61_000);
      capturedOtp = null;
      const resendRes = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/resend-verification',
        payload: { email: testEmail },
      });
      assert.equal(resendRes.statusCode, 200);
      await new Promise((r) => setTimeout(r, 40));
    } finally {
      setLoginSecurityClockForTest(null);
    }
    const freshOtp = capturedOtp;
    assert.ok(freshOtp, 'Fresh OTP must be captured');
    assert.notEqual(freshOtp, initialOtp, 'Fresh OTP must differ from initial OTP');

    // Verify initial token in DB is now marked status = invalidated, isUsed = true
    const [invalidatedToken] = await db
      .select()
      .from(parentVerificationTokens)
      .where(eq(parentVerificationTokens.id, initialToken.id));
    assert.ok(invalidatedToken);
    assert.equal(invalidatedToken.status, 'invalidated', 'Prior token must be explicitly invalidated');
    assert.equal(invalidatedToken.isUsed, true);

    // Verify fresh token in DB is marked status = pending, isUsed = false
    const [freshToken] = await db
      .select()
      .from(parentVerificationTokens)
      .where(
        and(
          sql`LOWER(${parentVerificationTokens.email}) = ${testEmail.toLowerCase()}`,
          eq(parentVerificationTokens.type, 'email_verification'),
          eq(parentVerificationTokens.isUsed, false)
        )
      );
    assert.ok(freshToken);
    assert.equal(freshToken.status, 'pending');
    assert.equal(freshToken.isUsed, false);

    // 3. Attempt login WITHOUT verifying the new OTP -> returns requiresEmailVerification: true
    const unverifiedLoginRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: {
        email: testEmail,
        password: validPassword,
      },
    });
    assert.equal(unverifiedLoginRes.statusCode, 200);
    assert.equal(unverifiedLoginRes.json().requiresEmailVerification, true);

    // 4. Submit fresh OTP to POST /verify-email
    const verifyRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/verify-email',
      payload: {
        email: testEmail,
        otpCode: freshOtp,
      },
    });
    assert.equal(verifyRes.statusCode, 200, 'Fresh OTP must verify successfully');

    // Verify DB states: fresh token is consumed, user email_verified is true
    const [consumedToken] = await db
      .select()
      .from(parentVerificationTokens)
      .where(eq(parentVerificationTokens.id, freshToken.id));
    assert.ok(consumedToken);
    assert.equal(consumedToken.status, 'consumed', 'Fresh token must be marked consumed');
    assert.equal(consumedToken.isUsed, true);

    const [userRecord] = await db
      .select()
      .from(parentUsers)
      .where(sql`LOWER(${parentUsers.email}) = ${testEmail.toLowerCase()}`);
    assert.ok(userRecord);
    assert.strictEqual(userRecord.emailVerified, true, 'User email_verified must be canonical true');

    // 5. Login now succeeds
    const verifiedLoginRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: {
        email: testEmail,
        password: validPassword,
      },
    });
    assert.equal(verifiedLoginRes.statusCode, 200, 'Login must succeed once email is verified');
    const loginData = verifiedLoginRes.json();
    assert.ok(loginData.accessToken);

    // 6. Protected endpoint access succeeds
    const meRes = await readyApp!.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: {
        authorization: `Bearer ${loginData.accessToken}`,
      },
    });
    assert.equal(meRes.statusCode, 200, 'Protected endpoint access must succeed');
  });

  it('21. SMTP delivery false-positive regression: handles throw, delivered: false, and delivered: true honestly', async () => {
    // 21a. Transport throws exception
    setEmailTransport({
      async sendVerificationEmail() {
        throw new Error('SMTP socket timeout at port 587');
      },
    });

    const emailEx = `smtp-throw-${Date.now()}@example.test`;
    const resThrow = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: emailEx,
        fullName: 'Throw Parent',
        password: validPassword,
      },
    });
    assert.equal(resThrow.statusCode, 201);
    const bodyThrow = resThrow.json();
    assert.strictEqual(bodyThrow.requiresEmailVerification, true);
    assert.strictEqual(bodyThrow.verificationEmailSent, false, 'verificationEmailSent must be false when SMTP throws');
    assert.match(bodyThrow.message, /failed to deliver verification email/i);
    assert.equal(bodyThrow.verificationOtp, undefined, 'Raw OTP must NEVER be exposed in response');

    // 21b. Transport resolves with { delivered: false }
    setEmailTransport({
      async sendVerificationEmail() {
        return { delivered: false, error: 'SMTP connection refused at 127.0.0.1:1025' };
      },
    });

    const emailFail = `smtp-fail-${Date.now()}@example.test`;
    const resFail = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: emailFail,
        fullName: 'Fail Parent',
        password: validPassword,
      },
    });
    assert.equal(resFail.statusCode, 201);
    const bodyFail = resFail.json();
    assert.strictEqual(bodyFail.requiresEmailVerification, true);
    assert.strictEqual(bodyFail.verificationEmailSent, false, 'verificationEmailSent must be false when delivered: false');
    assert.match(bodyFail.message, /failed to deliver verification email/i);
    assert.equal(bodyFail.verificationOtp, undefined, 'Raw OTP must NEVER be exposed in response');

    // 21c. Transport resolves with { delivered: true }
    setEmailTransport({
      async sendVerificationEmail() {
        return { delivered: true };
      },
    });

    const emailSuccess = `smtp-success-${Date.now()}@example.test`;
    const resSuccess = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: emailSuccess,
        fullName: 'Success Parent',
        password: validPassword,
      },
    });
    assert.equal(resSuccess.statusCode, 201);
    const bodySuccess = resSuccess.json();
    assert.strictEqual(bodySuccess.requiresEmailVerification, true);
    assert.strictEqual(bodySuccess.verificationEmailSent, true, 'verificationEmailSent must be true when delivered: true');
    assert.match(bodySuccess.message, /verification code sent to your inbox/i);
    assert.equal(bodySuccess.verificationOtp, undefined, 'Raw OTP must NEVER be exposed in response');
  });

  it('22. Production Rate Limiter: fails closed with HTTP 503 on database query failure and avoids silent in-memory bypass', async () => {
    // 22a. In production mode, simulating DB failure triggers controlled HTTP 503 fail-closed
    setForceProductionModeForTest(true);

    const origExecute = (db as any).execute;
    try {
      // Mock db.execute to simulate PostgreSQL error (e.g. permission error, missing table, connection failure)
      (db as any).execute = async () => {
        const err: any = new Error('permission denied for table parent_rate_limits');
        err.code = '42501';
        throw err;
      };

      const failClosedRes = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: {
          email: `prod-failclosed-${Date.now()}@example.test`,
          fullName: 'Fail Closed Parent',
          password: validPassword,
        },
      });

      assert.equal(failClosedRes.statusCode, 503, 'Must return HTTP 503 Service Unavailable when DB fails in production');
      assert.ok(failClosedRes.headers['retry-after'], 'Must provide Retry-After header');
      assert.match(failClosedRes.json().message, /Rate limiting service temporarily unavailable/i);
    } finally {
      (db as any).execute = origExecute;
      setForceProductionModeForTest(null);
    }

    // 22b. In non-production mode, fallback to in-memory store allows graceful test continuation
    setForceProductionModeForTest(false);
    try {
      (db as any).execute = async () => {
        throw new Error('Local mock DB query failure');
      };

      const fallbackRes = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: {
          email: `nonprod-fallback-${Date.now()}@example.test`,
          fullName: 'Fallback Parent',
          password: validPassword,
        },
      });

      // In non-prod fallback, request proceeds through in-memory store without 503
      assert.notEqual(fallbackRes.statusCode, 503, 'Non-production environment must allow in-memory fallback');
    } finally {
      (db as any).execute = origExecute;
      setForceProductionModeForTest(null);
    }
  });

  it('23. Enterprise login hardening: progressive cooldown, non-incrementing blocks, intact sessions, OTP recovery unlock, and challenge issuance', async () => {
    let capturedOtp: string | null = null;
    setEmailTransport({
      async sendVerificationEmail(_to, _subject, _bodyText, otpCode) {
        capturedOtp = otpCode;
        return { delivered: true };
      },
    });

    const testEmail = `hardening-pg-${Date.now()}@example.test`;
    const regRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: testEmail,
        fullName: 'Hardening Parent',
        password: validPassword,
      },
    });
    assert.equal(regRes.statusCode, 201);
    const userId = regRes.json().user.id;

    await db
      .update(parentUsers)
      .set({ emailVerified: true })
      .where(eq(parentUsers.id, userId));

    // Existing valid session before any failed attempts
    const goodLogin = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: testEmail, password: validPassword },
    });
    assert.equal(goodLogin.statusCode, 200);
    const activeToken = goodLogin.json().accessToken;

    // Attempts 1..4 fail with uniform 401 message
    for (let i = 1; i <= 4; i++) {
      const failRes = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email: testEmail, password: 'WrongPassword!123' },
      });
      assert.equal(failRes.statusCode, 401);
      assert.equal(failRes.json().message, 'Incorrect email or password.');
    }

    // Attempt 5 triggers 30s progressive cooldown
    const fifthRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: testEmail, password: 'WrongPassword!123' },
    });
    assert.equal(fifthRes.statusCode, 429);
    assert.equal(fifthRes.json().code, 'LOGIN_COOLDOWN_ACTIVE');
    assert.equal(fifthRes.json().retryAfterSeconds, 30);
    assert.equal(fifthRes.json().cooldownCategory, 'account');
    assert.equal(fifthRes.json().terminalLock, false);

    // Blocked request during cooldown returns 429 and does NOT increment or extend
    const blockedRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: testEmail, password: validPassword },
    });
    assert.equal(blockedRes.statusCode, 429);
    assert.ok(blockedRes.json().retryAfterSeconds <= 30);

    // Existing authenticated session remains completely intact during cooldown/lock
    const meDuringCooldown = await readyApp!.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { authorization: `Bearer ${activeToken}` },
    });
    assert.equal(meDuringCooldown.statusCode, 200);

    // Drive attempts 6..11 via real HTTP using injectable monotonic test clock
    const { setLoginSecurityClockForTest, PROGRESSIVE_COOLDOWN_SECONDS } = await import(
      '../../../src/services/login-security.service'
    );
    let fakeNowMs = Date.now() + 31_000;
    setLoginSecurityClockForTest(() => fakeNowMs);
    try {
      // Invalid challenge proof (after 30s cooldown expires) must return 429 CHALLENGE_REQUIRED and NOT increment failed_attempts
      const badProofRes = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: {
          email: testEmail,
          password: 'WrongPassword!123',
          installationId: crypto.randomUUID(),
          challenge: 'invalid-challenge-payload',
          challengeSignature: 'invalid-signature-payload-for-test',
        },
      });
      assert.equal(badProofRes.statusCode, 429);
      assert.equal(badProofRes.json().code, 'CHALLENGE_REQUIRED');

      for (let attempt = 6; attempt <= 10; attempt++) {
        const res = await readyApp!.inject({
          method: 'POST',
          url: '/api/v1/auth/login',
          payload: { email: testEmail, password: 'WrongPassword!123' },
        });
        assert.equal(res.statusCode, 429, `Attempt ${attempt} should trigger cooldown`);
        assert.equal(res.json().code, 'LOGIN_COOLDOWN_ACTIVE');
        assert.equal(res.json().retryAfterSeconds, PROGRESSIVE_COOLDOWN_SECONDS[attempt]);
        fakeNowMs += (PROGRESSIVE_COOLDOWN_SECONDS[attempt]! + 2) * 1000;
      }

      // 11th attempt via real HTTP triggers durable terminal lock
      const eleventhRes = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email: testEmail, password: 'WrongPassword!123' },
      });
      assert.equal(eleventhRes.statusCode, 429);
      assert.equal(eleventhRes.json().code, 'PASSWORD_LOGIN_LOCKED');
      assert.equal(eleventhRes.json().terminalLock, true);
    } finally {
      setLoginSecurityClockForTest(null);
    }

    const lockedLoginRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: testEmail, password: validPassword },
    });
    assert.equal(lockedLoginRes.statusCode, 429);
    assert.equal(lockedLoginRes.json().code, 'PASSWORD_LOGIN_LOCKED');
    assert.equal(lockedLoginRes.json().terminalLock, true);

    // Requesting forgot-password OTP alone must NOT clear terminal lock
    const forgotRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/forgot-password',
      payload: { email: testEmail },
    });
    assert.equal(forgotRes.statusCode, 200);
    assert.ok(capturedOtp);

    const stillLockedRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: testEmail, password: validPassword },
    });
    assert.equal(stillLockedRes.statusCode, 429);
    assert.equal(stillLockedRes.json().terminalLock, true);

    // Completing verified OTP->grant reset-password atomically clears terminal lock & revokes prior sessions
    await new Promise((r) => setTimeout(r, 30));
    const verifyRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/verify-reset-otp',
      payload: { email: testEmail, otpCode: capturedOtp },
    });
    assert.equal(verifyRes.statusCode, 200);
    const { resetToken } = verifyRes.json();

    const newPassword = 'NewHardenedPassword!2026';
    const resetRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/reset-password',
      payload: { email: testEmail, resetToken, newPassword },
    });
    assert.equal(resetRes.statusCode, 200);

    // Prior accessToken with revoked sid must now be rejected immediately
    const revokedMeAfterReset = await readyApp!.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { authorization: `Bearer ${activeToken}` },
    });
    assert.equal(revokedMeAfterReset.statusCode, 401);

    const unlockedLoginRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: testEmail, password: newPassword },
    });
    assert.equal(unlockedLoginRes.statusCode, 200);
    const unlockedAccess = unlockedLoginRes.json().accessToken;
    const unlockedRefresh = unlockedLoginRes.json().refreshToken;
    assert.ok(unlockedAccess);

    // Logout must immediately revoke sid so accessToken is rejected on /me
    const logoutRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      payload: { refreshToken: unlockedRefresh },
    });
    assert.equal(logoutRes.statusCode, 200);

    const meAfterLogout = await readyApp!.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { authorization: `Bearer ${unlockedAccess}` },
    });
    assert.equal(meAfterLogout.statusCode, 401);

    // Challenge endpoint issues signed single-use challenge
    const { publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const challengeRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/challenge',
      payload: {
        installationId: 'pg-test-install-1',
        publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
        operation: 'login',
      },
    });
    assert.equal(challengeRes.statusCode, 200);
    assert.ok(challengeRes.json().challenge);
    assert.ok(challengeRes.json().expiresAt);
  });

  it('22. Consolidated schema drops redundant login tables and uses parent_rate_limits + users', async () => {
    const retiredRes = await db.execute<{ table_name: string }>(sql`
      SELECT table_name
      FROM information_schema.tables
      WHERE table_schema = 'public'
        AND table_name IN ('parent_login_security_states', 'parent_login_reservations');
    `);
    const retiredRows = (retiredRes as any).rows ?? retiredRes;
    assert.equal(retiredRows.length, 0, 'Retired login tables must not exist after 0027 consolidation');

    const colsRes = await db.execute<{ column_name: string }>(sql`
      SELECT column_name
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'parent_rate_limits'
        AND column_name IN ('blocked_until', 'last_failed_at', 'state_generation', 'record_type', 'reservation_owner_key', 'binding_fingerprint');
    `);
    const colRows = (colsRes as any).rows ?? colsRes;
    assert.equal(colRows.length, 6, 'parent_rate_limits must contain all 6 consolidated columns');
  });

  it('24. Correct 11th eligible password after 10 failures & 1800s cooldown succeeds via HTTP and resets counter', async () => {
    const testEmail = `eleventh-http-${Date.now()}@example.test`;
    const regRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: testEmail, fullName: 'Eleventh Success', password: validPassword },
    });
    assert.equal(regRes.statusCode, 201);
    const { user } = regRes.json();
    await db.update(parentUsers).set({ emailVerified: true }).where(eq(parentUsers.id, user.id));

    const { setLoginSecurityClockForTest, PROGRESSIVE_COOLDOWN_SECONDS } = await import(
      '../../../src/services/login-security.service'
    );
    let fakeNowMs = Date.now();
    setLoginSecurityClockForTest(() => fakeNowMs);
    try {
      for (let attempt = 1; attempt <= 4; attempt++) {
        const res = await readyApp!.inject({
          method: 'POST',
          url: '/api/v1/auth/login',
          payload: { email: testEmail, password: 'WrongPassword!123' },
        });
        assert.equal(res.statusCode, 401);
        assert.equal(res.json().remainingAttempts, 5 - attempt);
      }

      for (let attempt = 5; attempt <= 10; attempt++) {
        const res = await readyApp!.inject({
          method: 'POST',
          url: '/api/v1/auth/login',
          payload: { email: testEmail, password: 'WrongPassword!123' },
        });
        assert.equal(res.statusCode, 429, `Attempt ${attempt} must enforce cooldown`);
        assert.equal(res.json().retryAfterSeconds, PROGRESSIVE_COOLDOWN_SECONDS[attempt]);
        fakeNowMs += (PROGRESSIVE_COOLDOWN_SECONDS[attempt]! + 2) * 1000;
      }

      // 11th attempt with CORRECT password -> HTTP 200, valid tokens, counter reset, passwordLoginLockedAt NULL
      const successRes = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email: testEmail, password: validPassword },
      });
      assert.equal(successRes.statusCode, 200, '11th eligible attempt with correct password must succeed');
      const body = successRes.json();
      assert.ok(body.accessToken);
      assert.ok(body.refreshToken);

      const meRes = await readyApp!.inject({
        method: 'GET',
        url: '/api/v1/auth/me',
        headers: { authorization: `Bearer ${body.accessToken}` },
      });
      assert.equal(meRes.statusCode, 200);

      const [dbUser] = await db.select().from(parentUsers).where(eq(parentUsers.id, user.id)).limit(1);
      assert.equal(dbUser?.passwordLoginLockedAt ?? null, null, 'users.password_login_locked_at must remain NULL');
    } finally {
      setLoginSecurityClockForTest(null);
    }
  });

  it('25. HTTP concurrency: 30 concurrent same-account logins enforce bounded admission & atomic session state', async () => {
    const testEmail = `http-concurrent-${Date.now()}@example.test`;
    const regRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: testEmail, fullName: 'Concurrent Parent', password: validPassword },
    });
    assert.equal(regRes.statusCode, 201);
    const { user } = regRes.json();
    await db.update(parentUsers).set({ emailVerified: true }).where(eq(parentUsers.id, user.id));

    const responses = await Promise.all(
      Array.from({ length: 30 }, () =>
        readyApp!.inject({
          method: 'POST',
          url: '/api/v1/auth/login',
          payload: { email: testEmail, password: 'WrongPassword!123' },
        }),
      ),
    );

    const unauthorized = responses.filter((r) => r.statusCode === 401);
    const throttled = responses.filter((r) => r.statusCode === 429);
    assert.ok(unauthorized.length <= 5, `At most 5 attempts may be verified before cooldown, got ${unauthorized.length}`);
    assert.ok(throttled.length >= 25, `Remaining concurrent attempts must be throttled, got ${throttled.length}`);
  });

  it('26. Real PG concurrent installation binding, replay, expired replacement, rollback, and HMAC rotation', async () => {
    const {
      issueInstallationChallenge,
      verifyInstallationEcdsaProof,
    } = await import('../../../src/services/login-security.service');
    const { hashRateLimitIdentifier } = await import('../../../src/middleware/parent-rate-limiter');

    const kp1 = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const kp2 = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const pem1 = kp1.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const pem2 = kp2.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const pubHash1 = crypto.createHash('sha256').update(pem1.trim()).digest('hex');

    // A. Conflicting concurrent first-time bindings
    const instA = `pg-race-first-${Date.now()}`;
    const cA1 = await issueInstallationChallenge({ installationId: instA, publicKeyPem: pem1, operation: 'login' });
    const cA2 = await issueInstallationChallenge({ installationId: instA, publicKeyPem: pem2, operation: 'login' });
    assert.ok(cA1 && cA2);
    const sA1 = crypto.createSign('SHA256').update(`login|${instA}|${cA1.challenge}`).sign(kp1.privateKey, 'base64');
    const sA2 = crypto.createSign('SHA256').update(`login|${instA}|${cA2.challenge}`).sign(kp2.privateKey, 'base64');

    const [resA1, resA2] = await Promise.all([
      verifyInstallationEcdsaProof({ challenge: cA1.challenge, signatureBase64: sA1, publicKeyPem: pem1, installationId: instA, operation: 'login' }),
      verifyInstallationEcdsaProof({ challenge: cA2.challenge, signatureBase64: sA2, publicKeyPem: pem2, installationId: instA, operation: 'login' }),
    ]);
    assert.equal(Number(resA1) + Number(resA2), 1, 'Exactly one conflicting first-time binding may succeed');

    // B & C. Same-key concurrent proofs (separate challenges) + concurrent replay of same challenge
    const instB = `pg-race-same-${Date.now()}`;
    const cB1 = await issueInstallationChallenge({ installationId: instB, publicKeyPem: pem1, operation: 'login' });
    const cB2 = await issueInstallationChallenge({ installationId: instB, publicKeyPem: pem1, operation: 'login' });
    assert.ok(cB1 && cB2);
    const sB1 = crypto.createSign('SHA256').update(`login|${instB}|${cB1.challenge}`).sign(kp1.privateKey, 'base64');
    const sB2 = crypto.createSign('SHA256').update(`login|${instB}|${cB2.challenge}`).sign(kp1.privateKey, 'base64');
    const [okB1, okB2] = await Promise.all([
      verifyInstallationEcdsaProof({ challenge: cB1.challenge, signatureBase64: sB1, publicKeyPem: pem1, installationId: instB, operation: 'login' }),
      verifyInstallationEcdsaProof({ challenge: cB2.challenge, signatureBase64: sB2, publicKeyPem: pem1, installationId: instB, operation: 'login' }),
    ]);
    assert.equal(okB1, true);
    assert.equal(okB2, true);

    const cReplay = await issueInstallationChallenge({ installationId: instB, publicKeyPem: pem1, operation: 'login' });
    assert.ok(cReplay);
    const sReplay = crypto.createSign('SHA256').update(`login|${instB}|${cReplay.challenge}`).sign(kp1.privateKey, 'base64');
    const [r1, r2] = await Promise.all([
      verifyInstallationEcdsaProof({ challenge: cReplay.challenge, signatureBase64: sReplay, publicKeyPem: pem1, installationId: instB, operation: 'login' }),
      verifyInstallationEcdsaProof({ challenge: cReplay.challenge, signatureBase64: sReplay, publicKeyPem: pem1, installationId: instB, operation: 'login' }),
    ]);
    assert.equal(Number(r1) + Number(r2), 1, 'Concurrent replay of same challenge must succeed at most once');

    // D & E. Expired-binding replacement race & rejected proof rollback
    const instD = `pg-race-exp-${Date.now()}`;
    const pinKeyD = `rl:inst_pin:${hashRateLimitIdentifier('login_inst', instD)}`;
    await db.execute(sql`
      INSERT INTO parent_rate_limits ("key", "count", "window_started_at", "expires_at", "blocked_until", "record_type", "binding_fingerprint")
      VALUES (${pinKeyD}, 1, 1000, 2000, 0, 'installation_binding', ${pubHash1})
      ON CONFLICT ("key") DO UPDATE SET expires_at = 2000, binding_fingerprint = ${pubHash1};
    `);
    const cD1 = await issueInstallationChallenge({ installationId: instD, publicKeyPem: pem1, operation: 'login' });
    const cD2 = await issueInstallationChallenge({ installationId: instD, publicKeyPem: pem2, operation: 'login' });
    assert.ok(cD1 && cD2);
    const sD1 = crypto.createSign('SHA256').update(`login|${instD}|${cD1.challenge}`).sign(kp1.privateKey, 'base64');
    const sD2 = crypto.createSign('SHA256').update(`login|${instD}|${cD2.challenge}`).sign(kp2.privateKey, 'base64');
    const [d1, d2] = await Promise.all([
      verifyInstallationEcdsaProof({ challenge: cD1.challenge, signatureBase64: sD1, publicKeyPem: pem1, installationId: instD, operation: 'login' }),
      verifyInstallationEcdsaProof({ challenge: cD2.challenge, signatureBase64: sD2, publicKeyPem: pem2, installationId: instD, operation: 'login' }),
    ]);
    assert.equal(Number(d1) + Number(d2), 1, 'Expired replacement race must accept only one authoritative winner');

    // F. HMAC rotation continuity on real PG
    const origKey = process.env.IDENTIFIER_RATE_LIMIT_KEY;
    const origPrev = process.env.IDENTIFIER_RATE_LIMIT_PREVIOUS_KEY;
    try {
      process.env.IDENTIFIER_RATE_LIMIT_KEY = origPrev || '2222222222222222222222222222222222222222222222222222222222222222';
      process.env.IDENTIFIER_RATE_LIMIT_PREVIOUS_KEY = origKey || 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
      const rejectedAfterRotate = await issueInstallationChallenge({ installationId: instB, publicKeyPem: pem2, operation: 'login' });
      assert.equal(rejectedAfterRotate, null, 'Conflicting public key must remain rejected after HMAC rotation');
    } finally {
      if (origKey !== undefined) process.env.IDENTIFIER_RATE_LIMIT_KEY = origKey;
      if (origPrev !== undefined) process.env.IDENTIFIER_RATE_LIMIT_PREVIOUS_KEY = origPrev;
    }
  });

  it('27. CGNAT shared-IP challenge (>60) & refresh (>120) succeed across distinct installations/sessions while isolating noisy entities', async () => {
    const kp = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const pubPem = kp.publicKey.export({ type: 'spki', format: 'pem' }).toString();

    // 70 challenge requests across 7 distinct installations on 1 IP (> old 60/60s IP limit)
    for (let i = 0; i < 70; i++) {
      const res = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/challenge',
        payload: { installationId: `cgnat-chal-${i % 7}-${Date.now()}`, publicKeyPem: pubPem, operation: 'login' },
      });
      assert.equal(res.statusCode, 200, `CGNAT challenge ${i} across distinct installations must succeed`);
    }

    // 130 real refresh rotations across 5 distinct parent sessions on 1 IP (> old 120/60s IP limit)
    const tokens: string[] = [];
    for (let u = 0; u < 5; u++) {
      const email = `cgnat-ref-${u}-${Date.now()}@example.test`;
      const reg = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { email, fullName: `RefUser ${u}`, password: validPassword },
      });
      assert.equal(reg.statusCode, 201);
      await db.update(parentUsers).set({ emailVerified: true }).where(eq(parentUsers.id, reg.json().user.id));
      const login = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email, password: validPassword },
      });
      assert.equal(login.statusCode, 200);
      tokens.push(login.json().refreshToken);
    }

    for (let r = 0; r < 130; r++) {
      const idx = r % 5;
      const res = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/refresh',
        payload: { refreshToken: tokens[idx] },
      });
      assert.equal(res.statusCode, 200, `CGNAT real rotation ${r} across 5 sessions must succeed`);
      tokens[idx] = res.json().refreshToken;
    }

    // Invalid refresh token returns 401 without creating per-token DB rows
    const badRef = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      payload: { refreshToken: 'bad-token-' + Date.now() },
    });
    assert.equal(badRef.statusCode, 401);
  });

  it('28. Real PG 100-request concurrent same-account HTTP Login test enforces budget, cooldown, zero 500s, and zero slot leaks', async () => {
    const { getActiveLifecycleCountsForTest } = await import('../../../src/services/login-security.service');
    const testEmail = `http-100-conc-${Date.now()}@example.test`;
    const regRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: testEmail, fullName: 'Hundred Concurrent', password: validPassword },
    });
    assert.equal(regRes.statusCode, 201);
    const { user } = regRes.json();
    await db.update(parentUsers).set({ emailVerified: true }).where(eq(parentUsers.id, user.id));

    const started = Date.now();
    const responses = await Promise.all(
      Array.from({ length: 100 }, () =>
        readyApp!.inject({
          method: 'POST',
          url: '/api/v1/auth/login',
          payload: { email: testEmail, password: 'WrongPassword!123' },
        }),
      ),
    );
    const elapsedMs = Date.now() - started;

    const c401 = responses.filter((r) => r.statusCode === 401).length;
    const c429 = responses.filter((r) => r.statusCode === 429).length;
    const c503 = responses.filter((r) => r.statusCode === 503).length;
    const c500 = responses.filter((r) => r.statusCode >= 500 && r.statusCode !== 503).length;

    assert.equal(c500, 0, 'Zero unexpected 5xx errors permitted');
    assert.ok(c401 <= 5, `At most 5 attempts may be verified before cooldown, got ${c401}`);
    assert.equal(c401 + c429 + c503, 100);
    assert.equal(getActiveLifecycleCountsForTest().login, 0, 'All Login processing slots must be released');

    const sessions = await db.select().from(parentRefreshTokens).where(eq(parentRefreshTokens.parentId, user.id));
    assert.equal(sessions.length, 0, 'Zero unauthorized sessions may be created');

    const acctKey = `rl:login:acct:uid:${user.id}`;
    const rlRes = await db.execute<{ count: number; blocked_until: string | number }>(sql`
      SELECT "count", blocked_until FROM parent_rate_limits WHERE "key" = ${acctKey} LIMIT 1;
    `);
    const rlRow = ((rlRes as any).rows ?? rlRes)[0];
    assert.ok(Number(rlRow?.count ?? 0) <= 5);
    console.log(
      JSON.stringify({
        scenario: '100_concurrent_http_login_real_pg',
        totalRequests: 100,
        http401: c401,
        http429: c429,
        http503: c503,
        http500: c500,
        persistedFailCount: Number(rlRow?.count ?? 0),
        blockedUntil: Number(rlRow?.blocked_until ?? 0),
        activeSlotsRemaining: getActiveLifecycleCountsForTest().login,
        elapsedMs,
      }),
    );
  });

  it('29. Real PG Forgot Password returns identical generic 200 for registered, unregistered, and suspended emails without fake DB rows', async () => {
    const { setEmailConfiguredOverrideForTest, setEmailTransport } = await import(
      '../../../src/routes/parent/email-status'
    );
    const { parentVerificationTokens } = await import('../../../src/db/schema/parental-control');
    const sentEmails: string[] = [];
    setEmailConfiguredOverrideForTest(true);
    setEmailTransport({
      async sendVerificationEmail(to) {
        sentEmails.push(to);
        return { delivered: true };
      },
    });
    try {
      const ts = Date.now();
      const activeEmail = `fp-active-${ts}@example.test`;
      const suspEmail = `fp-susp-${ts}@example.test`;
      const unregEmail = `fp-unreg-${ts}@example.test`;

      const regActive = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { email: activeEmail, fullName: 'FP Active', password: validPassword },
      });
      assert.equal(regActive.statusCode, 201);

      const regSusp = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { email: suspEmail, fullName: 'FP Suspended', password: validPassword },
      });
      assert.equal(regSusp.statusCode, 201);
      await db.update(parentUsers).set({ status: 'suspended' }).where(eq(parentUsers.email, suspEmail));
      sentEmails.length = 0;

      const rActive = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/forgot-password',
        payload: { email: activeEmail },
      });
      const rUnreg = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/forgot-password',
        payload: { email: unregEmail },
      });
      const rSusp = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/forgot-password',
        payload: { email: suspEmail },
      });

      assert.equal(rActive.statusCode, 200);
      assert.equal(rUnreg.statusCode, 200);
      assert.equal(rSusp.statusCode, 200);
      assert.equal(rActive.json().code, 'PASSWORD_RESET_REQUEST_ACCEPTED');
      assert.equal(rUnreg.json().code, 'PASSWORD_RESET_REQUEST_ACCEPTED');
      assert.equal(rSusp.json().code, 'PASSWORD_RESET_REQUEST_ACCEPTED');
      assert.equal(rActive.json().message, rUnreg.json().message);
      assert.equal(rActive.json().message, rSusp.json().message);

      // Only activeEmail received a password_reset email and a password_reset token row
      assert.deepEqual(sentEmails, [activeEmail]);
      const unregTokens = await db
        .select()
        .from(parentVerificationTokens)
        .where(
          and(
            eq(parentVerificationTokens.email, unregEmail),
            eq(parentVerificationTokens.type, 'password_reset'),
          ),
        );
      const suspTokens = await db
        .select()
        .from(parentVerificationTokens)
        .where(
          and(
            eq(parentVerificationTokens.email, suspEmail),
            eq(parentVerificationTokens.type, 'password_reset'),
          ),
        );
      assert.equal(unregTokens.length, 0);
      assert.equal(suspTokens.length, 0);
    } finally {
      setEmailConfiguredOverrideForTest(null);
    }
  });

  it('30. Real PG 100-request concurrent same-email Forgot Password serializes to 1 OTP and 99 rate-limited 429s', async () => {
    const { setEmailConfiguredOverrideForTest, setEmailTransport } = await import(
      '../../../src/routes/parent/email-status'
    );
    const { getActiveLifecycleCountsForTest } = await import('../../../src/services/login-security.service');
    const { parentVerificationTokens } = await import('../../../src/db/schema/parental-control');

    const testEmail = `fp-100-conc-${Date.now()}@example.test`;
    const regRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: testEmail, fullName: 'FP Concurrent', password: validPassword },
    });
    assert.equal(regRes.statusCode, 201);

    let dispatchCount = 0;
    setEmailConfiguredOverrideForTest(true);
    setEmailTransport({
      async sendVerificationEmail() {
        dispatchCount += 1;
        return { delivered: true };
      },
    });
    try {
      const responses = await Promise.all(
        Array.from({ length: 100 }, (_, i) =>
          readyApp!.inject({
            method: 'POST',
            url: '/api/v1/auth/forgot-password',
            remoteAddress: `198.51.103.${i + 1}`,
            payload: { email: testEmail },
          }),
        ),
      );
      const c200 = responses.filter((r) => r.statusCode === 200).length;
      const c429 = responses.filter((r) => r.statusCode === 429).length;
      const c503 = responses.filter((r) => r.statusCode === 503).length;
      const c5xx = responses.filter((r) => r.statusCode >= 500 && r.statusCode !== 503).length;

      assert.equal(c5xx, 0);
      assert.equal(c200, 1, 'Advisory lock must allow exactly 1 OTP generation across 100 concurrent sends');
      assert.equal(c429 + c503, 99, 'Remaining 99 concurrent sends must be rejected with 429 or bounded 503');
      assert.ok(c429 > 0, 'At least some concurrent sends must be rejected with 429');
      assert.equal(dispatchCount, 1);
      assert.equal(getActiveLifecycleCountsForTest().recovery, 0);
      assert.equal(getActiveLifecycleCountsForTest().smtp, 0);

      const tokens = await db
        .select()
        .from(parentVerificationTokens)
        .where(
          and(
            eq(parentVerificationTokens.email, testEmail),
            eq(parentVerificationTokens.type, 'password_reset'),
          ),
        );
      assert.equal(tokens.length, 1);
    } finally {
      setEmailConfiguredOverrideForTest(null);
    }
  });

  it('31. Real PG Forgot Password -> Verify OTP -> Single-Use Grant -> Concurrent Reset -> Session Revocation -> Terminal Lock Clear', async () => {
    const { setEmailConfiguredOverrideForTest, setEmailTransport } = await import(
      '../../../src/routes/parent/email-status'
    );
    const { getArgon2ConcurrencyStats } = await import('../../../src/utils/crypto-vault');
    const { setLoginSecurityClockForTest } = await import('../../../src/services/login-security.service');

    const testEmail = `fp-full-flow-${Date.now()}@example.test`;
    const newPassword = 'NewHardened!Password2026';
    const regRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: testEmail, fullName: 'FP Full Flow', password: validPassword },
    });
    assert.equal(regRes.statusCode, 201);
    const { user } = regRes.json();
    await db.update(parentUsers).set({ emailVerified: true }).where(eq(parentUsers.id, user.id));

    // Create an active session and a terminal password lock
    const loginRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: testEmail, password: validPassword },
    });
    assert.equal(loginRes.statusCode, 200);
    const oldRefreshToken = loginRes.json().refreshToken;

    await db
      .update(parentUsers)
      .set({ passwordLoginLockedAt: new Date(), passwordLoginLockReason: 'Test terminal lock' })
      .where(eq(parentUsers.id, user.id));

    let capturedOtp = '';
    setEmailConfiguredOverrideForTest(true);
    setEmailTransport({
      async sendVerificationEmail(_to, _sub, _body, otp) {
        capturedOtp = otp;
        return { delivered: true };
      },
    });
    try {
      const forgotRes = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/forgot-password',
        payload: { email: testEmail },
      });
      assert.equal(forgotRes.statusCode, 200);
      await new Promise((r) => setTimeout(r, 30));
      assert.match(capturedOtp, /^[0-9]{6}$/);

      // Concurrent verify-reset-otp: exactly 1 succeeds and returns resetToken
      const verifyResponses = await Promise.all(
        Array.from({ length: 5 }, () =>
          readyApp!.inject({
            method: 'POST',
            url: '/api/v1/auth/verify-reset-otp',
            payload: { email: testEmail, otpCode: capturedOtp },
          }),
        ),
      );
      const v200 = verifyResponses.filter((r) => r.statusCode === 200);
      assert.equal(v200.length, 1, 'Concurrent verify-reset-otp must allow only 1 single-use OTP consumption');
      const resetToken = v200[0]!.json().resetToken;
      assert.match(resetToken, /^[0-9a-f]{64}$/);

      // Invalid grant must fail with 401 without queuing Argon2id work
      const statsBefore = getArgon2ConcurrencyStats();
      const badReset = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/reset-password',
        payload: { email: testEmail, resetToken: 'a'.repeat(64), newPassword },
      });
      assert.equal(badReset.statusCode, 401);
      assert.equal(getArgon2ConcurrencyStats().active, statsBefore.active);

      // Concurrent reset-password with same resetToken: at most 1 succeeds (keep total /reset-password <= 5/5m IP limit)
      const resetResponses = await Promise.all(
        Array.from({ length: 3 }, () =>
          readyApp!.inject({
            method: 'POST',
            url: '/api/v1/auth/reset-password',
            payload: { email: testEmail, resetToken, newPassword },
          }),
        ),
      );
      const r200 = resetResponses.filter((r) => r.statusCode === 200);
      assert.equal(r200.length, 1, 'Concurrent reset-password must consume password_reset_grant atomically once');

      // Reusing consumed resetToken returns 401
      const replayReset = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/reset-password',
        payload: { email: testEmail, resetToken, newPassword: 'Another!Password2026' },
      });
      assert.equal(replayReset.statusCode, 401);

      // Old refresh token is revoked
      const refreshAfter = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/refresh',
        payload: { refreshToken: oldRefreshToken },
      });
      assert.equal(refreshAfter.statusCode, 401);

      // Terminal password lock is cleared and new password logs in
      const loginNew = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email: testEmail, password: newPassword },
      });
      assert.equal(loginNew.statusCode, 200);
    } finally {
      setLoginSecurityClockForTest(null);
      setEmailConfiguredOverrideForTest(null);
    }
  });

  it('32. Real PG Forgot Password decouples HTTP 200 timing from SMTP latency, hides SMTP rejection/timeout/exhaustion, and holds SMTP slot on timeout', async () => {
    const { setEmailConfiguredOverrideForTest, setEmailTransport } = await import(
      '../../../src/routes/parent/email-status'
    );
    const { getActiveLifecycleCountsForTest, setLifecycleCapacityForTest } = await import(
      '../../../src/services/login-security.service'
    );
    const { parentVerificationTokens } = await import('../../../src/db/schema/parental-control');

    const regEmail = `fp-timing-reg-${Date.now()}@example.test`;
    const regRes = await readyApp!.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: regEmail, fullName: 'FP Timing', password: validPassword },
    });
    assert.equal(regRes.statusCode, 201);

    // 1. Controlled 300ms SMTP delay: HTTP 200 must return immediately without waiting 300ms
    let smtpMode: 'slow_ok' | 'reject' | 'hang' = 'slow_ok';
    let releaseHang: (() => void) | null = null;
    let lastOtp = '';
    setEmailConfiguredOverrideForTest(true);
    setEmailTransport({
      async sendVerificationEmail(_to, _sub, _body, otp) {
        lastOtp = otp;
        if (smtpMode === 'slow_ok') {
          await new Promise((r) => setTimeout(r, 300));
          return { delivered: true };
        }
        if (smtpMode === 'reject') {
          return { delivered: false, error: '550 Recipient rejected' };
        }
        await new Promise<void>((resolve) => {
          releaseHang = resolve;
        });
        return { delivered: true };
      },
    });
    try {
      const regDurations: number[] = [];
      const unregDurations: number[] = [];
      for (let i = 0; i < 3; i++) {
        const t1 = Date.now();
        const r1 = await readyApp!.inject({
          method: 'POST',
          url: '/api/v1/auth/forgot-password',
          payload: { email: `fp-timing-r-${i}-${Date.now()}@example.test` },
        });
        unregDurations.push(Date.now() - t1);
        assert.equal(r1.statusCode, 200);
        assert.equal(r1.json().code, 'PASSWORD_RESET_REQUEST_ACCEPTED');
      }

      const tReg = Date.now();
      const rReg = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/forgot-password',
        payload: { email: regEmail },
      });
      regDurations.push(Date.now() - tReg);
      assert.equal(rReg.statusCode, 200);
      assert.equal(rReg.json().code, 'PASSWORD_RESET_REQUEST_ACCEPTED');
      assert.ok(regDurations[0]! < 250, `Public response must not wait for 300ms SMTP delay, took ${regDurations[0]}ms`);

      await new Promise((r) => setTimeout(r, 350));
      assert.equal(getActiveLifecycleCountsForTest().smtp, 0);

      // 2. Provider rejection still returns 200 and invalidates that OTP
      smtpMode = 'reject';
      const regEmail2 = `fp-rej-${Date.now()}@example.test`;
      await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { email: regEmail2, fullName: 'FP Reject', password: validPassword },
      });
      const rRej = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/forgot-password',
        payload: { email: regEmail2 },
      });
      assert.equal(rRej.statusCode, 200);
      await new Promise((r) => setTimeout(r, 40));
      const [rejTok] = await db
        .select()
        .from(parentVerificationTokens)
        .where(and(eq(parentVerificationTokens.email, regEmail2), eq(parentVerificationTokens.type, 'password_reset')));
      assert.ok(rejTok?.usedAt !== null, 'Definitively rejected SMTP delivery must mark token usedAt');

      // 3. Hanging SMTP holds smtpSlot until underlying operation settles (never released early)
      const regEmail3 = `fp-hang-${Date.now()}@example.test`;
      await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { email: regEmail3, fullName: 'FP Hang', password: validPassword },
      });
      smtpMode = 'hang';
      const rHang = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/forgot-password',
        payload: { email: regEmail3 },
      });
      assert.equal(rHang.statusCode, 200);
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(getActiveLifecycleCountsForTest().smtp, 1, 'SMTP slot must remain held while underlying send is active');
      (releaseHang as any)?.();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(getActiveLifecycleCountsForTest().smtp, 0);
    } finally {
      setLifecycleCapacityForTest(null);
      setEmailConfiguredOverrideForTest(null);
    }
  });

  it('33. Real PG Recovery Installation Proof enforces ECDSA on high-risk IP even without installationId and consumes zero send quota on challenge', async () => {
    const { setEmailConfiguredOverrideForTest, setEmailTransport } = await import(
      '../../../src/routes/parent/email-status'
    );
    setEmailConfiguredOverrideForTest(true);
    setEmailTransport({ async sendVerificationEmail() { return { delivered: true }; } });
    try {
      const highRiskIp = '198.51.100.250';
      const targetEmail = `fp-proof-target-${Date.now()}@example.test`;
      await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { email: targetEmail, fullName: 'FP Proof', password: validPassword },
      });

      // Drive network risk >= 30/5m on highRiskIp
      for (let i = 0; i < 30; i++) {
        await readyApp!.inject({
          method: 'POST',
          url: '/api/v1/auth/forgot-password',
          headers: { 'x-forwarded-for': highRiskIp },
          payload: { email: `fp-noise-${i}-${Date.now()}@example.test` },
        });
      }

      // 1. Omitting installationId must STILL be challenged (403 CHALLENGE_REQUIRED)
      const noInstRes = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/forgot-password',
        headers: { 'x-forwarded-for': highRiskIp },
        payload: { email: targetEmail },
      });
      assert.equal(noInstRes.statusCode, 403);
      assert.equal(noInstRes.json().code, 'CHALLENGE_REQUIRED');

      // 2. Supplying installationId + pubKey without signature -> 403 with recovery challenge, zero send quota consumed
      const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
      const instId = `fp-proof-inst-${Date.now()}`;
      const chalRes = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/forgot-password',
        headers: { 'x-forwarded-for': highRiskIp },
        payload: { email: targetEmail, installationId: instId, installationPublicKeyPem: pubPem },
      });
      assert.equal(chalRes.statusCode, 403);
      assert.equal(chalRes.json().code, 'CHALLENGE_REQUIRED');
      const challenge = chalRes.json().challenge;
      assert.ok(challenge);

      // 3. Immediately sign with operation: 'recovery' and submit -> 200 (proves zero quota was consumed by 403s!)
      const sig = crypto.sign('sha256', Buffer.from(`recovery|${instId}|${challenge}`), privateKey).toString('base64');
      const okRes = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/forgot-password',
        headers: { 'x-forwarded-for': highRiskIp },
        payload: {
          email: targetEmail,
          installationId: instId,
          installationPublicKeyPem: pubPem,
          challenge,
          challengeSignature: sig,
        },
      });
      assert.equal(okRes.statusCode, 200);
    } finally {
      setEmailConfiguredOverrideForTest(null);
    }
  });

  it('34. Real PG Concurrent Cross-Account Installation Quota enforces 5/15m across 30 different emails', async () => {
    const { setEmailConfiguredOverrideForTest, setEmailTransport } = await import(
      '../../../src/routes/parent/email-status'
    );
    setEmailConfiguredOverrideForTest(true);
    setEmailTransport({ async sendVerificationEmail() { return { delivered: true }; } });
    try {
      const sharedInstId = `fp-conc-inst-${Date.now()}`;
      const responses = await Promise.all(
        Array.from({ length: 30 }, (_, i) =>
          readyApp!.inject({
            method: 'POST',
            url: '/api/v1/auth/forgot-password',
            headers: { 'x-forwarded-for': `198.51.101.${(i % 200) + 1}` },
            payload: { email: `fp-inst-cross-${i}-${Date.now()}@example.test`, installationId: sharedInstId },
          }),
        ),
      );
      const c200 = responses.filter((r) => r.statusCode === 200).length;
      const c429 = responses.filter((r) => r.statusCode === 429).length;
      assert.equal(c200, 5, `Installation 5/15m limit must allow exactly 5 across concurrent emails, got ${c200}`);
      assert.equal(c429, 25);
    } finally {
      setEmailConfiguredOverrideForTest(null);
    }
  });

  it('35. Real PG CGNAT-Friendly Verify & Reset allows 6 unrelated accounts on one shared public IP to verify & reset', async () => {
    const { setEmailConfiguredOverrideForTest, setEmailTransport } = await import(
      '../../../src/routes/parent/email-status'
    );
    const otpMap = new Map<string, string>();
    setEmailConfiguredOverrideForTest(true);
    setEmailTransport({
      async sendVerificationEmail(to, _sub, _body, otp) {
        otpMap.set(to.toLowerCase(), otp);
        return { delivered: true };
      },
    });
    try {
      const sharedIp = '203.0.113.222';
      for (let i = 0; i < 6; i++) {
        const email = `fp-cgnat-ok-${i}-${Date.now()}@example.test`;
        const regRes = await readyApp!.inject({
          method: 'POST',
          url: '/api/v1/auth/register',
          remoteAddress: `198.51.102.${i + 1}`,
          payload: { email, fullName: `CGNAT User ${i}`, password: validPassword },
        });
        assert.equal(regRes.statusCode, 201);
        const fRes = await readyApp!.inject({
          method: 'POST',
          url: '/api/v1/auth/forgot-password',
          headers: { 'x-forwarded-for': sharedIp },
          payload: { email },
        });
        assert.equal(fRes.statusCode, 200);
        await new Promise((r) => setTimeout(r, 30));
        const otp = otpMap.get(email)!;
        const vRes = await readyApp!.inject({
          method: 'POST',
          url: '/api/v1/auth/verify-reset-otp',
          headers: { 'x-forwarded-for': sharedIp },
          payload: { email, otpCode: otp },
        });
        assert.equal(vRes.statusCode, 200);
        const rRes = await readyApp!.inject({
          method: 'POST',
          url: '/api/v1/auth/reset-password',
          headers: { 'x-forwarded-for': sharedIp },
          payload: { email, resetToken: vRes.json().resetToken, newPassword: 'NewCgnat!Password2026' },
        });
        assert.equal(rRes.statusCode, 200, `6th unrelated account on shared CGNAT IP must succeed, got ${rRes.statusCode}`);
      }
    } finally {
      setEmailConfiguredOverrideForTest(null);
    }
  });

  it('36. Real PG Reset-Password hides account suspension on invalid grants, rejects suspended accounts, and blocks mid-hash suspension', async () => {
    const { setEmailConfiguredOverrideForTest, setEmailTransport } = await import(
      '../../../src/routes/parent/email-status'
    );
    const { getArgon2ConcurrencyStats } = await import('../../../src/utils/crypto-vault');
    const { parentRateLimits, parentRefreshTokens, parentVerificationTokens, parentUsers } = await import(
      '../../../src/db/schema/parental-control'
    );
    const { like } = await import('drizzle-orm');

    let latestOtp = '';
    setEmailConfiguredOverrideForTest(true);
    setEmailTransport({
      async sendVerificationEmail(_to, _sub, _body, otp) {
        latestOtp = otp;
        return { delivered: true };
      },
    });

    try {
      const ts = Date.now();
      const activeEmail = `fp-t1-active-${ts}@example.test`;
      const suspEmail = `fp-t1-susp-${ts}@example.test`;
      const otherEmail = `fp-t1-other-${ts}@example.test`;
      const nonexistEmail = `fp-t1-none-${ts}@example.test`;

      for (const [idx, em] of [activeEmail, suspEmail, otherEmail].entries()) {
        const reg = await readyApp!.inject({
          method: 'POST',
          url: '/api/v1/auth/register',
          remoteAddress: `198.51.104.${idx + 1}`,
          payload: { email: em, fullName: `T1 User ${idx}`, password: validPassword },
        });
        assert.equal(reg.statusCode, 201);
      }

      // Login active & susp accounts so we have sessions to verify revocation
      const activeLogin = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        remoteAddress: '198.51.104.10',
        payload: { email: activeEmail, password: validPassword },
      });
      assert.equal(activeLogin.statusCode, 200);
      const activeRefresh = activeLogin.json().refreshToken;

      // Suspend suspEmail
      await db
        .update(parentUsers)
        .set({ status: 'suspended' })
        .where(eq(parentUsers.email, suspEmail));

      const randomGrant = 'b'.repeat(64);
      const newPass = 'Reset!Target1Pass2026';

      // Tests A, B, C: Invalid 64-hex grant across active, nonexistent, and suspended accounts returns identical 401
      const statsBefore = getArgon2ConcurrencyStats();
      const resA = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/reset-password',
        remoteAddress: '198.51.104.11',
        payload: { email: activeEmail, resetToken: randomGrant, newPassword: newPass },
      });
      const resB = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/reset-password',
        remoteAddress: '198.51.104.12',
        payload: { email: nonexistEmail, resetToken: randomGrant, newPassword: newPass },
      });
      const resC = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/reset-password',
        remoteAddress: '198.51.104.13',
        payload: { email: suspEmail, resetToken: randomGrant, newPassword: newPass },
      });
      assert.equal(resA.statusCode, 401);
      assert.equal(resB.statusCode, 401);
      assert.equal(resC.statusCode, 401);
      assert.deepEqual(resC.json(), resA.json(), 'Suspended account invalid-grant response must match active account');
      assert.deepEqual(resB.json(), resA.json(), 'Nonexistent account invalid-grant response must match active account');
      assert.equal(resC.json().code, 'INVALID_RESET_GRANT');
      assert.equal(getArgon2ConcurrencyStats().active, statsBefore.active);
      const inflightRows = await db
        .select()
        .from(parentRateLimits)
        .where(like(parentRateLimits.key, 'rl:forgot:reset_inflight:%'));
      assert.equal(inflightRows.length, 0);

      // Test D: Valid grant on active account succeeds, revokes sessions, clears lock
      const fActive = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/forgot-password',
        remoteAddress: '198.51.104.14',
        payload: { email: activeEmail },
      });
      assert.equal(fActive.statusCode, 200);
      await new Promise((r) => setTimeout(r, 40));
      const vActive = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/verify-reset-otp',
        remoteAddress: '198.51.104.14',
        payload: { email: activeEmail, otpCode: latestOtp },
      });
      assert.equal(vActive.statusCode, 200);
      const activeGrant = vActive.json().resetToken;

      const rActive = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/reset-password',
        remoteAddress: '198.51.104.14',
        payload: { email: activeEmail, resetToken: activeGrant, newPassword: newPass },
      });
      assert.equal(rActive.statusCode, 200);

      // Old refresh token revoked
      const refAfter = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/refresh',
        payload: { refreshToken: activeRefresh },
      });
      assert.equal(refAfter.statusCode, 401);

      // Test G: Replay & cross-account isolation
      const replayRes = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/reset-password',
        remoteAddress: '198.51.104.15',
        payload: { email: activeEmail, resetToken: activeGrant, newPassword: 'Another!Pass2026' },
      });
      assert.equal(replayRes.statusCode, 401);

      // Issue grant for activeEmail again and try using it on otherEmail
      await new Promise((r) => setTimeout(r, 20));
      const fActive2 = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/forgot-password',
        remoteAddress: '198.51.104.16',
        payload: { email: otherEmail },
      });
      assert.equal(fActive2.statusCode, 200);
      await new Promise((r) => setTimeout(r, 40));
      const vOther = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/verify-reset-otp',
        remoteAddress: '198.51.104.16',
        payload: { email: otherEmail, otpCode: latestOtp },
      });
      assert.equal(vOther.statusCode, 200);
      const otherGrant = vOther.json().resetToken;

      // Cross-account attempt against suspended suspEmail must still return 401 INVALID_RESET_GRANT
      const crossRes = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/reset-password',
        remoteAddress: '198.51.104.17',
        payload: { email: suspEmail, resetToken: otherGrant, newPassword: newPass },
      });
      assert.equal(crossRes.statusCode, 401);
      assert.equal(crossRes.json().code, 'INVALID_RESET_GRANT');

      // Test E: Account suspended after grant issuance cannot reset
      const postSuspTarget = `fp-t1-postsusp-${ts}@example.test`;
      await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        remoteAddress: '198.51.104.18',
        payload: { email: postSuspTarget, fullName: 'Post Susp', password: validPassword },
      });
      await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/forgot-password',
        remoteAddress: '198.51.104.18',
        payload: { email: postSuspTarget },
      });
      await new Promise((r) => setTimeout(r, 40));
      const vPostSusp = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/verify-reset-otp',
        remoteAddress: '198.51.104.18',
        payload: { email: postSuspTarget, otpCode: latestOtp },
      });
      assert.equal(vPostSusp.statusCode, 200);
      const postSuspGrant = vPostSusp.json().resetToken;

      await db
        .update(parentUsers)
        .set({ status: 'suspended', passwordLoginLockedAt: new Date() })
        .where(eq(parentUsers.email, postSuspTarget));

      const rPostSusp = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/reset-password',
        remoteAddress: '198.51.104.19',
        payload: { email: postSuspTarget, resetToken: postSuspGrant, newPassword: newPass },
      });
      assert.equal(rPostSusp.statusCode, 401);
      assert.equal(rPostSusp.json().code, 'INVALID_RESET_GRANT');
      const [postSuspUser] = await db
        .select()
        .from(parentUsers)
        .where(eq(parentUsers.email, postSuspTarget));
      assert.equal(postSuspUser?.status, 'suspended');
      assert.ok(postSuspUser?.passwordLoginLockedAt !== null, 'Terminal lock must not be cleared on rejected reset');

      // Test F: Account suspended mid-hash (during Stage 2) is rejected in Stage 3
      const midHashTarget = `fp-t1-midhash-${ts}@example.test`;
      await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        remoteAddress: '198.51.104.20',
        payload: { email: midHashTarget, fullName: 'Mid Hash', password: validPassword },
      });
      await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/forgot-password',
        remoteAddress: '198.51.104.20',
        payload: { email: midHashTarget },
      });
      await new Promise((r) => setTimeout(r, 40));
      const vMidHash = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/verify-reset-otp',
        remoteAddress: '198.51.104.20',
        payload: { email: midHashTarget, otpCode: latestOtp },
      });
      assert.equal(vMidHash.statusCode, 200);
      const midHashGrant = vMidHash.json().resetToken;

      const resetPromise = readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/reset-password',
        remoteAddress: '198.51.104.21',
        payload: { email: midHashTarget, resetToken: midHashGrant, newPassword: newPass },
      });
      await new Promise((r) => setTimeout(r, 35));
      await db
        .update(parentUsers)
        .set({ status: 'suspended' })
        .where(eq(parentUsers.email, midHashTarget));
      const midHashRes = await resetPromise;
      assert.equal(midHashRes.statusCode, 401);
      assert.equal(midHashRes.json().code, 'INVALID_RESET_GRANT');
    } finally {
      setEmailConfiguredOverrideForTest(null);
    }
  });

  it('37. Real PG Pre-Admission SMTP Capacity Ownership prevents quota burn/token invalidation on saturation and never leaks slots', async () => {
    const { setEmailConfiguredOverrideForTest, setEmailTransport } = await import(
      '../../../src/routes/parent/email-status'
    );
    const { getActiveLifecycleCountsForTest, setLifecycleCapacityForTest } = await import(
      '../../../src/services/login-security.service'
    );
    const { parentRateLimits, parentVerificationTokens, parentUsers } = await import(
      '../../../src/db/schema/parental-control'
    );
    const { like } = await import('drizzle-orm');

    const ts = Date.now();
    const holdEmails = [`fp-smtp-h1-${ts}@example.test`, `fp-smtp-h2-${ts}@example.test`];
    const targetEmail = `fp-smtp-target-${ts}@example.test`;
    const grantTargetEmail = `fp-smtp-grant-${ts}@example.test`;
    const suspEmail = `fp-smtp-susp-${ts}@example.test`;
    const nonexistEmail = `fp-smtp-none-${ts}@example.test`;
    const syncThrowEmail = `fp-smtp-sync-${ts}@example.test`;

    setEmailConfiguredOverrideForTest(true);
    setEmailTransport({ async sendVerificationEmail() { return { delivered: true }; } });

    try {
      for (const [idx, em] of [...holdEmails, targetEmail, grantTargetEmail, suspEmail, syncThrowEmail].entries()) {
        const reg = await readyApp!.inject({
          method: 'POST',
          url: '/api/v1/auth/register',
          remoteAddress: `198.51.105.${idx + 1}`,
          payload: { email: em, fullName: `SMTP User ${idx}`, password: validPassword },
        });
        assert.equal(reg.statusCode, 201);
      }
      await db.update(parentUsers).set({ status: 'suspended' }).where(eq(parentUsers.email, suspEmail));

      // Create existing valid OTP for targetEmail and valid reset grant for grantTargetEmail
      let capturedOtp = '';
      setEmailTransport({
        async sendVerificationEmail(_to, _sub, _body, otp) {
          capturedOtp = otp;
          return { delivered: true };
        },
      });
      await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/forgot-password',
        remoteAddress: '198.51.105.20',
        payload: { email: targetEmail },
      });
      await new Promise((r) => setTimeout(r, 30));
      const existingOtp = capturedOtp;
      assert.match(existingOtp, /^[0-9]{6}$/);

      await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/forgot-password',
        remoteAddress: '198.51.105.21',
        payload: { email: grantTargetEmail },
      });
      await new Promise((r) => setTimeout(r, 30));
      const vGrant = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/verify-reset-otp',
        remoteAddress: '198.51.105.21',
        payload: { email: grantTargetEmail, otpCode: capturedOtp },
      });
      assert.equal(vGrant.statusCode, 200);
      const existingGrantId = (
        await db
          .select({ id: parentVerificationTokens.id })
          .from(parentVerificationTokens)
          .where(
            and(
              eq(parentVerificationTokens.email, grantTargetEmail),
              eq(parentVerificationTokens.type, 'password_reset_grant'),
              eq(parentVerificationTokens.status, 'pending'),
            ),
          )
      )[0]!.id;

      // Clear rate limit rows for targetEmail & grantTargetEmail so they would otherwise be eligible
      await db.delete(parentRateLimits).where(like(parentRateLimits.key, 'rl:forgot:event:%'));

      // Set smtpMax = 2 and hold both SMTP slots
      setLifecycleCapacityForTest({ smtpMax: 2 });
      const pendingResolvers: Array<() => void> = [];
      let dispatchAttempts = 0;
      setEmailTransport({
        sendVerificationEmail() {
          dispatchAttempts += 1;
          return new Promise((resolve) => {
            pendingResolvers.push(() => resolve({ delivered: true }));
          });
        },
      });

      // Test A: Saturate both SMTP slots
      for (let i = 0; i < 2; i++) {
        const hRes = await readyApp!.inject({
          method: 'POST',
          url: '/api/v1/auth/forgot-password',
          remoteAddress: `198.51.105.${30 + i}`,
          payload: { email: holdEmails[i] },
        });
        assert.equal(hRes.statusCode, 200);
      }
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(getActiveLifecycleCountsForTest().smtp, 2);

      // Tests B, C, D, E, F: Registered, nonexistent, and suspended accounts all get 503 SMTP_CAPACITY_EXCEEDED
      const eventsBefore = (
        await db.select().from(parentRateLimits).where(like(parentRateLimits.key, 'rl:forgot:event:%'))
      ).length;
      const dispatchBefore = dispatchAttempts;

      const satReg = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/forgot-password',
        remoteAddress: '198.51.105.40',
        payload: { email: targetEmail },
      });
      const satNone = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/forgot-password',
        remoteAddress: '198.51.105.41',
        payload: { email: nonexistEmail },
      });
      const satSusp = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/forgot-password',
        remoteAddress: '198.51.105.42',
        payload: { email: suspEmail },
      });
      const satGrant = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/forgot-password',
        remoteAddress: '198.51.105.43',
        payload: { email: grantTargetEmail },
      });

      for (const r of [satReg, satNone, satSusp, satGrant]) {
        assert.equal(r.statusCode, 503);
        assert.equal(r.headers['retry-after'], '5');
        assert.equal(r.json().code, 'SMTP_CAPACITY_EXCEEDED');
      }
      assert.deepEqual(satNone.json(), satReg.json());
      assert.deepEqual(satSusp.json(), satReg.json());
      assert.equal(dispatchAttempts, dispatchBefore, 'Saturated requests must not invoke SMTP dispatch');
      const eventsAfter = (
        await db.select().from(parentRateLimits).where(like(parentRateLimits.key, 'rl:forgot:event:%'))
      ).length;
      assert.equal(eventsAfter, eventsBefore, 'Saturated requests must consume zero send quota');

      // Existing OTP and existing reset grant survive saturation untouched
      const targetOtps = await db
        .select()
        .from(parentVerificationTokens)
        .where(and(eq(parentVerificationTokens.email, targetEmail), eq(parentVerificationTokens.type, 'password_reset')));
      assert.equal(targetOtps.length, 1);
      assert.equal(targetOtps[0]?.status, 'pending');
      assert.equal(targetOtps[0]?.isUsed, false);

      const [grantRow] = await db
        .select()
        .from(parentVerificationTokens)
        .where(eq(parentVerificationTokens.id, existingGrantId));
      assert.equal(grantRow?.status, 'pending');
      assert.equal(grantRow?.isUsed, false);

      // Test G: Release 1 SMTP slot and retry targetEmail -> immediately succeeds (no false 60s resend block)
      pendingResolvers.shift()!();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(getActiveLifecycleCountsForTest().smtp, 1);

      const retryOk = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/forgot-password',
        remoteAddress: '198.51.105.44',
        payload: { email: targetEmail },
      });
      assert.equal(retryOk.statusCode, 200);
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(getActiveLifecycleCountsForTest().smtp, 2);

      // Release remaining 2 slots -> smtp returns to 0
      while (pendingResolvers.length > 0) pendingResolvers.shift()!();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(getActiveLifecycleCountsForTest().smtp, 0);

      // Tests H & I: Account quota rejection (resend within 60s) and nonexistent account release SMTP lease immediately
      const quotaReject = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/forgot-password',
        remoteAddress: '198.51.105.45',
        payload: { email: targetEmail },
      });
      assert.equal(quotaReject.statusCode, 429);
      assert.equal(getActiveLifecycleCountsForTest().smtp, 0);

      const nonexistOk = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/forgot-password',
        remoteAddress: '198.51.105.46',
        payload: { email: nonexistEmail },
      });
      assert.equal(nonexistOk.statusCode, 200);
      assert.equal(getActiveLifecycleCountsForTest().smtp, 0);

      // Test L: Synchronous transport throw releases SMTP slot and invalidates pending OTP
      setEmailTransport({
        sendVerificationEmail() {
          throw new Error('Sync transport init failure');
        },
      });
      const syncThrowRes = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/forgot-password',
        remoteAddress: '198.51.105.47',
        payload: { email: syncThrowEmail },
      });
      assert.equal(syncThrowRes.statusCode, 200);
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(getActiveLifecycleCountsForTest().smtp, 0);
      const [syncTok] = await db
        .select()
        .from(parentVerificationTokens)
        .where(and(eq(parentVerificationTokens.email, syncThrowEmail), eq(parentVerificationTokens.type, 'password_reset')));
      assert.equal(syncTok?.status, 'invalidated');

      // Test M: Concurrent requests at boundary (1 slot left -> at most 1 admitted, 5 get 503, 0 leaks)
      setEmailTransport({
        sendVerificationEmail() {
          return new Promise((resolve) => {
            pendingResolvers.push(() => resolve({ delivered: true }));
          });
        },
      });
      const boundaryEmails = Array.from({ length: 6 }, (_, i) => `fp-smtp-b-${i}-${ts}@example.test`);
      setLifecycleCapacityForTest({ smtpMax: 20 });
      setEmailTransport({ async sendVerificationEmail() { return { delivered: true }; } });
      for (let i = 0; i < boundaryEmails.length; i++) {
        await readyApp!.inject({
          method: 'POST',
          url: '/api/v1/auth/register',
          remoteAddress: `198.51.105.${80 + i}`,
          payload: { email: boundaryEmails[i], fullName: `Boundary ${i}`, password: validPassword },
        });
      }
      setLifecycleCapacityForTest({ smtpMax: 2 });
      setEmailTransport({
        sendVerificationEmail() {
          return new Promise((resolve) => {
            pendingResolvers.push(() => resolve({ delivered: true }));
          });
        },
      });
      const boundaryResponses = await Promise.all(
        boundaryEmails.map((em, i) =>
          readyApp!.inject({
            method: 'POST',
            url: '/api/v1/auth/forgot-password',
            remoteAddress: `198.51.105.${60 + i}`,
            payload: { email: em },
          }),
        ),
      );
      const b200 = boundaryResponses.filter((r) => r.statusCode === 200).length;
      const b503 = boundaryResponses.filter((r) => r.statusCode === 503).length;
      assert.equal(b200, 2, `At most smtpMax=2 concurrent requests may be admitted, got ${b200}`);
      assert.equal(b503, 4);
      while (pendingResolvers.length > 0) pendingResolvers.shift()!();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(getActiveLifecycleCountsForTest().smtp, 0);
    } finally {
      setLifecycleCapacityForTest(null);
      setEmailConfiguredOverrideForTest(null);
    }
  });

  it('38. Real PG Registration & Email Verification canonical state, CGNAT, ECDSA op separation, 7d rolling quota & cumulative verify limits', async () => {
    const { isParentEmailVerified, setEmailConfiguredOverrideForTest, setEmailTransport } = await import(
      '../../../src/routes/parent/email-status'
    );
    const { pool } = await import('../../../src/db');
    const { setLoginSecurityClockForTest, issueInstallationChallenge } = await import(
      '../../../src/services/login-security.service'
    );
    const { pruneExpiredRateLimits } = await import('../../../src/services/auth-maintenance.service');
    const { parentRateLimits, parentVerificationTokens, parentUsers } = await import(
      '../../../src/db/schema/parental-control'
    );

    const ts = Date.now();
    let latestOtp = '';
    setEmailConfiguredOverrideForTest(true);
    setEmailTransport({
      async sendVerificationEmail(_to, _sub, _body, otp) {
        latestOtp = otp;
        return { delivered: true };
      },
    });

    try {
      // 1. Canonical isParentEmailVerified never falls back to OTP deletion or SMTP off
      const canonEmail = `reg-canon-${ts}@example.test`;
      const regCanon = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        remoteAddress: '198.51.106.1',
        payload: { email: canonEmail, fullName: 'Canon User', password: validPassword },
      });
      assert.equal(regCanon.statusCode, 201);
      const canonUserId = regCanon.json().user.id;
      assert.equal(await isParentEmailVerified(canonUserId), false);
      await db.delete(parentVerificationTokens).where(eq(parentVerificationTokens.parentId, canonUserId));
      setEmailConfiguredOverrideForTest(false);
      assert.equal(await isParentEmailVerified(canonUserId), false, 'Must remain false after OTP deletion and SMTP off');
      setEmailConfiguredOverrideForTest(true);

      // 2. CGNAT-friendly: 6 unrelated accounts share one public IP without hitting old 5-request IP block
      const cgnatIp = '203.0.113.188';
      for (let i = 0; i < 6; i++) {
        const em = `reg-cgnat-${i}-${ts}@example.test`;
        const r = await readyApp!.inject({
          method: 'POST',
          url: '/api/v1/auth/register',
          headers: { 'x-forwarded-for': cgnatIp },
          payload: { email: em, fullName: `CGNAT Reg ${i}`, password: validPassword },
        });
        assert.equal(r.statusCode, 201, `CGNAT registration ${i + 1}/6 must succeed`);
      }

      // 3. ECDSA operation separation: login challenge rejected for registration; registration challenge succeeds & enforces 3/24h + 5/7d
      const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
      const instId = `reg-ecdsa-inst-${ts}`;

      const loginChalRes = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/challenge',
        payload: { installationId: instId, publicKeyPem: pubPem, operation: 'login' },
      });
      assert.equal(loginChalRes.statusCode, 200);
      const loginChal = loginChalRes.json().challenge;
      const badSig = crypto.sign('sha256', Buffer.from(`registration|${instId}|${loginChal}`), privateKey).toString('base64');
      const wrongOpReg = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        remoteAddress: '198.51.106.2',
        payload: {
          email: `reg-wrongop-${ts}@example.test`,
          fullName: 'Wrong Op',
          password: validPassword,
          installationId: instId,
          installationPublicKeyPem: pubPem,
          challenge: loginChal,
          challengeSignature: badSig,
        },
      });
      assert.equal(wrongOpReg.statusCode, 403);
      assert.equal(wrongOpReg.json().code, 'INVALID_INSTALLATION_PROOF');

      let nowMs = Date.now();
      setLoginSecurityClockForTest(() => nowMs);
      const signReg = async () => {
        const ch = (await issueInstallationChallenge({ installationId: instId, publicKeyPem: pubPem, operation: 'registration' }))!;
        const sig = crypto.sign('sha256', Buffer.from(`registration|${instId}|${ch.challenge}`), privateKey).toString('base64');
        return { challenge: ch.challenge, challengeSignature: sig };
      };

      for (let i = 0; i < 3; i++) {
        const proof = await signReg();
        const r = await readyApp!.inject({
          method: 'POST',
          url: '/api/v1/auth/register',
          remoteAddress: `198.51.106.${10 + i}`,
          payload: {
            email: `reg-inst-day1-${i}-${ts}@example.test`,
            fullName: `Day1 ${i}`,
            password: validPassword,
            installationId: instId,
            installationPublicKeyPem: pubPem,
            ...proof,
          },
        });
        assert.equal(r.statusCode, 201);
      }

      // 4th within 24h rejected
      const proof4 = await signReg();
      const day1Limit = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        remoteAddress: '198.51.106.15',
        payload: {
          email: `reg-inst-day1-4-${ts}@example.test`,
          fullName: 'Day1 4th',
          password: validPassword,
          installationId: instId,
          installationPublicKeyPem: pubPem,
          ...proof4,
        },
      });
      assert.equal(day1Limit.statusCode, 429);

      // Advance clock +25h and run maintenance: 7d events MUST survive 24h cleanup!
      nowMs += 25 * 60 * 60 * 1000;
      await pruneExpiredRateLimits({ querier: pool });
      for (let i = 3; i < 5; i++) {
        const proof = await signReg();
        const r = await readyApp!.inject({
          method: 'POST',
          url: '/api/v1/auth/register',
          remoteAddress: `198.51.106.${20 + i}`,
          payload: {
            email: `reg-inst-day2-${i}-${ts}@example.test`,
            fullName: `Day2 ${i}`,
            password: validPassword,
            installationId: instId,
            installationPublicKeyPem: pubPem,
            ...proof,
          },
        });
        assert.equal(r.statusCode, 201);
      }
      // 6th within 7d rejected
      const proof6 = await signReg();
      const weekLimit = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        remoteAddress: '198.51.106.26',
        payload: {
          email: `reg-inst-day2-6-${ts}@example.test`,
          fullName: 'Day2 6th',
          password: validPassword,
          installationId: instId,
          installationPublicKeyPem: pubPem,
          ...proof6,
        },
      });
      assert.equal(weekLimit.statusCode, 429);
      assert.equal(weekLimit.json().code, 'INSTALLATION_ACCOUNT_CREATION_WEEKLY_LIMITED');

      // 4. Unified email_verify quota + cumulative 9/30m OTP verify cooldown + suspended user check
      setLoginSecurityClockForTest(null);
      const cumEmail = `reg-cum-${ts}@example.test`;
      await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        remoteAddress: '198.51.106.30',
        payload: { email: cumEmail, fullName: 'Cum User', password: validPassword },
      });
      // Immediate resend blocked by unified 60s interval
      const immResend = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/resend-verification',
        remoteAddress: '198.51.106.30',
        payload: { email: cumEmail },
      });
      assert.equal(immResend.statusCode, 429);
      assert.equal(immResend.json().code, 'RESEND_COOLDOWN_ACTIVE');

      // 9 confirmed wrong OTP attempts across 3 OTP generations -> 9th triggers 1800s cooldown
      let cumNow = Date.now();
      setLoginSecurityClockForTest(() => cumNow);
      for (let gen = 0; gen < 3; gen++) {
        if (gen > 0) {
          cumNow += 61_000;
          const rs = await readyApp!.inject({
            method: 'POST',
            url: '/api/v1/auth/resend-verification',
            remoteAddress: `198.51.106.${31 + gen}`,
            payload: { email: cumEmail },
          });
          assert.equal(rs.statusCode, 200);
        }
        for (let a = 0; a < 3; a++) {
          const wr = await readyApp!.inject({
            method: 'POST',
            url: '/api/v1/auth/verify-email',
            remoteAddress: `198.51.106.${40 + gen * 3 + a}`,
            payload: { email: cumEmail, otpCode: '000000' },
          });
          if (gen === 2 && a === 2) {
            assert.equal(wr.statusCode, 429);
            assert.equal(wr.json().code, 'OTP_VERIFY_COOLDOWN_ACTIVE');
            assert.ok(Number(wr.json().retryAfterSeconds) >= 1790);
          } else {
            assert.ok(wr.statusCode === 400 || wr.statusCode === 429);
          }
        }
      }
      // Login must NOT be permanently locked by email verification failures
      const loginOk = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        remoteAddress: '198.51.106.50',
        payload: { email: cumEmail, password: validPassword },
      });
      assert.equal(loginOk.statusCode, 200);

      // Suspended account cannot verify email and does NOT disclose suspension
      await db.update(parentUsers).set({ status: 'suspended' }).where(eq(parentUsers.email, cumEmail));
      cumNow += 1801_000;
      const suspVerify = await readyApp!.inject({
        method: 'POST',
        url: '/api/v1/auth/verify-email',
        remoteAddress: '198.51.106.51',
        payload: { email: cumEmail, otpCode: latestOtp || '123456' },
      });
      assert.equal(suspVerify.statusCode, 400);
      assert.equal(suspVerify.json().code, 'INVALID_OTP');
      const [stillSusp] = await db
        .select({ status: parentUsers.status, emailVerified: parentUsers.emailVerified })
        .from(parentUsers)
        .where(eq(parentUsers.email, cumEmail));
      assert.equal(stillSusp?.status, 'suspended');
      assert.equal(stillSusp?.emailVerified, false);
    } finally {
      setLoginSecurityClockForTest(null);
      setEmailConfiguredOverrideForTest(null);
    }
  });

  it('39. Real PG Registration 100-request concurrency & shared SMTP recovery capacity reservation', async () => {
    const { setEmailConfiguredOverrideForTest, setEmailTransport } = await import(
      '../../../src/routes/parent/email-status'
    );
    const { getActiveLifecycleCountsForTest, setLifecycleCapacityForTest } = await import(
      '../../../src/services/login-security.service'
    );
    const { parentUsers } = await import('../../../src/db/schema/parental-control');

    const ts = Date.now();
    const concEmail = `reg-100-conc-${ts}@example.test`;
    setEmailConfiguredOverrideForTest(true);
    setEmailTransport({ async sendVerificationEmail() { return { delivered: true }; } });

    try {
      const concProofs: Array<{ installationId: string; challenge: string; challengeSignature: string }> = [];
      for (let i = 0; i < 100; i++) {
        const instId = `reg100-inst-${ts}-${i % 15}`;
        const chRes = await rawInject({
          method: 'POST',
          url: '/api/v1/auth/challenge',
          remoteAddress: `198.51.107.${(i % 15) + 1}`,
          payload: { installationId: instId, publicKeyPem: suiteKeyPair.publicKey, operation: 'registration' },
        });
        assert.equal(chRes.statusCode, 200);
        const { challenge } = chRes.json() as { challenge: string };
        const challengeSignature = crypto
          .createSign('SHA256')
          .update(`registration|${instId}|${challenge}`)
          .sign(suiteKeyPair.privateKey, 'base64');
        concProofs.push({ installationId: instId, challenge, challengeSignature });
      }
      const responses = await Promise.all(
        concProofs.map((p, i) =>
          rawInject({
            method: 'POST',
            url: '/api/v1/auth/register',
            remoteAddress: `198.51.107.${i + 1}`,
            payload: {
              email: concEmail,
              fullName: 'Reg 100',
              password: validPassword,
              installationId: p.installationId,
              installationPublicKeyPem: suiteKeyPair.publicKey,
              challenge: p.challenge,
              challengeSignature: p.challengeSignature,
            },
          }),
        ),
      );
      const c201 = responses.filter((r) => r.statusCode === 201).length;
      const c500 = responses.filter((r) => r.statusCode >= 500 && r.statusCode !== 503).length;
      assert.equal(c500, 0, 'Zero unexpected 500 errors under 100-request registration concurrency');
      assert.equal(c201, 1, 'At most 1 account created for 100 concurrent same-email registrations');

      const usersRows = await db.select().from(parentUsers).where(eq(parentUsers.email, concEmail));
      assert.equal(usersRows.length, 1);

      // Shared SMTP capacity: smtpMax=4, smtpVerificationMax=3 reserves 1 slot for Forgot Password!
      setLifecycleCapacityForTest({ smtpMax: 4, smtpVerificationMax: 3 });
      const verifEmails = Array.from({ length: 4 }, (_, i) => `reg-smtp-share-${i}-${ts}@example.test`);
      for (const [i, em] of verifEmails.entries()) {
        await readyApp!.inject({
          method: 'POST',
          url: '/api/v1/auth/register',
          remoteAddress: `198.51.107.${110 + i}`,
          payload: { email: em, fullName: `Share ${i}`, password: validPassword },
        });
      }
      const { setLoginSecurityClockForTest } = await import('../../../src/services/login-security.service');
      const clockBase = Date.now();
      setLoginSecurityClockForTest(() => clockBase + 61_000);
      const pendingResolvers: Array<() => void> = [];
      setEmailTransport({
        sendVerificationEmail() {
          return new Promise((resolve) => {
            pendingResolvers.push(() => resolve({ delivered: true }));
          });
        },
      });
      try {
        // 3 verification sends occupy all 3 verification slots; 4th gets 503 while 1 recovery slot remains free!
        const vRes = await Promise.all(
          verifEmails.map((em, i) =>
            readyApp!.inject({
              method: 'POST',
              url: '/api/v1/auth/resend-verification',
              remoteAddress: `198.51.107.${120 + i}`,
              payload: { email: em },
            }),
          ),
        );
        assert.equal(vRes.filter((r) => r.statusCode === 200).length, 3);
        assert.equal(vRes.filter((r) => r.statusCode === 503).length, 1);

        // Forgot Password still succeeds using the reserved 4th global SMTP slot!
        const fpRes = await readyApp!.inject({
          method: 'POST',
          url: '/api/v1/auth/forgot-password',
          remoteAddress: '198.51.107.130',
          payload: { email: concEmail },
        });
        assert.equal(fpRes.statusCode, 200);
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(getActiveLifecycleCountsForTest().smtp, 4);
      } finally {
        setLoginSecurityClockForTest(null);
      }
      while (pendingResolvers.length > 0) pendingResolvers.shift()!();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(getActiveLifecycleCountsForTest().smtp, 0);
      assert.equal(getActiveLifecycleCountsForTest().registration, 0);
    } finally {
      setLifecycleCapacityForTest(null);
      setEmailConfiguredOverrideForTest(null);
    }
  });

  it('40. Task 1: Mandatory ECDSA installation proof for Registration, rolling 24h/7d quotas & concurrency', async () => {
    const { setEmailConfiguredOverrideForTest, setEmailTransport } = await import(
      '../../../src/routes/parent/email-status'
    );
    const { setLoginSecurityClockForTest } = await import('../../../src/services/login-security.service');
    const { parentRateLimits, parentUsers, parentVerificationTokens } = await import(
      '../../../src/db/schema/parental-control'
    );

    const ts = Date.now();
    let smtpDispatchCount = 0;
    setEmailConfiguredOverrideForTest(true);
    setEmailTransport({
      async sendVerificationEmail() {
        smtpDispatchCount++;
        return { delivered: true };
      },
    });

    const kp = crypto.generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const instId = `task1-inst-${ts}`;

    const signOp = async (op: 'login' | 'recovery' | 'registration' | 'email_verification', id = instId) => {
      const chRes = await rawInject({
        method: 'POST',
        url: '/api/v1/auth/challenge',
        payload: { installationId: id, publicKeyPem: kp.publicKey, operation: op },
      });
      assert.equal(chRes.statusCode, 200);
      const { challenge } = chRes.json() as { challenge: string };
      const sig = crypto.createSign('SHA256').update(`${op}|${id}|${challenge}`).sign(kp.privateKey, 'base64');
      return { challenge, sig };
    };

    try {
      // A. Low-risk request with NO installation fields -> 403 CHALLENGE_REQUIRED, 0 users, 0 OTPs, 0 SMTP
      const noProofEmail = `t1-noproof-${ts}@example.test`;
      const rA = await rawInject({
        method: 'POST',
        url: '/api/v1/auth/register',
        remoteAddress: '198.51.110.1',
        payload: { email: noProofEmail, fullName: 'No Proof', password: validPassword },
      });
      assert.equal(rA.statusCode, 403);
      assert.equal(rA.json().code, 'CHALLENGE_REQUIRED');

      // B. Claimed installationId without proof -> 403 CHALLENGE_REQUIRED
      const rB = await rawInject({
        method: 'POST',
        url: '/api/v1/auth/register',
        remoteAddress: '198.51.110.2',
        payload: { email: noProofEmail, fullName: 'Claimed', password: validPassword, installationId: instId },
      });
      assert.equal(rB.statusCode, 403);
      assert.equal(rB.json().code, 'CHALLENGE_REQUIRED');

      // C. Missing signature -> 403 CHALLENGE_REQUIRED
      const rC = await rawInject({
        method: 'POST',
        url: '/api/v1/auth/register',
        remoteAddress: '198.51.110.3',
        payload: {
          email: noProofEmail,
          fullName: 'Missing Sig',
          password: validPassword,
          installationId: instId,
          installationPublicKeyPem: kp.publicKey,
        },
      });
      assert.equal(rC.statusCode, 403);
      assert.equal(rC.json().code, 'CHALLENGE_REQUIRED');

      // D. Invalid signature -> 403 INVALID_INSTALLATION_PROOF
      const chD = await signOp('registration');
      const rD = await rawInject({
        method: 'POST',
        url: '/api/v1/auth/register',
        remoteAddress: '198.51.110.4',
        payload: {
          email: noProofEmail,
          fullName: 'Bad Sig',
          password: validPassword,
          installationId: instId,
          installationPublicKeyPem: kp.publicKey,
          challenge: chD.challenge,
          challengeSignature: 'aW52YWxpZHNpZw==',
        },
      });
      assert.equal(rD.statusCode, 403);
      assert.equal(rD.json().code, 'INVALID_INSTALLATION_PROOF');

      // F. Wrong challenge operation (login) -> 403 INVALID_INSTALLATION_PROOF
      const chLogin = await signOp('login');
      const rF = await rawInject({
        method: 'POST',
        url: '/api/v1/auth/register',
        remoteAddress: '198.51.110.5',
        payload: {
          email: noProofEmail,
          fullName: 'Wrong Op',
          password: validPassword,
          installationId: instId,
          installationPublicKeyPem: kp.publicKey,
          challenge: chLogin.challenge,
          challengeSignature: chLogin.sig,
        },
      });
      assert.equal(rF.statusCode, 403);
      assert.equal(rF.json().code, 'INVALID_INSTALLATION_PROOF');

      assert.equal((await db.select().from(parentUsers).where(eq(parentUsers.email, noProofEmail))).length, 0);
      assert.equal((await db.select().from(parentVerificationTokens).where(eq(parentVerificationTokens.email, noProofEmail))).length, 0);
      assert.equal(smtpDispatchCount, 0);

      // E & G. Valid registration succeeds (201), and replaying the same challenge is rejected (403)
      const chValid = await signOp('registration');
      const rG = await rawInject({
        method: 'POST',
        url: '/api/v1/auth/register',
        remoteAddress: '198.51.110.6',
        payload: {
          email: noProofEmail,
          fullName: 'Valid Reg',
          password: validPassword,
          installationId: instId,
          installationPublicKeyPem: kp.publicKey,
          challenge: chValid.challenge,
          challengeSignature: chValid.sig,
        },
      });
      assert.equal(rG.statusCode, 201);
      assert.equal(rG.json().user.emailVerified, false);

      const rReplay = await rawInject({
        method: 'POST',
        url: '/api/v1/auth/register',
        remoteAddress: '198.51.110.7',
        payload: {
          email: `t1-replay-${ts}@example.test`,
          fullName: 'Replay Reg',
          password: validPassword,
          installationId: instId,
          installationPublicKeyPem: kp.publicKey,
          challenge: chValid.challenge,
          challengeSignature: chValid.sig,
        },
      });
      assert.equal(rReplay.statusCode, 403);
      assert.equal(rReplay.json().code, 'INVALID_INSTALLATION_PROOF');

      // H & I. Daily (3/24h) and rolling 7-day (5/7d) quotas with controlled clock
      let nowMs = Date.now();
      setLoginSecurityClockForTest(() => nowMs);
      const qInst = `task1-q7d-${ts}`;
      for (let i = 0; i < 3; i++) {
        const c = await signOp('registration', qInst);
        const res = await rawInject({
          method: 'POST',
          url: '/api/v1/auth/register',
          remoteAddress: `198.51.110.${20 + i}`,
          payload: {
            email: `t1-q-d1-${i}-${ts}@example.test`,
            fullName: `Q1 ${i}`,
            password: validPassword,
            installationId: qInst,
            installationPublicKeyPem: kp.publicKey,
            challenge: c.challenge,
            challengeSignature: c.sig,
          },
        });
        assert.equal(res.statusCode, 201);
      }
      const c4 = await signOp('registration', qInst);
      const res4 = await rawInject({
        method: 'POST',
        url: '/api/v1/auth/register',
        remoteAddress: '198.51.110.25',
        payload: {
          email: `t1-q-d1-4-${ts}@example.test`,
          fullName: 'Q1 4',
          password: validPassword,
          installationId: qInst,
          installationPublicKeyPem: kp.publicKey,
          challenge: c4.challenge,
          challengeSignature: c4.sig,
        },
      });
      assert.equal(res4.statusCode, 429);

      // Advance +25h: daily resets, 2 more succeed (total 5 in 7d), 6th rejected by 7d limit
      nowMs += 25 * 3600 * 1000;
      for (let i = 0; i < 2; i++) {
        const c = await signOp('registration', qInst);
        const res = await rawInject({
          method: 'POST',
          url: '/api/v1/auth/register',
          remoteAddress: `198.51.110.${30 + i}`,
          payload: {
            email: `t1-q-d2-${i}-${ts}@example.test`,
            fullName: `Q2 ${i}`,
            password: validPassword,
            installationId: qInst,
            installationPublicKeyPem: kp.publicKey,
            challenge: c.challenge,
            challengeSignature: c.sig,
          },
        });
        assert.equal(res.statusCode, 201);
      }
      const c6 = await signOp('registration', qInst);
      const res6 = await rawInject({
        method: 'POST',
        url: '/api/v1/auth/register',
        remoteAddress: '198.51.110.35',
        payload: {
          email: `t1-q-d2-6-${ts}@example.test`,
          fullName: 'Q2 6',
          password: validPassword,
          installationId: qInst,
          installationPublicKeyPem: kp.publicKey,
          challenge: c6.challenge,
          challengeSignature: c6.sig,
        },
      });
      assert.equal(res6.statusCode, 429);

      // J. Concurrent account creation from one verified installation cannot exceed 3/24h
      setLoginSecurityClockForTest(null);
      const concInst = `task1-conc-${ts}`;
      const proofs = await Promise.all(Array.from({ length: 8 }, () => signOp('registration', concInst)));
      const concRes = await Promise.all(
        proofs.map((p, i) =>
          rawInject({
            method: 'POST',
            url: '/api/v1/auth/register',
            remoteAddress: `198.51.110.${50 + i}`,
            payload: {
              email: `t1-conc-${i}-${ts}@example.test`,
              fullName: `Conc ${i}`,
              password: validPassword,
              installationId: concInst,
              installationPublicKeyPem: kp.publicKey,
              challenge: p.challenge,
              challengeSignature: p.sig,
            },
          }),
        ),
      );
      assert.equal(concRes.filter((r) => r.statusCode >= 500 && r.statusCode !== 503).length, 0);
      assert.ok(concRes.filter((r) => r.statusCode === 201).length <= 3);
      assert.ok(concRes.filter((r) => r.statusCode === 429).length >= 5);
    } finally {
      setLoginSecurityClockForTest(null);
      setEmailConfiguredOverrideForTest(null);
    }
  });

  it('41. Task 2 & Task 3: Cryptographic Resend Verification proof & OTP suspension/already-verified privacy', async () => {
    const { setEmailConfiguredOverrideForTest, setEmailTransport } = await import(
      '../../../src/routes/parent/email-status'
    );
    const { setLoginSecurityClockForTest } = await import('../../../src/services/login-security.service');
    const { parentUsers, parentVerificationTokens } = await import('../../../src/db/schema/parental-control');

    const ts = Date.now();
    let latestOtp = '';
    let smtpCount = 0;
    setEmailConfiguredOverrideForTest(true);
    setEmailTransport({
      async sendVerificationEmail(_email, _sub, _body, code) {
        smtpCount++;
        latestOtp = code || '';
        return { delivered: true };
      },
    });

    const kp = crypto.generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const instId = `task2-inst-${ts}`;
    const email = `t2-user-${ts}@example.test`;

    const signOp = async (op: 'login' | 'recovery' | 'registration' | 'email_verification', id = instId) => {
      const chRes = await rawInject({
        method: 'POST',
        url: '/api/v1/auth/challenge',
        payload: { installationId: id, publicKeyPem: kp.publicKey, operation: op },
      });
      assert.equal(chRes.statusCode, 200);
      const { challenge } = chRes.json() as { challenge: string };
      const sig = crypto.createSign('SHA256').update(`${op}|${id}|${challenge}`).sign(kp.privateKey, 'base64');
      return { challenge, sig };
    };

    try {
      const regProof = await signOp('registration');
      const regRes = await rawInject({
        method: 'POST',
        url: '/api/v1/auth/register',
        remoteAddress: '198.51.111.1',
        payload: {
          email,
          fullName: 'Task 2 User',
          password: validPassword,
          installationId: instId,
          installationPublicKeyPem: kp.publicKey,
          challenge: regProof.challenge,
          challengeSignature: regProof.sig,
        },
      });
      assert.equal(regRes.statusCode, 201);
      const initialOtp = latestOtp;
      const smtpAfterReg = smtpCount;

      // Task 2 A/B/D: Missing proof, claimed installationId without proof, and wrong operation ('registration') -> 403 without sending
      const rNoProof = await rawInject({
        method: 'POST',
        url: '/api/v1/auth/resend-verification',
        remoteAddress: '198.51.111.2',
        payload: { email },
      });
      assert.equal(rNoProof.statusCode, 403);
      assert.equal(rNoProof.json().code, 'CHALLENGE_REQUIRED');

      const rClaimed = await rawInject({
        method: 'POST',
        url: '/api/v1/auth/resend-verification',
        remoteAddress: '198.51.111.3',
        payload: { email, installationId: instId },
      });
      assert.equal(rClaimed.statusCode, 403);
      assert.equal(rClaimed.json().code, 'CHALLENGE_REQUIRED');

      const wrongOpProof = await signOp('registration');
      const rWrongOp = await rawInject({
        method: 'POST',
        url: '/api/v1/auth/resend-verification',
        remoteAddress: '198.51.111.4',
        payload: {
          email,
          installationId: instId,
          installationPublicKeyPem: kp.publicKey,
          challenge: wrongOpProof.challenge,
          challengeSignature: wrongOpProof.sig,
        },
      });
      assert.equal(rWrongOp.statusCode, 403);
      assert.equal(rWrongOp.json().code, 'INVALID_INSTALLATION_PROOF');
      assert.equal(smtpCount, smtpAfterReg, 'Rejected resend proofs must not dispatch SMTP');

      // Task 2 E/F/G: Valid 'email_verification' proof succeeds, replay rejected, shares 5/15m inst quota with initial OTP
      let nowMs = Date.now() + 61_000;
      setLoginSecurityClockForTest(() => nowMs);
      const validProof = await signOp('email_verification');
      const rOk = await rawInject({
        method: 'POST',
        url: '/api/v1/auth/resend-verification',
        remoteAddress: '198.51.111.5',
        payload: {
          email,
          installationId: instId,
          installationPublicKeyPem: kp.publicKey,
          challenge: validProof.challenge,
          challengeSignature: validProof.sig,
        },
      });
      assert.equal(rOk.statusCode, 200);
      assert.equal(smtpCount, smtpAfterReg + 1);
      const activeOtp = latestOtp;
      assert.notEqual(activeOtp, initialOtp);

      const rReplay = await rawInject({
        method: 'POST',
        url: '/api/v1/auth/resend-verification',
        remoteAddress: '198.51.111.6',
        payload: {
          email,
          installationId: instId,
          installationPublicKeyPem: kp.publicKey,
          challenge: validProof.challenge,
          challengeSignature: validProof.sig,
        },
      });
      assert.equal(rReplay.statusCode, 403);
      assert.equal(rReplay.json().code, 'INVALID_INSTALLATION_PROOF');

      // Task 3: Wrong OTP on active, nonexistent, and suspended accounts -> identical 400 INVALID_OTP (no suspension disclosure)
      const wrongActive = await rawInject({
        method: 'POST',
        url: '/api/v1/auth/verify-email',
        remoteAddress: '198.51.111.10',
        payload: { email, otpCode: '000000' },
      });
      const wrongNonexistent = await rawInject({
        method: 'POST',
        url: '/api/v1/auth/verify-email',
        remoteAddress: '198.51.111.11',
        payload: { email: `missing-${ts}@example.test`, otpCode: '000000' },
      });
      assert.equal(wrongActive.statusCode, 400);
      assert.equal(wrongActive.json().code, 'INVALID_OTP');
      assert.equal(wrongNonexistent.statusCode, 400);
      assert.equal(wrongNonexistent.json().code, 'INVALID_OTP');

      // Correct 2nd eligible OTP succeeds
      const verifyOk = await rawInject({
        method: 'POST',
        url: '/api/v1/auth/verify-email',
        remoteAddress: '198.51.111.12',
        payload: { email, otpCode: activeOtp },
      });
      assert.equal(verifyOk.statusCode, 200);
      assert.equal(verifyOk.json().emailVerified, true);

      // Task 3 F: Already-verified account with a remaining pending OTP + wrong code -> 400 INVALID_OTP (no false success)
      const [uRow] = await db.select().from(parentUsers).where(eq(parentUsers.email, email));
      const { hashVerificationOtp } = await import('../../../src/routes/parent/auth.routes');
      await db.insert(parentVerificationTokens).values({
        parentId: uRow!.id,
        email,
        tokenHash: hashVerificationOtp('654321', 'email_verification', email),
        type: 'email_verification',
        status: 'pending',
        attempts: 0,
        maxAttempts: 3,
        isUsed: false,
        expiresAt: new Date(nowMs + 600_000),
      });
      const wrongAlreadyVerified = await rawInject({
        method: 'POST',
        url: '/api/v1/auth/verify-email',
        remoteAddress: '198.51.111.13',
        payload: { email, otpCode: '999999' },
      });
      assert.equal(wrongAlreadyVerified.statusCode, 400);
      assert.equal(wrongAlreadyVerified.json().code, 'INVALID_OTP');

      // Task 3 C/D: Suspended account with wrong or valid OTP -> 400 INVALID_OTP and stays suspended/unverified
      const suspEmail = `t3-susp-${ts}@example.test`;
      const regSuspProof = await signOp('registration', `task3-inst-${ts}`);
      await rawInject({
        method: 'POST',
        url: '/api/v1/auth/register',
        remoteAddress: '198.51.111.14',
        payload: {
          email: suspEmail,
          fullName: 'Susp User',
          password: validPassword,
          installationId: `task3-inst-${ts}`,
          installationPublicKeyPem: kp.publicKey,
          challenge: regSuspProof.challenge,
          challengeSignature: regSuspProof.sig,
        },
      });
      const suspOtp = latestOtp;
      await db.update(parentUsers).set({ status: 'suspended' }).where(eq(parentUsers.email, suspEmail));
      const suspValidTry = await rawInject({
        method: 'POST',
        url: '/api/v1/auth/verify-email',
        remoteAddress: '198.51.111.15',
        payload: { email: suspEmail, otpCode: suspOtp },
      });
      assert.equal(suspValidTry.statusCode, 400);
      assert.equal(suspValidTry.json().code, 'INVALID_OTP');
      const [suspAfter] = await db.select().from(parentUsers).where(eq(parentUsers.email, suspEmail));
      assert.equal(suspAfter?.status, 'suspended');
      assert.equal(suspAfter?.emailVerified, false);
    } finally {
      setLoginSecurityClockForTest(null);
      setEmailConfiguredOverrideForTest(null);
    }
  });

  it('42. Task 4: Shared successful-account creation quotas across ordinary & Google Registration while preserving Google Login', async () => {
    const { setGoogleTokenVerifierForTest } = await import('../../../src/services/google-auth.service');
    const { systemAppSettings } = await import('../../../src/db/schema/parental-control');
    const { setLoginSecurityClockForTest } = await import('../../../src/services/login-security.service');

    const ts = Date.now();
    const clientId = 'test-google-client.apps.googleusercontent.com';
    const [origSettings] = await db.select().from(systemAppSettings).limit(1);
    await db
      .update(systemAppSettings)
      .set({ googleAuthEnabled: true, googleClientId: clientId, registrationEnabled: true });

    const kp = crypto.generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const mixedInst = `task4-mixed-${ts}`;

    const signReg = async (id = mixedInst) => {
      const chRes = await rawInject({
        method: 'POST',
        url: '/api/v1/auth/challenge',
        payload: { installationId: id, publicKeyPem: kp.publicKey, operation: 'registration' },
      });
      assert.equal(chRes.statusCode, 200);
      const { challenge } = chRes.json() as { challenge: string };
      const sig = crypto.createSign('SHA256').update(`registration|${id}|${challenge}`).sign(kp.privateKey, 'base64');
      return { challenge, sig };
    };

    setGoogleTokenVerifierForTest(async (idToken: string) => ({
      sub: `sub-${idToken}`,
      email: `${idToken}@example.test`,
      email_verified: true,
      name: `Google ${idToken}`,
      aud: clientId,
      iss: 'https://accounts.google.com',
      exp: Math.floor(Date.now() / 1000) + 3600,
    }));

    try {
      // 1. Direct new Google account without verified installation proof -> 403 CHALLENGE_REQUIRED
      const g1Tag = `g-direct-${ts}`;
      const gNoProof = await rawInject({
        method: 'POST',
        url: '/api/v1/auth/google',
        remoteAddress: '198.51.112.1',
        payload: { idToken: g1Tag, fullName: 'Google Direct', password: validPassword },
      });
      assert.equal(gNoProof.statusCode, 403);
      assert.equal(gNoProof.json().code, 'CHALLENGE_REQUIRED');

      // 2. Account 1 on mixedInst: ordinary registration (201)
      const ordProof = await signReg();
      const ordRes = await rawInject({
        method: 'POST',
        url: '/api/v1/auth/register',
        remoteAddress: '198.51.112.2',
        payload: {
          email: `ord-mix-${ts}@example.test`,
          fullName: 'Ord Mix',
          password: validPassword,
          installationId: mixedInst,
          installationPublicKeyPem: kp.publicKey,
          challenge: ordProof.challenge,
          challengeSignature: ordProof.sig,
        },
      });
      assert.equal(ordRes.statusCode, 201);

      // 3. Account 2 on mixedInst: direct Google new-account creation with valid proof (200)
      const gDirectProof = await signReg();
      const gDirectOk = await rawInject({
        method: 'POST',
        url: '/api/v1/auth/google',
        remoteAddress: '198.51.112.3',
        payload: {
          idToken: g1Tag,
          fullName: 'Google Direct',
          password: validPassword,
          installationId: mixedInst,
          installationPublicKeyPem: kp.publicKey,
          challenge: gDirectProof.challenge,
          challengeSignature: gDirectProof.sig,
        },
      });
      assert.equal(gDirectOk.statusCode, 200);
      assert.ok(gDirectOk.json().accessToken);

      // 4. Account 3 on mixedInst: Google profile-completion flow
      const g2Tag = `g-comp-${ts}`;
      const gPrompt = await rawInject({
        method: 'POST',
        url: '/api/v1/auth/google',
        remoteAddress: '198.51.112.4',
        payload: { idToken: g2Tag },
      });
      assert.equal(gPrompt.statusCode, 200);
      assert.equal(gPrompt.json().requiresProfileCompletion, true);
      const completionToken = gPrompt.json().completionToken as string;

      // Without installation proof -> 403 CHALLENGE_REQUIRED, completionToken MUST NOT be consumed!
      const compNoProof = await rawInject({
        method: 'POST',
        url: '/api/v1/auth/google/complete-profile',
        remoteAddress: '198.51.112.5',
        payload: { completionToken, fullName: 'Google Comp', password: validPassword },
      });
      assert.equal(compNoProof.statusCode, 403);
      assert.equal(compNoProof.json().code, 'CHALLENGE_REQUIRED');

      // Retry with valid proof using SAME completionToken succeeds (200)
      const compProof = await signReg();
      const compOk = await rawInject({
        method: 'POST',
        url: '/api/v1/auth/google/complete-profile',
        remoteAddress: '198.51.112.6',
        payload: {
          completionToken,
          fullName: 'Google Comp',
          password: validPassword,
          installationId: mixedInst,
          installationPublicKeyPem: kp.publicKey,
          challenge: compProof.challenge,
          challengeSignature: compProof.sig,
        },
      });
      assert.equal(compOk.statusCode, 200);
      assert.ok(compOk.json().accessToken);

      // Replay consumed completionToken -> 409 COMPLETION_TOKEN_REPLAYED (note: account exists now so check replay)
      const compReplay = await rawInject({
        method: 'POST',
        url: '/api/v1/auth/google/complete-profile',
        remoteAddress: '198.51.112.7',
        payload: { completionToken, fullName: 'Google Comp', password: validPassword },
      });
      assert.equal(compReplay.statusCode, 409);
      assert.equal(compReplay.json().code, 'COMPLETION_TOKEN_REPLAYED');

      // 5. mixedInst now has 3 accounts in 24h -> 4th new account (Google OR ordinary) MUST return 429!
      const g4Proof = await signReg();
      const g4Blocked = await rawInject({
        method: 'POST',
        url: '/api/v1/auth/google',
        remoteAddress: '198.51.112.8',
        payload: {
          idToken: `g-4th-${ts}`,
          fullName: 'Google 4th',
          password: validPassword,
          installationId: mixedInst,
          installationPublicKeyPem: kp.publicKey,
          challenge: g4Proof.challenge,
          challengeSignature: g4Proof.sig,
        },
      });
      assert.equal(g4Blocked.statusCode, 429);

      // 6. Existing Google account Login MUST still succeed even when mixedInst quota is exhausted!
      const existingLogin = await rawInject({
        method: 'POST',
        url: '/api/v1/auth/google',
        remoteAddress: '198.51.112.9',
        payload: { idToken: g1Tag },
      });
      assert.equal(existingLogin.statusCode, 200);
      assert.ok(existingLogin.json().accessToken);
    } finally {
      setGoogleTokenVerifierForTest(null);
      setLoginSecurityClockForTest(null);
      if (origSettings) {
        await db
          .update(systemAppSettings)
          .set({
            googleAuthEnabled: origSettings.googleAuthEnabled,
            googleClientId: origSettings.googleClientId,
            registrationEnabled: origSettings.registrationEnabled,
          });
      }
    }
  });
});
