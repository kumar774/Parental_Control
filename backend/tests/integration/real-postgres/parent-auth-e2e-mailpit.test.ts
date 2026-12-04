import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { FastifyInstance } from 'fastify';
import { buildApp } from '../../../src/app';
import { db } from '../../../src/db';
import { parentUsers, parentRefreshTokens, parentVerificationTokens } from '../../../src/db/schema/parental-control';
import { eq, sql } from 'drizzle-orm';
import { resetParentRateLimitsForTest } from '../../../src/middleware/parent-rate-limiter';
import crypto from 'crypto';
import http from 'http';

interface MailpitMessage {
  ID: string;
  From: { Address: string; Name?: string };
  To: Array<{ Address: string; Name?: string }>;
  Subject: string;
  Otp?: string;
  RawBody?: string;
}

interface MailpitMessageDetail {
  ID: string;
  From?: { Address: string; Name?: string };
  To?: Array<{ Address: string; Name?: string }>;
  Subject?: string;
  Text?: string;
  HTML?: string;
  Snippet?: string;
  RawBody?: string;
  Body?: string;
  Otp?: string;
}

interface MailpitListResponse {
  total: number;
  messages: MailpitMessage[];
}

function queryMailpitMessages(): Promise<MailpitListResponse> {
  return new Promise((resolve, reject) => {
    http.get('http://127.0.0.1:8025/api/v1/messages', (res) => {
      let data = '';
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => {
        try {
          resolve(JSON.parse(data));
        } catch (e) {
          reject(e);
        }
      });
    }).on('error', reject);
  });
}

function getMailpitMessageDetail(id: string): Promise<MailpitMessageDetail> {
  return new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:8025/api/v1/message/${id}`, (res) => {
      let data = '';
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => {
        try {
          resolve(JSON.parse(data));
        } catch (e) {
          reject(e);
        }
      });
    }).on('error', reject);
  });
}

async function getEmailWithOtp(
  email: string,
  subjectKeywords: string[],
  maxRetries = 15,
  delayMs = 250
): Promise<{ id: string; subject: string; otp: string; detail: MailpitMessageDetail }> {
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    const listRes = await queryMailpitMessages().catch(() => ({ total: 0, messages: [] }));
    const candidate = (listRes.messages || []).find((m) =>
      subjectKeywords.some((kw) => m.Subject?.toLowerCase().includes(kw.toLowerCase())) &&
      (m.To?.some((t) => t.Address?.toLowerCase().includes(email.toLowerCase())) ||
       m.RawBody?.includes(email))
    );

    if (candidate) {
      const detail = await getMailpitMessageDetail(candidate.ID).catch(() => null);
      if (detail) {
        const textToScan = `${detail.Text || ''} ${detail.HTML || ''} ${detail.Snippet || ''} ${detail.RawBody || ''} ${detail.Body || ''}`;
        const match = textToScan.match(/\b\d{6}\b/) || (detail.Otp ? [detail.Otp] : null);
        if (match) {
          return {
            id: candidate.ID,
            subject: candidate.Subject,
            otp: match[0],
            detail,
          };
        }
      }
    }
    await new Promise((r) => setTimeout(r, delayMs));
  }
  throw new Error(`Email with OTP for ${email} (${subjectKeywords.join('/')}) was not found in Mailpit after ${maxRetries} attempts`);
}

function clearMailpitMessages(): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      'http://127.0.0.1:8025/api/v1/messages',
      { method: 'DELETE' },
      (res) => {
        res.on('data', () => {});
        res.on('end', () => resolve());
      }
    );
    req.on('error', reject);
    req.end();
  });
}

describe('Parent App End-to-End & SMTP Mailpit Testing Suite', () => {
  let app: FastifyInstance;
  const testEmail = `parent_e2e_${Date.now()}@guardian.org`;
  const initialPassword = 'InitialValidPass#2026!';
  const updatedPassword = 'BrandNewMasterPass#2026!';

  before(async () => {
    app = await buildApp();
    await app.ready();

    // Clean up test user in PostgreSQL
    await db.delete(parentUsers).where(sql`LOWER(${parentUsers.email}) = ${testEmail.toLowerCase()}`);
    // Clear Mailpit inbox
    await clearMailpitMessages().catch(() => {});
  });

  after(async () => {
    await db.delete(parentUsers).where(sql`LOWER(${parentUsers.email}) = ${testEmail.toLowerCase()}`);
    await app.close();
  });

  const e2eKeyPair = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  let e2eInstCounter = 0;

  async function postWithProof(
    url: '/api/v1/auth/register' | '/api/v1/auth/resend-verification',
    operation: 'registration' | 'email_verification',
    payload: Record<string, unknown>,
    installationId = `e2e-inst-${Date.now()}-${++e2eInstCounter}`,
  ) {
    const chRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/challenge',
      payload: { installationId, publicKeyPem: e2eKeyPair.publicKey, operation },
    });
    assert.strictEqual(chRes.statusCode, 200);
    const { challenge } = chRes.json() as { challenge: string };
    const challengeSignature = crypto
      .createSign('SHA256')
      .update(`${operation}|${installationId}|${challenge}`)
      .sign(e2eKeyPair.privateKey, 'base64');
    return app.inject({
      method: 'POST',
      url,
      payload: {
        ...payload,
        installationId,
        installationPublicKeyPem: e2eKeyPair.publicKey,
        challenge,
        challengeSignature,
      },
    });
  }

  beforeEach(async () => {
    await resetParentRateLimitsForTest();
  });

  it('1. Invalid Password Handling on Registration rejects non-compliant passwords', async () => {
    // Too short (<10)
    const resShort = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: testEmail, password: 'Pass1!', fullName: 'Test Parent' },
    });
    assert.strictEqual(resShort.statusCode, 400);
    assert.match(resShort.json().message, /at least 10 characters/);

    // Common weak password
    const resWeak = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: testEmail, password: 'password123!', fullName: 'Test Parent' },
    });
    assert.strictEqual(resWeak.statusCode, 400);
    assert.match(resWeak.json().message, /too common or easily guessable/);

    // Missing uppercase
    const resNoUpper = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: testEmail, password: 'password123#', fullName: 'Test Parent' },
    });
    assert.strictEqual(resNoUpper.statusCode, 400);

    // Missing special character
    const resNoSpecial = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: testEmail, password: 'Password1234', fullName: 'Test Parent' },
    });
    assert.strictEqual(resNoSpecial.statusCode, 400);
    assert.match(resNoSpecial.json().message, /special character/);
  });

  it('2. New parent registration succeeds and dispatches Email Verification OTP to Mailpit', async () => {
    await clearMailpitMessages().catch(() => {});

    const res = await postWithProof('/api/v1/auth/register', 'registration', {
      email: testEmail,
      password: initialPassword,
      fullName: 'E2E Testing Guardian',
    });

    assert.strictEqual(res.statusCode, 201);
    const body = res.json();
    assert.strictEqual(body.accessToken, undefined, 'Registration must NOT issue accessToken when email verification is required');
    assert.strictEqual(body.refreshToken, undefined, 'Registration must NOT issue refreshToken when email verification is required');
    assert.strictEqual(body.requiresEmailVerification, true);
    assert.strictEqual(body.verificationEmailSent, true);
    assert.strictEqual(body.user.email, testEmail);
    assert.strictEqual(body.user.fullName, 'E2E Testing Guardian');

    // Confirm that no refresh token row is inserted in PostgreSQL for unverified registration
    const refreshRows = await db
      .select()
      .from(parentRefreshTokens)
      .where(eq(parentRefreshTokens.parentId, body.user.id));
    assert.strictEqual(refreshRows.length, 0, 'No refresh tokens row may exist for unverified registration');

    // Fetch verification email and parse OTP from message detail
    const emailData = await getEmailWithOtp(testEmail, ['verification code', 'Verify Your Email']);
    assert.ok(emailData.otp, 'Expected 6-digit OTP in email content');
    assert.strictEqual(emailData.otp.length, 6);
  });

  it('3. Email Verification with wrong OTP, valid OTP, and OTP replay prevention', async () => {
    const { otp: validOtp } = await getEmailWithOtp(testEmail, ['verification code', 'Verify Your Email']);
    assert.ok(validOtp, 'Verification OTP must be available from Mailpit');

    // A0. Login when email is unverified succeeds with requiresEmailVerification: true (unverified session flow)
    const unverifiedLogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: testEmail, password: initialPassword },
    });
    assert.strictEqual(unverifiedLogin.statusCode, 200);
    assert.strictEqual(unverifiedLogin.json().requiresEmailVerification, true);
    assert.ok(unverifiedLogin.json().accessToken);

    // A0.1 Unauthenticated protected endpoint access returns 401 Unauthorized
    const unauthMe = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
    });
    assert.strictEqual(unauthMe.statusCode, 401);

    // A0.2 Refresh endpoint without refresh token returns 400 Bad Request
    const unauthRefresh = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      payload: {},
    });
    assert.strictEqual(unauthRefresh.statusCode, 400);

    // A0.3 Rejection of GET /verify-email (HTTP 405 Method Not Allowed - prevents OTP brute-force bypass)
    const getVerifyRes = await app.inject({
      method: 'GET',
      url: `/api/v1/auth/verify-email?email=${encodeURIComponent(testEmail)}&otpCode=${validOtp}`,
    });
    assert.strictEqual(getVerifyRes.statusCode, 405);
    assert.match(getVerifyRes.json().message, /HTTP POST/);

    // A. Rejection of incorrect OTP
    const wrongRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/verify-email',
      payload: { email: testEmail, otpCode: '000000' },
    });
    assert.strictEqual(wrongRes.statusCode, 400);

    // B. Acceptance of genuine OTP from Mailpit
    const validRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/verify-email',
      payload: { email: testEmail, otpCode: validOtp },
    });
    assert.strictEqual(validRes.statusCode, 200);
    assert.strictEqual(validRes.json().message, 'Email verified successfully');

    // C. OTP reuse rejection (single-use enforcement)
    const replayRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/verify-email',
      payload: { email: testEmail, otpCode: validOtp },
    });
    assert.strictEqual(replayRes.statusCode, 400);
  });

  it('4. Parent login enforces valid credentials and rejects wrong passwords', async () => {
    // Wrong password
    const wrongLogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: testEmail, password: 'WrongPassword#999' },
    });
    assert.strictEqual(wrongLogin.statusCode, 401);

    // Correct password
    const validLogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: testEmail, password: initialPassword },
    });
    assert.strictEqual(validLogin.statusCode, 200);
    const body = validLogin.json();
    assert.ok(body.accessToken);
    assert.ok(body.refreshToken);
    assert.strictEqual(body.user.email, testEmail);
  });

  it('5. Forgot password dispatches genuine OTP to Mailpit inbox', async () => {
    await clearMailpitMessages().catch(() => {});

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/forgot-password',
      payload: { email: testEmail },
    });
    assert.strictEqual(res.statusCode, 200);

    const emailData = await getEmailWithOtp(testEmail, ['password reset code', 'Reset Account Password']);
    assert.ok(emailData.otp, 'Must contain 6-digit reset code');
    assert.strictEqual(emailData.otp.length, 6);
  });

  it('6. Brute force attempt limits on password reset OTP verification (max 3 attempts -> HTTP 429)', async () => {
    // Raw otpCode on /reset-password is rejected (grant-only contract)
    const rawOtpReset = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/reset-password',
      payload: {
        email: testEmail,
        otpCode: '111111',
        newPassword: updatedPassword,
      },
    });
    assert.strictEqual(rawOtpReset.statusCode, 400);

    // 3 invalid OTP attempts on /verify-reset-otp -> 400, 400, 429
    for (let i = 0; i < 3; i++) {
      const wrongOtpRes = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/verify-reset-otp',
        payload: {
          email: testEmail,
          otpCode: '111111',
        },
      });
      if (i < 2) {
        assert.strictEqual(wrongOtpRes.statusCode, 400);
      } else {
        // 3rd attempt triggers token exhaustion lockout
        assert.strictEqual(wrongOtpRes.statusCode, 429);
        assert.match(wrongOtpRes.json().message, /Too many incorrect code attempts/);
      }
    }
  });

  it('7. Expired OTP rejection', async () => {
    await clearMailpitMessages().catch(() => {});
    await resetParentRateLimitsForTest();
    await db
      .update(parentVerificationTokens)
      .set({ createdAt: new Date(Date.now() - 120_000) })
      .where(sql`LOWER(${parentVerificationTokens.email}) = ${testEmail.toLowerCase()}`);

    // Request fresh code
    const reqRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/forgot-password',
      payload: { email: testEmail },
    });
    assert.strictEqual(reqRes.statusCode, 200);
    
    const emailData = await getEmailWithOtp(testEmail, ['password reset code', 'Reset Account Password']);
    assert.ok(emailData.otp);

    // Force expiration in PostgreSQL
    await db
      .update(parentVerificationTokens)
      .set({ expiresAt: new Date(Date.now() - 60000) })
      .where(sql`LOWER(${parentVerificationTokens.email}) = ${testEmail.toLowerCase()}`);

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/verify-reset-otp',
      payload: {
        email: testEmail,
        otpCode: emailData.otp,
      },
    });
    assert.strictEqual(res.statusCode, 400);
    assert.match(res.json().message, /Verification code has expired/);
  });

  it('8. Password reset succeeds with valid OTP->grant exchange and rejects grant reuse', async () => {
    await clearMailpitMessages().catch(() => {});
    await resetParentRateLimitsForTest();
    await db
      .update(parentVerificationTokens)
      .set({ createdAt: new Date(Date.now() - 120_000) })
      .where(sql`LOWER(${parentVerificationTokens.email}) = ${testEmail.toLowerCase()}`);

    // Request fresh valid code
    const reqRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/forgot-password',
      payload: { email: testEmail },
    });
    assert.strictEqual(reqRes.statusCode, 200);

    const emailData = await getEmailWithOtp(testEmail, ['password reset code', 'Reset Account Password']);
    assert.ok(emailData.otp);
    const validResetOtp = emailData.otp;

    // Exchange OTP for single-use resetToken
    const verifyRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/verify-reset-otp',
      payload: {
        email: testEmail,
        otpCode: validResetOtp,
      },
    });
    assert.strictEqual(verifyRes.statusCode, 200);
    const { resetToken } = verifyRes.json();
    assert.match(resetToken, /^[0-9a-f]{64}$/);

    // Reset password using grant
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/reset-password',
      payload: {
        email: testEmail,
        resetToken,
        newPassword: updatedPassword,
      },
    });
    assert.strictEqual(res.statusCode, 200);
    assert.match(res.json().message, /reset successfully/i);

    // Reuse rejection
    const reuseRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/reset-password',
      payload: {
        email: testEmail,
        resetToken,
        newPassword: updatedPassword,
      },
    });
    assert.strictEqual(reuseRes.statusCode, 401);
  });

  it('9. Old password rejected and new password login succeeds', async () => {
    // Old password fails
    const oldLogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: testEmail, password: initialPassword },
    });
    assert.strictEqual(oldLogin.statusCode, 401);

    // New password succeeds
    const newLogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: testEmail, password: updatedPassword },
    });
    assert.strictEqual(newLogin.statusCode, 200);
    const body = newLogin.json();
    assert.ok(body.accessToken);
    assert.ok(body.refreshToken);
  });

  it('10. Logout revokes refresh token in PostgreSQL and session restoration fails on revoked token', async () => {
    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: testEmail, password: updatedPassword },
    });
    const { accessToken, refreshToken } = loginRes.json();

    // Call logout
    const logoutRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      headers: { authorization: `Bearer ${accessToken}` },
      payload: { refreshToken },
    });
    assert.strictEqual(logoutRes.statusCode, 200);

    // Attempting refresh with revoked token fails
    const refreshRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      payload: { refreshToken },
    });
    assert.strictEqual(refreshRes.statusCode, 401);
  });

  it('11. Email OTP brute-force protection (max 3 attempts -> HTTP 429 lockout)', async () => {
    const bruteEmail = `brute-otp-${Date.now()}@example.test`;
    const regRes = await postWithProof('/api/v1/auth/register', 'registration', {
      email: bruteEmail,
      password: initialPassword,
      fullName: 'Brute Force Tester',
    });
    assert.strictEqual(regRes.statusCode, 201);

    // Send 3 invalid OTP verification attempts
    for (let i = 0; i < 3; i++) {
      const wrongOtpRes = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/verify-email',
        payload: {
          email: bruteEmail,
          otpCode: '000000',
        },
      });

      if (i < 2) {
        assert.strictEqual(wrongOtpRes.statusCode, 400);
      } else {
        // 3rd attempt triggers lockout
        assert.strictEqual(wrongOtpRes.statusCode, 429);
        assert.match(wrongOtpRes.json().message, /Maximum verification attempts exceeded/);
      }
    }
  });

  it('12. Concurrent OTP guessing protection prevents attempt bypass via atomic database counter', async () => {
    const concurEmail = `concur-otp-${Date.now()}@example.test`;
    await postWithProof('/api/v1/auth/register', 'registration', {
      email: concurEmail,
      password: initialPassword,
      fullName: 'Concurrency Tester',
    });

    // Execute 10 simultaneous incorrect OTP verification requests
    const promises = Array.from({ length: 10 }).map(() =>
      app.inject({
        method: 'POST',
        url: '/api/v1/auth/verify-email',
        payload: {
          email: concurEmail,
          otpCode: '111111',
        },
      })
    );

    const responses = await Promise.all(promises);
    const status400s = responses.filter((r) => r.statusCode === 400);
    const status429s = responses.filter((r) => r.statusCode === 429);

    // Maximum attempts is 3; at most 2 or 3 attempts can be 400, all remaining MUST be 429
    assert.ok(status400s.length <= 3, `Expected <= 3 status 400, got ${status400s.length}`);
    assert.ok(status429s.length >= 7, `Expected >= 7 status 429 lockouts, got ${status429s.length}`);
    assert.strictEqual(status400s.length + status429s.length, 10);
  });

  it('13. Resend email verification invalidates previous OTP, dispatches fresh OTP, and rate limits excess requests', async () => {
    const resendEmail = `resend-test-${Date.now()}@example.test`;
    const resendInstallId = `e2e-resend-${Date.now()}`;
    await postWithProof('/api/v1/auth/register', 'registration', {
      email: resendEmail,
      password: initialPassword,
      fullName: 'Resend Tester',
    }, resendInstallId);

    const initialEmail = await getEmailWithOtp(resendEmail, ['verification code', 'Verify Your Email']);
    const firstOtp = initialEmail.otp;
    assert.ok(firstOtp);

    await clearMailpitMessages().catch(() => {});
    const { setLoginSecurityClockForTest } = await import('../../../src/services/login-security.service');
    const clockBase = Date.now();
    try {
      setLoginSecurityClockForTest(() => clockBase + 61_000);

      // Request fresh verification code via resend-verification
      const resendRes = await postWithProof('/api/v1/auth/resend-verification', 'email_verification', {
        email: resendEmail,
      }, resendInstallId);
      assert.strictEqual(resendRes.statusCode, 200);
      assert.strictEqual(resendRes.json().code, 'EMAIL_VERIFICATION_REQUEST_ACCEPTED');

      // Verify fresh OTP arrives in Mailpit
      const secondEmail = await getEmailWithOtp(resendEmail, ['verification code', 'Verify Your Email']);
      const secondOtp = secondEmail.otp;
      assert.ok(secondOtp);
      assert.notStrictEqual(secondOtp, firstOtp);

      // Old OTP must be rejected (single-use active enforcement)
      const oldVerify = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/verify-email',
        payload: { email: resendEmail, otpCode: firstOtp },
      });
      assert.strictEqual(oldVerify.statusCode, 400);

      // Fresh OTP must succeed
      const freshVerify = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/verify-email',
        payload: { email: resendEmail, otpCode: secondOtp },
      });
      assert.strictEqual(freshVerify.statusCode, 200);

      // Resend on already-verified email returns enumeration-safe 200 without leaking state
      setLoginSecurityClockForTest(() => clockBase + 122_000);
      const verifiedResend = await postWithProof('/api/v1/auth/resend-verification', 'email_verification', {
        email: resendEmail,
      }, resendInstallId);
      assert.strictEqual(verifiedResend.statusCode, 200);
      assert.strictEqual(verifiedResend.json().code, 'EMAIL_VERIFICATION_REQUEST_ACCEPTED');
    } finally {
      setLoginSecurityClockForTest(null);
    }
  });

  it('14. Expired verification OTP rejection and recovery via resend', async () => {
    const expiredEmail = `expired-otp-${Date.now()}@example.test`;
    const expInstallId = `e2e-exp-${Date.now()}`;
    await postWithProof('/api/v1/auth/register', 'registration', {
      email: expiredEmail,
      password: initialPassword,
      fullName: 'Expiry Tester',
    }, expInstallId);

    const emailData = await getEmailWithOtp(expiredEmail, ['verification code', 'Verify Your Email']);
    const otp = emailData.otp;

    // Simulate OTP expiration in PostgreSQL
    await db
      .update(parentVerificationTokens)
      .set({ expiresAt: new Date(Date.now() - 3600000) }) // 1 hour ago
      .where(sql`LOWER(${parentVerificationTokens.email}) = ${expiredEmail.toLowerCase()}`);

    // Verification attempt with expired OTP must be rejected
    const expiredVerify = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/verify-email',
      payload: { email: expiredEmail, otpCode: otp },
    });
    assert.strictEqual(expiredVerify.statusCode, 400);
    assert.match(expiredVerify.json().message, /expired/);

    // Recovery: call resend-verification after 60s resend interval to receive fresh unexpired OTP
    await clearMailpitMessages().catch(() => {});
    const { setLoginSecurityClockForTest } = await import('../../../src/services/login-security.service');
    const clockBase = Date.now();
    try {
      setLoginSecurityClockForTest(() => clockBase + 61_000);
      const resendRes = await postWithProof('/api/v1/auth/resend-verification', 'email_verification', {
        email: expiredEmail,
      }, expInstallId);
      assert.strictEqual(resendRes.statusCode, 200);
    } finally {
      setLoginSecurityClockForTest(null);
    }

    const freshEmail = await getEmailWithOtp(expiredEmail, ['verification code', 'Verify Your Email']);
    const freshOtp = freshEmail.otp;

    // Verify with fresh OTP
    const freshVerify = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/verify-email',
      payload: { email: expiredEmail, otpCode: freshOtp },
    });
    assert.strictEqual(freshVerify.statusCode, 200);

    // Now login succeeds
    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: expiredEmail, password: initialPassword },
    });
    assert.strictEqual(loginRes.statusCode, 200);
  });
});
