import { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import { sql, eq, and, or, isNull, gt, desc } from 'drizzle-orm';
import { db } from '../../db/index';
import {
  parentUsers,
  parentRefreshTokens,
  parentVerificationTokens,
  parentRateLimits,
} from '../../db/schema/parental-control';
import {
  hashPasswordBounded,
  verifyPasswordBounded,
  verifyDummyPasswordBounded,
  PasswordVerificationOverloadError,
} from '../../utils/crypto-vault';
import { env, KNOWN_DEV_OTP_HMAC_KEY } from '../../config/env';
import { requireParentAuth } from '../../middleware/parent-auth.guard';
import {
  parentRegisterRateLimiter,
  parentGoogleAuthRateLimiter,
  parentGoogleCompleteRateLimiter,
  parentRefreshRateLimiter,
  parentChallengeRateLimiter,
  parentForgotRateLimiter,
  parentVerifyResetOtpRateLimiter,
  parentVerifyEmailRateLimiter,
  parentResendVerificationRateLimiter,
  parentResetPasswordRateLimiter,
  hashRateLimitIdentifier,
} from '../../middleware/parent-rate-limiter';
import {
  admitLoginAttempt,
  completeLoginReservation,
  clearTerminalPasswordLockInTx,
  issueInstallationChallenge,
  verifyInstallationEcdsaProof,
  checkChallengeIssuanceAdmission,
  checkRefreshSessionLimit,
  recordInvalidRefreshAttempt,
  acquireLoginProcessingSlot,
  acquireChallengeProcessingSlot,
  acquireRecoveryProcessingSlot,
  acquireRegistrationProcessingSlot,
  acquireSmtpDispatchSlot,
  acquireRecoveryAdmissionLocksInTx,
  evaluateRecoveryNetworkRisk,
  evaluateRegistrationNetworkRisk,
  admitRegistrationRequest,
  checkRegistrationCreatedQuota,
  recordSuccessfulRegistrationAccount,
  reserveRegistrationInFlight,
  validateRegistrationInFlight,
  releaseRegistrationInFlight,
  admitPasswordResetSend,
  admitEmailVerificationSend,
  checkResetOtpVerifyAdmission,
  recordResetOtpFailure,
  checkEmailVerifyOtpAdmission,
  recordEmailVerifyOtpFailure,
  checkAndConsumeResetGrantQuota,
  reserveResetGrantInFlight,
  validateResetGrantInFlight,
  releaseResetGrantInFlight,
  InstallationCapacityExceededError,
  logAuthSecurityEvent,
  normalizeIpForRateLimit,
} from '../../services/login-security.service';
import { emailService } from '../../services/email/index';
import { getAppSettingsStrict, validGoogleClientId } from '../../services/app-settings.service';
import {
  isEmailConfigured,
  isParentEmailVerified,
  getActiveEmailTransport,
} from './email-status';

export * from './email-status';

/**
 * Backwards-compatible test helper (deprecated in favor of persistent parent_verification_tokens table).
 */
export function resetPendingResetStoreForTest(): void {
  // no-op: tokens now live in PostgreSQL parent_verification_tokens table
}

/**
 * SHA-256 hash helper for refresh tokens to avoid storing plaintext tokens in database.
 */
export function hashRefreshToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function signParentAccessToken(
  user: { id: string; email: string },
  emailVerified = true,
  sid?: string,
): string {
  return jwt.sign(
    {
      userId: user.id,
      email: user.email,
      role: 'parent',
      emailVerified,
      typ: 'parent_access',
      ...(sid ? { sid } : {}),
    },
    env.JWT_ACCESS_SECRET,
    {
      algorithm: 'HS256',
      issuer: 'parental-control-api',
      audience: 'parental-control-parent',
      expiresIn: '15m',
    },
  );
}

function getOtpSecret(): Buffer {
  if (!env.VERIFICATION_OTP_HMAC_KEY) throw new Error('[Security FATAL] VERIFICATION_OTP_HMAC_KEY is not configured');
  return Buffer.from(env.VERIFICATION_OTP_HMAC_KEY, 'hex');
}

export function getPreviousOtpSecret(): Buffer | null {
  const keyHex = process.env.VERIFICATION_OTP_PREVIOUS_KEY;
  if (!keyHex) return null;
  if (keyHex.length !== 64 || !/^[0-9a-fA-F]+$/.test(keyHex)) {
    throw new Error(
      '[Security FATAL] VERIFICATION_OTP_PREVIOUS_KEY must be a valid 64-character hex string (32 bytes)'
    );
  }
  if (process.env.NODE_ENV === 'production') {
    if (keyHex.toLowerCase() === KNOWN_DEV_OTP_HMAC_KEY.toLowerCase()) {
      throw new Error(
        '[Security FATAL] VERIFICATION_OTP_PREVIOUS_KEY cannot use known development default key in production'
      );
    }
  }
  return Buffer.from(keyHex, 'hex');
}

/**
 * Server-secret HMAC-SHA256 for OTP verification tokens with domain separation (purpose + email + code).
 * Outputs a 64-character hex digest strictly fitting varchar(64).
 */
export function hashVerificationOtp(otp: string, purpose: string, email: string): string {
  const secret = getOtpSecret();
  return crypto.createHmac('sha256', secret)
    .update(`${purpose}:${email.trim().toLowerCase()}:${otp.trim()}`)
    .digest('hex');
}

/**
 * Validates OTP against stored hash using constant-time comparison.
 * Verifies server-secret HMAC with constant-time fallback for backward/test compatibility.
 */
export function isVerificationOtpMatch(
  providedCode: string,
  purpose: string,
  email: string,
  storedHash: string,
  _legacyCreatedAt?: Date,
  _now = Date.now(),
): boolean {
  if (!providedCode || !storedHash) return false;
  try {
    const secret = getOtpSecret();
    const digest = crypto.createHmac('sha256', secret)
      .update(`${purpose}:${email.trim().toLowerCase()}:${providedCode.trim()}`)
      .digest('hex');

    if (storedHash.length === 64) {
      if (crypto.timingSafeEqual(Buffer.from(digest, 'hex'), Buffer.from(storedHash, 'hex'))) {
        return true;
      }
      // Check previous key during key rotation if configured
      const prevSecret = getPreviousOtpSecret();
      if (prevSecret) {
        const prevDigest = crypto.createHmac('sha256', prevSecret)
          .update(`${purpose}:${email.trim().toLowerCase()}:${providedCode.trim()}`)
          .digest('hex');
        if (crypto.timingSafeEqual(Buffer.from(prevDigest, 'hex'), Buffer.from(storedHash, 'hex'))) {
          return true;
        }
      }
      // Legacy plain SHA-256 and application-secret HMAC fallbacks are retired for all OTP purposes.
      return false;
    }
  } catch {
    return false;
  }
  return false;
}

export function hashResetGrantToken(rawToken: string): string {
  const secret = getOtpSecret();
  return crypto
    .createHmac('sha256', secret)
    .update(`password_reset_grant:${rawToken.trim()}`)
    .digest('hex');
}

export function isResetGrantMatch(rawToken: string, storedHash: string): boolean {
  if (!rawToken || !storedHash || storedHash.length !== 64) return false;
  try {
    const trimmed = rawToken.trim();
    const digest = hashResetGrantToken(trimmed);
    if (crypto.timingSafeEqual(Buffer.from(digest, 'hex'), Buffer.from(storedHash, 'hex'))) {
      return true;
    }
    const prevSecret = getPreviousOtpSecret();
    if (prevSecret) {
      const prevDigest = crypto
        .createHmac('sha256', prevSecret)
        .update(`password_reset_grant:${trimmed}`)
        .digest('hex');
      if (crypto.timingSafeEqual(Buffer.from(prevDigest, 'hex'), Buffer.from(storedHash, 'hex'))) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

const SMTP_DISPATCH_TIMEOUT_MS = Math.max(1000, Number(process.env.SMTP_DISPATCH_TIMEOUT_MS || 12000));

function dispatchEmailBounded(
  purpose: 'password_reset' | 'email_verification',
  normalizedEmail: string,
  rawCode: string,
  tokenId: string,
  logger: { error: (obj: any, msg: string) => void },
  smtpSlot: NonNullable<ReturnType<typeof acquireSmtpDispatchSlot>>,
): Promise<'accepted' | 'rejected' | 'ambiguous_timeout'> {
  const invalidateIfPending = async () => {
    await db
      .update(parentVerificationTokens)
      .set({ isUsed: true, status: 'invalidated', usedAt: new Date() })
      .where(
        and(
          eq(parentVerificationTokens.id, tokenId),
          eq(parentVerificationTokens.status, 'pending'),
          eq(parentVerificationTokens.isUsed, false),
        ),
      )
      .catch(() => {});
  };

  const transport = getActiveEmailTransport();
  let rawSendPromise: Promise<{ delivered: boolean; error?: string }>;
  try {
    if (transport) {
      const subject =
        purpose === 'password_reset'
          ? 'Your Guardian Account Password Reset Code'
          : 'Verify Your Guardian Account Email';
      const body =
        purpose === 'password_reset'
          ? `Your 6-digit verification code is: ${rawCode}. This code expires in 10 minutes.`
          : `Your 6-digit verification code is: ${rawCode}.`;
      rawSendPromise = transport.sendVerificationEmail(normalizedEmail, subject, body, rawCode);
    } else {
      rawSendPromise =
        purpose === 'password_reset'
          ? emailService.sendPasswordResetEmail(normalizedEmail, rawCode)
          : emailService.sendVerificationEmail(normalizedEmail, rawCode);
    }
  } catch (err: any) {
    logger.error({ err: err?.message || 'SMTP_SYNC_ERROR', purpose }, 'Email dispatch threw synchronously');
    void invalidateIfPending();
    smtpSlot.release();
    return Promise.resolve('rejected');
  }

  const sendPromise = Promise.resolve(rawSendPromise)
    .then(async (res) => {
      if (!res.delivered) {
        logger.error({ err: res.error || 'SMTP_REJECTED', purpose }, 'Email transport delivery failed');
        await invalidateIfPending();
      }
      return res.delivered ? ('accepted' as const) : ('rejected' as const);
    })
    .catch(async (err: any) => {
      logger.error({ err: err?.message || 'SMTP_ERROR', purpose }, 'Email transport thrown exception');
      await invalidateIfPending();
      return 'rejected' as const;
    })
    .finally(() => {
      // Slot remains held until the actual underlying SMTP operation settles (never released early on timeout)
      smtpSlot.release();
    });

  let timer: NodeJS.Timeout | null = null;
  const timeoutPromise = new Promise<'ambiguous_timeout'>((resolve) => {
    timer = setTimeout(() => {
      resolve('ambiguous_timeout');
    }, SMTP_DISPATCH_TIMEOUT_MS);
  });

  return Promise.race([sendPromise, timeoutPromise]).then((result) => {
    if (timer) clearTimeout(timer);
    if (result === 'ambiguous_timeout') {
      // Ambiguous timeout: do NOT invalidate tokenId (preserve normal 10m expiry in case delivery succeeded)
      logger.error({ err: 'SMTP_AMBIGUOUS_TIMEOUT', purpose }, 'Email dispatch exceeded deadline; preserving token expiry');
    }
    return result;
  });
}

/**
 * Enterprise Password Policy for Parent Accounts:
 * - Minimum 10 characters
 * - At least one uppercase letter (A-Z)
 * - At least one lowercase letter (a-z)
 * - At least one numeric digit (0-9)
 * - At least one special symbol
 * - Block list of trivial / common passwords
 */
export function validateParentPassword(password: string): { valid: boolean; message?: string } {
  const commonWeak = [
    'password123!',
    'password123#',
    'admin12345!',
    'qwerty1234!',
    '1234567890!',
    'welcome123!',
    'parental123!',
  ];
  if (commonWeak.includes(password.toLowerCase()) || commonWeak.some((w) => password.toLowerCase().includes(w))) {
    return { valid: false, message: 'Password is too common or easily guessable' };
  }
  if (password.length < 10) {
    return { valid: false, message: 'Password must be at least 10 characters long' };
  }
  if (!/[A-Z]/.test(password)) {
    return { valid: false, message: 'Password must contain at least one uppercase letter' };
  }
  if (!/[a-z]/.test(password)) {
    return { valid: false, message: 'Password must contain at least one lowercase letter' };
  }
  if (!/[0-9]/.test(password)) {
    return { valid: false, message: 'Password must contain at least one digit' };
  }
  if (!/[!@#$%^&*()_+\-=\[\]{};':"\\|,.<>\/?]/.test(password)) {
    return { valid: false, message: 'Password must contain at least one special character' };
  }
  return { valid: true };
}

const registerSchema = z.object({
  email: z.string().email().max(254),
  password: z.string().min(1).max(256),
  fullName: z.string().min(1).max(100).optional(),
  installationId: z.string().min(8).max(128).optional(),
  installationPublicKeyPem: z.string().min(32).max(4096).optional(),
  challenge: z.string().min(1).max(1024).optional(),
  challengeSignature: z.string().min(1).max(1024).optional(),
});

const loginSchema = z.object({
  email: z.string().email().max(254),
  password: z.string().min(1).max(256),
  installationId: z.string().min(8).max(128).optional(),
  installationPublicKeyPem: z.string().min(32).max(2048).optional(),
  challenge: z.string().min(16).max(1024).optional(),
  challengeSignature: z.string().min(16).max(1024).optional(),
});

const challengeSchema = z.object({
  installationId: z.string().min(8).max(128),
  publicKeyPem: z.string().min(32).max(2048),
  operation: z.enum(['login', 'recovery', 'registration', 'email_verification']).default('login'),
});

import {
  verifyGoogleIdToken,
  GoogleAuthVerificationError,
  type GoogleTokenClaims,
} from '../../services/google-auth.service';

const googleAuthSchema = z.object({
  idToken: z.string().min(1, 'Google idToken is required'),
  password: z.string().optional(),
  fullName: z.string().optional(),
  installationId: z.string().min(8).max(128).optional(),
  installationPublicKeyPem: z.string().min(32).max(4096).optional(),
  challenge: z.string().min(1).max(1024).optional(),
  challengeSignature: z.string().min(1).max(1024).optional(),
});

const googleCompleteProfileSchema = z.object({
  completionToken: z.string().min(10, 'completionToken is required'),
  fullName: z.string().min(1, 'Full name is required').max(100),
  password: z.string().min(8, 'Password is required'),
  installationId: z.string().min(8).max(128).optional(),
  installationPublicKeyPem: z.string().min(32).max(4096).optional(),
  challenge: z.string().min(1).max(1024).optional(),
  challengeSignature: z.string().min(1).max(1024).optional(),
});

export { GoogleTokenClaims };

export function parseGoogleIdToken(token: string): GoogleTokenClaims | null {
  try {
    const decoded = jwt.decode(token);
    if (decoded && typeof decoded === 'object') {
      const claims = decoded as any;
      if (claims.email || claims.sub) {
        return {
          sub: claims.sub || '',
          email: claims.email || '',
          email_verified: claims.email_verified === true || claims.email_verified === 'true',
          name: claims.name,
          picture: claims.picture,
          aud: claims.aud || '',
          iss: claims.iss || '',
          exp: claims.exp || 0,
        };
      }
    }
  } catch {}
  return null;
}

const refreshSchema = z.object({
  refreshToken: z.string().min(1, 'Refresh token is required'),
});

const logoutSchema = z.object({
  refreshToken: z.string().optional(),
});

const forgotPasswordSchema = z.object({
  email: z.string().email(),
  installationId: z.string().min(8).max(128).optional(),
  installationPublicKeyPem: z.string().min(32).max(4096).optional(),
  challenge: z.string().min(1).optional(),
  challengeSignature: z.string().min(1).optional(),
});

const resetPasswordSchema = z.object({
  email: z.string().email(),
  resetToken: z.string().regex(/^[0-9a-f]{64}$/i, 'Invalid reset authorization token'),
  newPassword: z.string().min(1),
});

const resendVerificationSchema = z.object({
  email: z.string().email().max(254),
  installationId: z.string().min(8).max(128).optional(),
  installationPublicKeyPem: z.string().min(32).max(4096).optional(),
  challenge: z.string().min(1).max(1024).optional(),
  challengeSignature: z.string().min(1).max(1024).optional(),
});

const verifyEmailSchema = z.object({
  email: z.string().email('Valid email address is required').max(254),
  token: z.string().regex(/^[0-9]{6}$/, 'Please enter a valid 6-digit verification code').optional(),
  otpCode: z.string().regex(/^[0-9]{6}$/, 'Please enter a valid 6-digit verification code').optional(),
});

async function requireVerifiedInstallationProof(params: {
  reply: any;
  body: {
    installationId?: string;
    installationPublicKeyPem?: string;
    challenge?: string;
    challengeSignature?: string;
  };
  operation: 'registration' | 'email_verification';
  rawIp: string;
  serverTime: string;
  challengeMessage: string;
  invalidProofMessage: string;
}): Promise<string | null> {
  const { reply, body, operation, rawIp, serverTime, challengeMessage, invalidProofMessage } = params;
  if (!body.installationId || !body.installationPublicKeyPem || !body.challenge || !body.challengeSignature) {
    const challenge =
      body.installationId && body.installationPublicKeyPem
        ? await issueInstallationChallenge({
            installationId: body.installationId,
            publicKeyPem: body.installationPublicKeyPem,
            operation,
          })
        : null;
    reply.status(403).send({
      statusCode: 403,
      error: 'Forbidden',
      code: 'CHALLENGE_REQUIRED',
      ...(challenge ? { challenge: challenge.challenge, expiresAt: challenge.expiresAt } : {}),
      serverTime,
      message: challengeMessage,
    });
    return null;
  }

  let proofOk = false;
  try {
    proofOk = await verifyInstallationEcdsaProof({
      challenge: body.challenge,
      signatureBase64: body.challengeSignature,
      publicKeyPem: body.installationPublicKeyPem,
      installationId: body.installationId,
      operation,
      rawIp,
    });
  } catch (err) {
    if (err instanceof InstallationCapacityExceededError) {
      reply.header('Retry-After', String(err.retryAfterSeconds));
      reply.status(503).send({
        statusCode: 503,
        error: 'Service Unavailable',
        code: 'INSTALLATION_BINDING_CAPACITY_EXCEEDED',
        cooldownCategory: 'capacity',
        retryAfterSeconds: err.retryAfterSeconds,
        serverTime,
        message: 'Authentication service is temporarily busy. Please try again shortly.',
      });
      return null;
    }
    throw err;
  }

  if (!proofOk) {
    reply.status(403).send({
      statusCode: 403,
      error: 'Forbidden',
      code: 'INVALID_INSTALLATION_PROOF',
      serverTime,
      message: invalidProofMessage,
    });
    return null;
  }

  return body.installationId;
}

async function createGoogleParentAccountWithQuota(params: {
  reply: any;
  request: any;
  normalizedEmail: string;
  googleId: string;
  derivedFullName: string;
  password: string;
  proofBody: {
    installationId?: string;
    installationPublicKeyPem?: string;
    challenge?: string;
    challengeSignature?: string;
  };
  deviceInfoLabel: string;
  completionReplay?: { tokenKey: string; expiresAtMs: number };
}) {
  const {
    reply,
    request,
    normalizedEmail,
    googleId,
    derivedFullName,
    password,
    proofBody,
    deviceInfoLabel,
    completionReplay,
  } = params;

  const regSlot = acquireRegistrationProcessingSlot();
  if (!regSlot) {
    reply.header('Retry-After', '5');
    return reply.status(503).send({
      statusCode: 503,
      error: 'Service Unavailable',
      code: 'REGISTRATION_CAPACITY_EXCEEDED',
      cooldownCategory: 'capacity',
      retryAfterSeconds: 5,
      message: 'Registration service is temporarily busy. Please try again shortly.',
    });
  }

  const rawIp = request.ip || '127.0.0.1';
  const reservationToken = crypto.randomBytes(16).toString('hex');
  let hasReservation = false;

  try {
    const netRisk = await evaluateRegistrationNetworkRisk({ rawIp, recordTraffic: true });
    if (!netRisk.allowed) {
      const retryAfter = netRisk.retryAfterSeconds ?? 60;
      reply.header('Retry-After', String(retryAfter));
      return reply.status(429).send({
        statusCode: 429,
        error: 'Too Many Requests',
        code: 'NETWORK_EMERGENCY_RATE_LIMITED',
        cooldownCategory: 'network',
        retryAfterSeconds: retryAfter,
        retryAt: netRisk.retryAt,
        serverTime: netRisk.serverTime,
        message: `Too many registration requests from your network. Please try again in ${retryAfter}s.`,
      });
    }

    const verifiedInstallationId = await requireVerifiedInstallationProof({
      reply,
      body: proofBody,
      operation: 'registration',
      rawIp,
      serverTime: netRisk.serverTime,
      challengeMessage: 'Device verification is required for registration.',
      invalidProofMessage: 'Device installation verification failed. Please retry registration.',
    });
    if (!verifiedInstallationId) {
      return;
    }

    const stage1 = await db.transaction(async (tx) => {
      await acquireRecoveryAdmissionLocksInTx(tx, {
        normalizedEmail,
        installationId: verifiedInstallationId,
      });

      const [existing] = await tx
        .select({ id: parentUsers.id })
        .from(parentUsers)
        .where(sql`LOWER(${parentUsers.email}) = ${normalizedEmail}`)
        .limit(1);

      if (existing) {
        return { kind: 'conflict' as const };
      }

      const admission = await admitRegistrationRequest({
        normalizedEmail,
        rawIp,
        installationId: verifiedInstallationId,
        proofVerified: true,
        txExecutor: tx,
      });
      if (!admission.allowed) {
        if (admission.code === 'CHALLENGE_REQUIRED') {
          return { kind: 'challenge_required' as const, serverTime: admission.serverTime };
        }
        return { kind: 'rate_limited' as const, admission };
      }

      const reserved = await reserveRegistrationInFlight(normalizedEmail, reservationToken, 30_000, tx);
      if (!reserved) {
        return { kind: 'in_flight' as const };
      }

      return { kind: 'reserved' as const };
    });

    if (stage1.kind === 'conflict') {
      return reply.status(409).send({
        statusCode: 409,
        error: 'Conflict',
        code: 'REGISTRATION_UNAVAILABLE',
        message: 'Unable to create an account with this email. Please sign in again.',
      });
    }
    if (stage1.kind === 'challenge_required') {
      return reply.status(403).send({
        statusCode: 403,
        error: 'Forbidden',
        code: 'CHALLENGE_REQUIRED',
        serverTime: stage1.serverTime,
        message: 'Device verification is required for registration.',
      });
    }
    if (stage1.kind === 'rate_limited') {
      const { admission } = stage1;
      const retryAfter = admission.retryAfterSeconds ?? 60;
      reply.header('Retry-After', String(retryAfter));
      return reply.status(429).send({
        statusCode: 429,
        error: 'Too Many Requests',
        code: admission.code,
        cooldownCategory: admission.cooldownCategory,
        retryAfterSeconds: retryAfter,
        retryAt: admission.retryAt,
        serverTime: admission.serverTime,
        message: admission.message,
      });
    }
    if (stage1.kind === 'in_flight') {
      return reply.status(409).send({
        statusCode: 409,
        error: 'Conflict',
        code: 'REGISTRATION_IN_PROGRESS',
        message: 'A registration request for this email is already in progress. Please wait a moment.',
      });
    }

    hasReservation = true;

    let passwordHash: string;
    try {
      passwordHash = await hashPasswordBounded(password);
    } catch (err) {
      if (err instanceof PasswordVerificationOverloadError) {
        reply.header('Retry-After', '5');
        return reply.status(503).send({
          statusCode: 503,
          error: 'Service Unavailable',
          code: 'PASSWORD_HASH_OVERLOAD',
          cooldownCategory: 'capacity',
          retryAfterSeconds: 5,
          message: 'Authentication service is temporarily busy. Please try again shortly.',
        });
      }
      throw err;
    }

    const stage3 = await db.transaction(async (tx) => {
      await acquireRecoveryAdmissionLocksInTx(tx, {
        normalizedEmail,
        installationId: verifiedInstallationId,
      });

      if (completionReplay) {
        const [consumed] = await tx
          .insert(parentRateLimits)
          .values({
            key: completionReplay.tokenKey,
            count: 1,
            windowStartedAt: Date.now(),
            expiresAt: completionReplay.expiresAtMs,
          })
          .onConflictDoNothing()
          .returning();

        if (!consumed) {
          return { kind: 'completion_replayed' as const };
        }
      }

      const stillReserved = await validateRegistrationInFlight(normalizedEmail, reservationToken, tx);
      if (!stillReserved) {
        return { kind: 'in_flight_expired' as const };
      }

      const currentSettings = await getAppSettingsStrict();
      if (!currentSettings.registrationEnabled) {
        return { kind: 'disabled' as const };
      }
      if (!currentSettings.googleAuthEnabled || !validGoogleClientId(currentSettings.googleClientId)) {
        return { kind: 'google_disabled' as const };
      }

      const [existing] = await tx
        .select({ id: parentUsers.id })
        .from(parentUsers)
        .where(sql`LOWER(${parentUsers.email}) = ${normalizedEmail}`)
        .for('update')
        .limit(1);

      if (existing) {
        return { kind: 'conflict' as const };
      }

      const createdQuota = await checkRegistrationCreatedQuota(verifiedInstallationId, tx);
      if (!createdQuota.allowed) {
        return { kind: 'created_quota' as const, createdQuota };
      }

      const [newUser] = await tx
        .insert(parentUsers)
        .values({
          email: normalizedEmail,
          fullName: derivedFullName,
          googleId: googleId || undefined,
          authProvider: 'google',
          emailVerified: true,
          status: 'active',
          passwordHash,
        })
        .returning();

      if (!newUser) {
        throw new Error('Failed to create Google parent account');
      }

      await recordSuccessfulRegistrationAccount(verifiedInstallationId, tx);

      const sessionFamilyId = crypto.randomUUID();
      const token = signParentAccessToken(newUser, true, sessionFamilyId);
      const rawRefreshToken = crypto.randomBytes(32).toString('hex');
      const tokenHash = hashRefreshToken(rawRefreshToken);
      const resolvedFullName = newUser.fullName || newUser.email.split('@')[0] || 'Parent';

      await tx.insert(parentRefreshTokens).values({
        parentId: newUser.id,
        tokenHash,
        sessionFamilyId,
        deviceInfo: deviceInfoLabel,
        ipAddress: request.ip,
        expiresAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
      });

      return {
        kind: 'ok' as const,
        payload: {
          user: {
            id: newUser.id,
            email: newUser.email,
            fullName: resolvedFullName,
            familyCardNo: newUser.bindingCode || 'FAM-DEFAULT',
            isGuest: false,
            status: newUser.status,
          },
          accessToken: token,
          refreshToken: rawRefreshToken,
          expiresIn: 900,
        },
      };
    });

    if (stage3.kind === 'completion_replayed') {
      return reply.status(409).send({
        statusCode: 409,
        code: 'COMPLETION_TOKEN_REPLAYED',
        error: 'Conflict',
        message: 'Completion token has already been consumed. Please sign in with Google again.',
      });
    }
    if (stage3.kind === 'in_flight_expired') {
      return reply.status(409).send({
        statusCode: 409,
        error: 'Conflict',
        code: 'REGISTRATION_IN_PROGRESS',
        message: 'Registration authorization expired. Please try again.',
      });
    }
    if (stage3.kind === 'disabled') {
      return reply.status(403).send({ code: 'REGISTRATION_DISABLED', message: 'Registration is currently closed' });
    }
    if (stage3.kind === 'google_disabled') {
      return reply.status(403).send({ message: 'Google Sign-In is disabled' });
    }
    if (stage3.kind === 'conflict') {
      return reply.status(409).send({
        statusCode: 409,
        error: 'Conflict',
        code: 'REGISTRATION_UNAVAILABLE',
        message: 'Unable to create an account with this email. Please sign in again.',
      });
    }
    if (stage3.kind === 'created_quota') {
      const retryAfter = stage3.createdQuota.retryAfterSeconds ?? 3600;
      reply.header('Retry-After', String(retryAfter));
      return reply.status(429).send({
        statusCode: 429,
        error: 'Too Many Requests',
        code: stage3.createdQuota.code || 'INSTALLATION_ACCOUNT_CREATION_DAILY_LIMITED',
        cooldownCategory: 'installation',
        retryAfterSeconds: retryAfter,
        retryAt: stage3.createdQuota.retryAt,
        message: `Too many new accounts created from this device. Please try again in ${retryAfter}s.`,
      });
    }

    return reply.status(200).send(stage3.payload);
  } catch (err: any) {
    const pgCode = err?.code || err?.cause?.code;
    const pgConstraint = String(err?.constraint || err?.cause?.constraint || '').toLowerCase();
    if (pgCode === '23505' && (pgConstraint.includes('email') || !pgConstraint.includes('binding'))) {
      return reply.status(409).send({
        statusCode: 409,
        error: 'Conflict',
        code: 'REGISTRATION_UNAVAILABLE',
        message: 'Unable to create an account with this email. Please sign in again.',
      });
    }
    throw err;
  } finally {
    if (hasReservation) {
      await releaseRegistrationInFlight(normalizedEmail, reservationToken);
    }
    regSlot.release();
  }
}

export const parentAuthRoutes: FastifyPluginAsync = async (app: FastifyInstance) => {
  /**
   * POST /register
   * Registers a new canonical parent account matching Parent_app (FastifyRestClient).
   * Enforces 15-minute sliding-window rate limit and strong password policy.
   */
  app.post('/register', { preHandler: [parentRegisterRateLimiter] }, async (request, reply) => {
    const parsed = registerSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        statusCode: 400,
        error: 'Bad Request',
        message: 'Invalid registration parameters',
      });
    }

    const passwordValidation = validateParentPassword(parsed.data.password);
    if (!passwordValidation.valid) {
      return reply.status(400).send({
        statusCode: 400,
        error: 'Bad Request',
        message: passwordValidation.message,
      });
    }

    if (!(await getAppSettingsStrict()).registrationEnabled) {
      return reply.status(403).send({ code: 'REGISTRATION_DISABLED', message: 'Registration is currently closed' });
    }

    const regSlot = acquireRegistrationProcessingSlot();
    if (!regSlot) {
      reply.header('Retry-After', '5');
      return reply.status(503).send({
        statusCode: 503,
        error: 'Service Unavailable',
        code: 'REGISTRATION_CAPACITY_EXCEEDED',
        cooldownCategory: 'capacity',
        retryAfterSeconds: 5,
        message: 'Registration service is temporarily busy. Please try again shortly.',
      });
    }

    const normalizedEmail = parsed.data.email.toLowerCase().trim();
    const rawIp = request.ip || '127.0.0.1';
    const reservationToken = crypto.randomBytes(16).toString('hex');
    let hasReservation = false;
    let smtpSlot: ReturnType<typeof acquireSmtpDispatchSlot> = null;
    let smtpOwnershipTransferred = false;

    try {
      // Stage 0a: Network risk evaluation (never consumes account/creation quota)
      const netRisk = await evaluateRegistrationNetworkRisk({ rawIp, recordTraffic: true });
      if (!netRisk.allowed) {
        const retryAfter = netRisk.retryAfterSeconds ?? 60;
        reply.header('Retry-After', String(retryAfter));
        return reply.status(429).send({
          statusCode: 429,
          error: 'Too Many Requests',
          code: 'NETWORK_EMERGENCY_RATE_LIMITED',
          cooldownCategory: 'network',
          retryAfterSeconds: retryAfter,
          retryAt: netRisk.retryAt,
          serverTime: netRisk.serverTime,
          message: `Too many registration requests from your network. Please try again in ${retryAfter}s.`,
        });
      }

      // Stage 0b: Mandatory verified installation identity via ECDSA registration proof
      const verifiedInstallationId = await requireVerifiedInstallationProof({
        reply,
        body: parsed.data,
        operation: 'registration',
        rawIp,
        serverTime: netRisk.serverTime,
        challengeMessage: 'Device verification is required for registration.',
        invalidProofMessage: 'Device installation verification failed. Please retry registration.',
      });
      if (!verifiedInstallationId) {
        return;
      }

      // Stage 1: Preliminary atomic admission & in-flight reservation (no Argon2 inside DB locks)
      const stage1 = await db.transaction(async (tx) => {
        await acquireRecoveryAdmissionLocksInTx(tx, {
          normalizedEmail,
          installationId: verifiedInstallationId,
        });

        const [existing] = await tx
          .select({ id: parentUsers.id })
          .from(parentUsers)
          .where(sql`LOWER(${parentUsers.email}) = ${normalizedEmail}`)
          .limit(1);

        if (existing) {
          return { kind: 'conflict' as const };
        }

        const admission = await admitRegistrationRequest({
          normalizedEmail,
          rawIp,
          installationId: verifiedInstallationId,
          proofVerified: true,
          txExecutor: tx,
        });
        if (!admission.allowed) {
          if (admission.code === 'CHALLENGE_REQUIRED') {
            return { kind: 'challenge_required' as const, serverTime: admission.serverTime };
          }
          return { kind: 'rate_limited' as const, admission };
        }

        const reserved = await reserveRegistrationInFlight(normalizedEmail, reservationToken, 30_000, tx);
        if (!reserved) {
          return { kind: 'in_flight' as const };
        }

        return { kind: 'reserved' as const };
      });

      if (stage1.kind === 'conflict') {
        return reply.status(409).send({
          statusCode: 409,
          error: 'Conflict',
          code: 'REGISTRATION_UNAVAILABLE',
          message:
            'Unable to create an account with this email. Please sign in or use Forgot Password if you already have an account.',
        });
      }
      if (stage1.kind === 'challenge_required') {
        return reply.status(403).send({
          statusCode: 403,
          error: 'Forbidden',
          code: 'CHALLENGE_REQUIRED',
          serverTime: stage1.serverTime,
          message: 'Device verification is required for registration.',
        });
      }
      if (stage1.kind === 'rate_limited') {
        const { admission } = stage1;
        const retryAfter = admission.retryAfterSeconds ?? 60;
        reply.header('Retry-After', String(retryAfter));
        return reply.status(429).send({
          statusCode: 429,
          error: 'Too Many Requests',
          code: admission.code,
          cooldownCategory: admission.cooldownCategory,
          retryAfterSeconds: retryAfter,
          retryAt: admission.retryAt,
          serverTime: admission.serverTime,
          message: admission.message,
        });
      }
      if (stage1.kind === 'in_flight') {
        return reply.status(409).send({
          statusCode: 409,
          error: 'Conflict',
          code: 'REGISTRATION_IN_PROGRESS',
          message: 'A registration request for this email is already in progress. Please wait a moment.',
        });
      }

      hasReservation = true;

      // Stage 2: Bounded Argon2id hashing outside DB transaction
      let passwordHash: string;
      try {
        passwordHash = await hashPasswordBounded(parsed.data.password);
      } catch (err) {
        if (err instanceof PasswordVerificationOverloadError) {
          reply.header('Retry-After', '5');
          return reply.status(503).send({
            statusCode: 503,
            error: 'Service Unavailable',
            code: 'PASSWORD_HASH_OVERLOAD',
            cooldownCategory: 'capacity',
            retryAfterSeconds: 5,
            message: 'Authentication service is temporarily busy. Please try again shortly.',
          });
        }
        throw err;
      }

      const derivedFullName = parsed.data.fullName?.trim() || normalizedEmail.split('@')[0] || 'Parent';
      const emailAvailable = isEmailConfigured();
      if (emailAvailable) {
        smtpSlot = acquireSmtpDispatchSlot('verification');
      }

      // Stage 3: Final atomic account creation transaction (always emailVerified: false)
      const stage3 = await db.transaction(async (tx) => {
        await acquireRecoveryAdmissionLocksInTx(tx, {
          normalizedEmail,
          installationId: verifiedInstallationId,
        });

        const stillReserved = await validateRegistrationInFlight(normalizedEmail, reservationToken, tx);
        if (!stillReserved) {
          return { kind: 'in_flight_expired' as const };
        }

        if (!(await getAppSettingsStrict()).registrationEnabled) {
          return { kind: 'disabled' as const };
        }

        const [existing] = await tx
          .select({ id: parentUsers.id })
          .from(parentUsers)
          .where(sql`LOWER(${parentUsers.email}) = ${normalizedEmail}`)
          .limit(1);

        if (existing) {
          return { kind: 'conflict' as const };
        }

        const createdQuota = await checkRegistrationCreatedQuota(verifiedInstallationId, tx);
        if (!createdQuota.allowed) {
          return { kind: 'created_quota' as const, createdQuota };
        }

        const [newUser] = await tx
          .insert(parentUsers)
          .values({
            email: normalizedEmail,
            fullName: derivedFullName,
            passwordHash,
            status: 'active',
            emailVerified: false,
          })
          .returning();

        if (!newUser) {
          throw new Error('Failed to create user account');
        }

        await recordSuccessfulRegistrationAccount(verifiedInstallationId, tx);

        let otpId: string | null = null;
        let verificationOtp: string | null = null;
        if (emailAvailable && smtpSlot) {
          const sendAdmission = await admitEmailVerificationSend({
            normalizedEmail,
            rawIp,
            installationId: verifiedInstallationId,
            txExecutor: tx,
          });
          if (sendAdmission.allowed) {
            const rawVerificationOtp = crypto.randomInt(100000, 1000000).toString();
            const verificationHash = hashVerificationOtp(rawVerificationOtp, 'email_verification', normalizedEmail);
            const [insertedOtp] = await tx
              .insert(parentVerificationTokens)
              .values({
                parentId: newUser.id,
                email: normalizedEmail,
                tokenHash: verificationHash,
                type: 'email_verification',
                status: 'pending',
                attempts: 0,
                maxAttempts: 3,
                isUsed: false,
                expiresAt: new Date(Date.now() + 10 * 60 * 1000),
              })
              .returning({ id: parentVerificationTokens.id });
            otpId = insertedOtp?.id ?? null;
            verificationOtp = rawVerificationOtp;
          }
        }

        await releaseRegistrationInFlight(normalizedEmail, reservationToken, tx);

        return {
          kind: 'created' as const,
          user: {
            id: newUser.id,
            email: newUser.email,
            fullName: newUser.fullName || derivedFullName,
            isGuest: false,
            status: newUser.status,
            emailVerified: false,
          },
          otpId,
          verificationOtp,
        };
      });

      if (stage3.kind === 'disabled') {
        return reply.status(403).send({ code: 'REGISTRATION_DISABLED', message: 'Registration is currently closed' });
      }
      if (stage3.kind === 'in_flight_expired') {
        return reply.status(409).send({
          statusCode: 409,
          error: 'Conflict',
          code: 'REGISTRATION_IN_PROGRESS',
          message: 'Registration authorization expired. Please try again.',
        });
      }
      if (stage3.kind === 'conflict') {
        return reply.status(409).send({
          statusCode: 409,
          error: 'Conflict',
          code: 'REGISTRATION_UNAVAILABLE',
          message:
            'Unable to create an account with this email. Please sign in or use Forgot Password if you already have an account.',
        });
      }
      if (stage3.kind === 'created_quota') {
        const retryAfter = stage3.createdQuota.retryAfterSeconds ?? 3600;
        reply.header('Retry-After', String(retryAfter));
        return reply.status(429).send({
          statusCode: 429,
          error: 'Too Many Requests',
          code: stage3.createdQuota.code || 'INSTALLATION_ACCOUNT_CREATION_DAILY_LIMITED',
          cooldownCategory: 'installation',
          retryAfterSeconds: retryAfter,
          retryAt: stage3.createdQuota.retryAt,
          message: `Too many new accounts created from this device. Please try again in ${retryAfter}s.`,
        });
      }

      let verificationEmailSent = false;
      if (stage3.verificationOtp && stage3.otpId && smtpSlot) {
        const ownedSmtpSlot = smtpSlot;
        smtpOwnershipTransferred = true;
        const dispatchOutcome = await dispatchEmailBounded(
          'email_verification',
          normalizedEmail,
          stage3.verificationOtp,
          stage3.otpId,
          request.log,
          ownedSmtpSlot,
        );
        verificationEmailSent = dispatchOutcome === 'accepted';
      }

      return reply.status(201).send({
        user: stage3.user,
        requiresEmailVerification: true,
        verificationEmailSent,
        emailServiceAvailable: emailAvailable,
        message: !emailAvailable
          ? 'Registration successful. Email delivery is currently unavailable; you can skip for now and verify your email later.'
          : verificationEmailSent
            ? 'Registration successful. Please verify your email address with the verification code sent to your inbox.'
            : 'Registration successful, but failed to deliver verification email. Please use the resend verification option to receive your code.',
      });
    } catch (err: any) {
      const pgCode = err?.code || err?.cause?.code;
      const pgConstraint = String(err?.constraint || err?.cause?.constraint || '').toLowerCase();
      if (pgCode === '23505' && (pgConstraint.includes('email') || !pgConstraint.includes('binding'))) {
        return reply.status(409).send({
          statusCode: 409,
          error: 'Conflict',
          code: 'REGISTRATION_UNAVAILABLE',
          message:
            'Unable to create an account with this email. Please sign in or use Forgot Password if you already have an account.',
        });
      }
      request.log.error({ err }, 'Atomic parent registration failed');
      return reply.status(500).send({
        statusCode: 500,
        error: 'Internal Server Error',
        message: 'Failed to complete parent registration',
      });
    } finally {
      if (smtpSlot && !smtpOwnershipTransferred) {
        smtpSlot.release();
      }
      if (hasReservation) {
        await releaseRegistrationInFlight(normalizedEmail, reservationToken);
      }
      regSlot.release();
    }
  });

  /**
   * POST /login
   * Authenticates a parent account matching Parent_app (FastifyRestClient).
   * Strictly enforces account suspension: returns HTTP 403 if status is 'suspended'.
   */
  app.post('/challenge', { preHandler: [parentChallengeRateLimiter] }, async (request, reply) => {
    const parsed = challengeSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        statusCode: 400,
        error: 'Bad Request',
        message: 'Invalid challenge request',
      });
    }
    const challengeSlot = acquireChallengeProcessingSlot();
    if (!challengeSlot) {
      reply.header('Retry-After', '5');
      return reply.status(503).send({
        statusCode: 503,
        code: 'AUTH_SERVICE_BUSY',
        error: 'Service Unavailable',
        message: 'Security challenge service is temporarily busy. Please try again shortly.',
        retryAfterSeconds: 5,
      });
    }
    try {
      const challengeAdmission = await checkChallengeIssuanceAdmission({
        installationId: parsed.data.installationId,
        rawIp: request.ip,
      });
      if (!challengeAdmission.allowed) {
        if (challengeAdmission.retryAfterSeconds) {
          reply.header('Retry-After', String(challengeAdmission.retryAfterSeconds));
        }
        return reply.status(challengeAdmission.statusCode ?? 429).send({
          statusCode: challengeAdmission.statusCode ?? 429,
          code: challengeAdmission.code,
          error: challengeAdmission.statusCode === 503 ? 'Service Unavailable' : 'Too Many Requests',
          message: challengeAdmission.message,
          retryAfterSeconds: challengeAdmission.retryAfterSeconds,
        });
      }
      const issued = await issueInstallationChallenge(parsed.data);
      if (!issued) {
        return reply.status(400).send({
          statusCode: 400,
          error: 'Bad Request',
          code: 'INVALID_INSTALLATION_KEY',
          message: 'Invalid or mismatched installation attestation key.',
        });
      }
      return reply.send(issued);
    } finally {
      challengeSlot.release();
    }
  });

  app.post('/login', async (request, reply) => {
    const parsed = loginSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        statusCode: 400,
        error: 'Bad Request',
        message: 'Invalid email or password format',
      });
    }

    const loginSlot = acquireLoginProcessingSlot();
    if (!loginSlot) {
      reply.header('Retry-After', '5');
      return reply.status(503).send({
        statusCode: 503,
        code: 'AUTH_SERVICE_BUSY',
        error: 'Service Unavailable',
        message: 'Authentication service is temporarily busy. Please try again shortly.',
      });
    }

    const normalizedEmail = parsed.data.email.toLowerCase().trim();
    const {
      password,
      installationId,
      installationPublicKeyPem,
      challenge,
      challengeSignature,
    } = parsed.data;

    let reservationFinalized = true;
    let clientAborted = false;
    let finalizeReservation: (
      outcome: Parameters<typeof completeLoginReservation>[0]['outcome'],
      parentId?: string,
      extra?: {
        verifiedPasswordHash?: string;
        sessionInsert?: {
          sessionFamilyId: string;
          tokenHash: string;
          deviceInfo: string;
          ipAddress: string;
          expiresAt: Date;
        };
      },
    ) => Promise<Awaited<ReturnType<typeof completeLoginReservation>> | null> = async () => null;

    const onClose = () => {
      clientAborted = true;
    };
    request.raw.on('close', onClose);

    try {
      const admission = await admitLoginAttempt({
        normalizedEmail,
        rawIp: request.ip,
        installationId,
      });

      if (!admission.allowed) {
        if (admission.retryAfterSeconds && admission.retryAfterSeconds > 0) {
          reply.header('Retry-After', String(admission.retryAfterSeconds));
        }
        return reply.status(admission.statusCode ?? 429).send({
          statusCode: admission.statusCode ?? 429,
          code: admission.code,
          error: admission.statusCode === 503 ? 'Service Unavailable' : 'Too Many Requests',
          message: admission.message,
          retryAfterSeconds: admission.retryAfterSeconds,
          retryAt: admission.retryAt,
          serverTime: admission.serverTime,
          cooldownCategory: admission.cooldownCategory,
          terminalLock: Boolean(admission.terminalLock),
          remainingAttempts: admission.remainingBeforeNextCooldown ?? 0,
        });
      }

      reservationFinalized = false;
      finalizeReservation = async (outcome, parentId, extra) => {
        if (reservationFinalized) return null;
        reservationFinalized = true;
        return completeLoginReservation({
          reservationId: admission.reservationId,
          normalizedEmail,
          outcome,
          rawIp: request.ip,
          installationId,
          parentId,
          ...extra,
        });
      };

      // Risk-based authentication & Keystore ECDSA proof verification
      const hasAnyProofField = Boolean(challenge || challengeSignature);
      if (hasAnyProofField || admission.requiresChallenge || admission.riskLevel === 'high') {
        let proofValid = false;
        try {
          proofValid =
            Boolean(installationId && installationPublicKeyPem && challenge && challengeSignature) &&
            (await verifyInstallationEcdsaProof({
              challenge: challenge!,
              signatureBase64: challengeSignature!,
              publicKeyPem: installationPublicKeyPem!,
              installationId: installationId!,
              operation: 'login',
              rawIp: request.ip,
            }));
        } catch (err) {
          if (err instanceof InstallationCapacityExceededError) {
            await finalizeReservation('overload');
            reply.header('Retry-After', String(err.retryAfterSeconds));
            return reply.status(503).send({
              statusCode: 503,
              code: 'INSTALLATION_BINDING_CAPACITY_EXCEEDED',
              error: 'Service Unavailable',
              message: 'Too many new device registrations from your network. Please try again shortly.',
              retryAfterSeconds: err.retryAfterSeconds,
            });
          }
          throw err;
        }

        if (!proofValid) {
          await finalizeReservation(hasAnyProofField ? 'invalid_proof' : 'challenge_required');
          return reply.status(429).send({
            statusCode: 429,
            code: 'CHALLENGE_REQUIRED',
            error: 'Too Many Requests',
            message: 'Additional security verification is required before signing in.',
            requiresChallenge: true,
            serverTime: new Date().toISOString(),
            cooldownCategory: 'installation',
            terminalLock: false,
            remainingAttempts: admission.remainingBeforeNextCooldown ?? 0,
          });
        }
      }

      const [user] = await db
        .select()
        .from(parentUsers)
        .where(sql`LOWER(${parentUsers.email}) = ${normalizedEmail}`)
        .limit(1);

      const handleFailedPassword = async () => {
        const outcome = await finalizeReservation('failed_password', user?.id);
        if (outcome?.terminalLock) {
          return reply.status(429).send({
            statusCode: 429,
            code: 'PASSWORD_LOGIN_LOCKED',
            error: 'Too Many Requests',
            message:
              'Password sign-in is locked after too many incorrect attempts. Reset your password or contact support to unlock.',
            serverTime: new Date().toISOString(),
            cooldownCategory: 'account',
            terminalLock: true,
            remainingAttempts: 0,
          });
        }
        if (outcome && outcome.cooldownSeconds > 0) {
          reply.header('Retry-After', String(outcome.cooldownSeconds));
          return reply.status(429).send({
            statusCode: 429,
            code: 'LOGIN_COOLDOWN_ACTIVE',
            error: 'Too Many Requests',
            message: `Too many incorrect attempts. Please try again in ${outcome.cooldownSeconds} seconds.`,
            retryAfterSeconds: outcome.cooldownSeconds,
            retryAt: outcome.retryAt,
            serverTime: new Date().toISOString(),
            cooldownCategory: 'account',
            terminalLock: false,
            remainingAttempts: 0,
          });
        }
        return reply.status(401).send({
          statusCode: 401,
          error: 'Unauthorized',
          message: 'Incorrect email or password.',
          remainingAttempts: outcome?.remainingBeforeNextCooldown ?? 0,
        });
      };

      if (!user || !user.passwordHash) {
        try {
          await verifyDummyPasswordBounded(password);
        } catch (err) {
          if (err instanceof PasswordVerificationOverloadError) {
            await finalizeReservation('overload');
            reply.header('Retry-After', '5');
            return reply.status(503).send({
              statusCode: 503,
              code: 'AUTH_SERVICE_BUSY',
              error: 'Service Unavailable',
              message: 'Authentication service is temporarily busy. Please try again shortly.',
            });
          }
          await finalizeReservation('internal_error');
          throw err;
        }
        return handleFailedPassword();
      }

      let valid = false;
      try {
        valid = await verifyPasswordBounded(user.passwordHash, password);
      } catch (err) {
        if (err instanceof PasswordVerificationOverloadError) {
          await finalizeReservation('overload', user.id);
          reply.header('Retry-After', '5');
          return reply.status(503).send({
            statusCode: 503,
            code: 'AUTH_SERVICE_BUSY',
            error: 'Service Unavailable',
            message: 'Authentication service is temporarily busy. Please try again shortly.',
          });
        }
        await finalizeReservation('internal_error', user.id);
        throw err;
      }

      if (!valid) {
        return handleFailedPassword();
      }

      // Zero-trust account suspension enforcement (checked after password verification to avoid enumeration)
      if (user.status === 'suspended') {
        await finalizeReservation('aborted', user.id);
        return reply.status(403).send({
          statusCode: 403,
          code: 'ACCOUNT_SUSPENDED',
          error: 'Forbidden',
          message: 'Account suspended. Please contact support.',
        });
      }

      const sessionFamilyId = crypto.randomUUID();
      const rawRefreshToken = crypto.randomBytes(32).toString('hex');
      const tokenHash = hashRefreshToken(rawRefreshToken);

      const finalization = await finalizeReservation('succeeded', user.id, {
        verifiedPasswordHash: user.passwordHash,
        sessionInsert: {
          sessionFamilyId,
          tokenHash,
          deviceInfo: (request.headers['user-agent'] as string) || 'Mobile App',
          ipAddress: request.ip,
          expiresAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000), // 365 days
        },
      });

      if (!finalization?.authorized) {
        const status = finalization?.statusCode ?? 401;
        if (finalization?.cooldownSeconds && finalization.cooldownSeconds > 0) {
          reply.header('Retry-After', String(finalization.cooldownSeconds));
        }
        return reply.status(status).send({
          statusCode: status,
          code: finalization?.code ?? 'LOGIN_SESSION_EXPIRED',
          error: status === 429 ? 'Too Many Requests' : status === 403 ? 'Forbidden' : 'Unauthorized',
          message: finalization?.message ?? 'Sign-in attempt expired or could not be completed. Please try again.',
          ...(finalization?.cooldownSeconds ? { retryAfterSeconds: finalization.cooldownSeconds } : {}),
          ...(finalization?.retryAt ? { retryAt: finalization.retryAt } : {}),
          terminalLock: Boolean(finalization?.terminalLock),
          remainingAttempts: finalization?.remainingBeforeNextCooldown ?? 0,
        });
      }

      logAuthSecurityEvent({
        event: 'login_success',
        emailHash: hashRateLimitIdentifier('acct', normalizedEmail).slice(0, 12),
        ipHash: hashRateLimitIdentifier('ip', normalizeIpForRateLimit(request.ip)).slice(0, 12),
        installationHash: installationId ? hashRateLimitIdentifier('inst', installationId).slice(0, 12) : undefined,
      });

      const isVerified = await isParentEmailVerified(user.id);
      const token = signParentAccessToken(user, isVerified, sessionFamilyId);
      const resolvedFullName = user.fullName || user.email.split('@')[0] || 'Parent';

      return reply.send({
        user: {
          id: user.id,
          email: user.email,
          fullName: resolvedFullName,
          familyCardNo: user.bindingCode || 'FAM-DEFAULT',
          isGuest: false,
          status: user.status,
        },
        accessToken: token,
        refreshToken: rawRefreshToken,
        expiresIn: 900,
        requiresEmailVerification: !isVerified,
      });
    } catch (err) {
      if (!reservationFinalized) {
        const isDb = Boolean((err as any)?.code && String((err as any).code).startsWith('08')) ||
          Boolean((err as any)?.code === 'ECONNREFUSED');
        await finalizeReservation(clientAborted ? 'cancelled' : isDb ? 'db_error' : 'internal_error').catch(() => {});
      }
      throw err;
    } finally {
      request.raw.off('close', onClose);
      if (!reservationFinalized) {
        await finalizeReservation(clientAborted ? 'cancelled' : 'aborted').catch(() => {});
      }
      loginSlot.release();
    }
  });

  /**
   * POST /google
   * Authenticates or provisions a parent account using verified Google OAuth ID Token.
   * Strictly enforces administrative feature flag: rejected with HTTP 403 if googleAuthEnabled is false.
   * Automatically sets emailVerified: true and links googleId.
   */
  app.post('/google', { preHandler: [parentGoogleAuthRateLimiter] }, async (request, reply) => {
    const appSettings = await getAppSettingsStrict();
    if (!appSettings.googleAuthEnabled || !validGoogleClientId(appSettings.googleClientId)) {
      return reply.status(403).send({
        statusCode: 403,
        error: 'Forbidden',
        message: 'Google Sign-In is currently disabled or not properly configured (missing Client ID)',
      });
    }

    const parsed = googleAuthSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        statusCode: 400,
        error: 'Bad Request',
        message: 'Google ID token is required',
      });
    }

    let claims: GoogleTokenClaims;
    try {
      claims = await verifyGoogleIdToken(parsed.data.idToken, appSettings.googleClientId);
    } catch (err: any) {
      if (err instanceof GoogleAuthVerificationError) {
        return reply.status(err.statusCode).send({
          statusCode: err.statusCode,
          code: err.code || 'INVALID_GOOGLE_TOKEN',
          error: 'Unauthorized',
          message: err.message,
        });
      }
      return reply.status(401).send({
        statusCode: 401,
        code: 'INVALID_GOOGLE_TOKEN',
        error: 'Unauthorized',
        message: err.message || 'Failed to cryptographically verify Google ID token',
      });
    }

    const normalizedEmail = claims.email.toLowerCase().trim();
    const googleId = claims.sub;

    // Check if account is suspended or already exists
    const [existingUser] = await db
      .select()
      .from(parentUsers)
      .where(sql`LOWER(${parentUsers.email}) = ${normalizedEmail}`)
      .limit(1);

    let user = existingUser;

    if (user) {
      if (user.status === 'suspended') {
        return reply.status(403).send({
          statusCode: 403,
          code: 'ACCOUNT_SUSPENDED',
          error: 'Forbidden',
          message: 'Account suspended. Please contact support.',
        });
      }

      // Prevent account takeover: verify Google account ID matches if user already linked Google
      if (user.googleId && user.googleId !== googleId) {
        return reply.status(403).send({
          statusCode: 403,
          code: 'GOOGLE_ACCOUNT_MISMATCH',
          error: 'Forbidden',
          message: 'Account is already associated with a different Google account. Linking rejected.',
        });
      }

      // Check if existing user has incomplete profile or missing password
      const needsProfileCompletion = !user.passwordHash || !user.fullName || user.fullName.trim().length === 0;
      if (needsProfileCompletion) {
        if (!parsed.data.password || !parsed.data.fullName || parsed.data.fullName.trim().length === 0) {
          const completionJti = crypto.randomUUID();
          const completionToken = jwt.sign(
            {
              jti: completionJti,
              googleId,
              email: normalizedEmail,
              purpose: 'google_profile_completion',
            },
            env.JWT_ACCESS_SECRET,
            { expiresIn: '15m' }
          );
          return reply.status(200).send({
            statusCode: 200,
            requiresProfileCompletion: true,
            email: normalizedEmail,
            fullName: user.fullName || claims.name || '',
            googleId,
            completionToken,
            message: 'Please complete your full name and password to complete registration.',
          });
        }

        const pwCheck = validateParentPassword(parsed.data.password);
        if (!pwCheck.valid) {
          return reply.status(400).send({
            statusCode: 400,
            error: 'Bad Request',
            message: pwCheck.message || 'Password does not meet complexity requirements',
          });
        }
        let passwordHash: string;
      try {
        passwordHash = await hashPasswordBounded(parsed.data.password);
      } catch (err) {
        if (err instanceof PasswordVerificationOverloadError) {
          reply.header('Retry-After', '5');
          return reply.status(503).send({
            statusCode: 503,
            error: 'Service Unavailable',
            code: 'PASSWORD_HASH_OVERLOAD',
            retryAfterSeconds: 5,
            message: 'Authentication service is temporarily busy. Please try again shortly.',
          });
        }
        throw err;
      }
        const derivedFullName = parsed.data.fullName.trim();

        const [updatedUser] = await db
          .update(parentUsers)
          .set({
            fullName: derivedFullName,
            passwordHash,
            googleId: googleId || user.googleId,
            emailVerified: true,
            updatedAt: sql`NOW()`,
          })
          .where(eq(parentUsers.id, user.id))
          .returning();
        user = updatedUser;
      } else {
        // Link googleId and verify email if not already verified
        if (!user.googleId && googleId) {
          await db
            .update(parentUsers)
            .set({
              googleId,
              emailVerified: true,
              updatedAt: sql`NOW()`,
            })
            .where(eq(parentUsers.id, user.id));
        } else if (!user.emailVerified) {
          await db
            .update(parentUsers)
            .set({
              emailVerified: true,
              updatedAt: sql`NOW()`,
            })
            .where(eq(parentUsers.id, user.id));
        }
      }
    } else {
      if (!appSettings.registrationEnabled) {
        return reply.status(403).send({ code: 'REGISTRATION_DISABLED', message: 'Registration is currently closed' });
      }
      // Provision new parent account via Google OAuth
      // Requires profile setup (full name and compliant password) for new user accounts
      if (!parsed.data.password || !parsed.data.fullName || parsed.data.fullName.trim().length === 0) {
        const completionJti = crypto.randomUUID();
        const completionToken = jwt.sign(
          {
            jti: completionJti,
            googleId,
            email: normalizedEmail,
            purpose: 'google_profile_completion',
          },
          env.JWT_ACCESS_SECRET,
          { expiresIn: '15m' }
        );
        return reply.status(200).send({
          statusCode: 200,
          requiresProfileCompletion: true,
          email: normalizedEmail,
          fullName: claims.name || '',
          googleId,
          completionToken,
          message: 'Google identity verified. Please provide full name and password to complete registration.',
        });
      }

      const pwCheck = validateParentPassword(parsed.data.password);
      if (!pwCheck.valid) {
        return reply.status(400).send({
          statusCode: 400,
          error: 'Bad Request',
          message: pwCheck.message || 'Password does not meet complexity requirements',
        });
      }
      return createGoogleParentAccountWithQuota({
        reply,
        request,
        normalizedEmail,
        googleId,
        derivedFullName: parsed.data.fullName.trim(),
        password: parsed.data.password,
        proofBody: parsed.data,
        deviceInfoLabel: (request.headers['user-agent'] as string) || 'Mobile App (Google OAuth)',
      });
    }

    if (!user) {
      return reply.status(500).send({
        statusCode: 500,
        error: 'Internal Server Error',
        message: 'Failed to process Google authentication',
      });
    }

    const sessionFamilyId = crypto.randomUUID();
    const token = signParentAccessToken(user, true, sessionFamilyId);
    const rawRefreshToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = hashRefreshToken(rawRefreshToken);

    const resolvedFullName = user.fullName || user.email.split('@')[0] || 'Parent';

    await db.insert(parentRefreshTokens).values({
      parentId: user.id,
      tokenHash,
      sessionFamilyId,
      deviceInfo: (request.headers['user-agent'] as string) || 'Mobile App (Google Auth)',
      ipAddress: request.ip,
      expiresAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000), // 365 days
    });

    return reply.send({
      user: {
        id: user.id,
        email: user.email,
        fullName: resolvedFullName,
        familyCardNo: user.bindingCode || 'FAM-DEFAULT',
        isGuest: false,
        status: user.status,
      },
      accessToken: token,
      refreshToken: rawRefreshToken,
      expiresIn: 900,
    });
  });

  /**
   * POST /google/complete-profile
   * Completes registration or profile setup for a Google-authenticated user.
   * Requires a valid completionToken signed by the backend and a compliant password.
   */
  app.post('/google/complete-profile', { preHandler: [parentGoogleCompleteRateLimiter] }, async (request, reply) => {
    const parsed = googleCompleteProfileSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        statusCode: 400,
        error: 'Bad Request',
        message: parsed.error.errors[0]?.message || 'Invalid completion payload',
      });
    }

    let tokenPayload: any;
    try {
      tokenPayload = jwt.verify(parsed.data.completionToken, env.JWT_ACCESS_SECRET);
      if (tokenPayload.purpose !== 'google_profile_completion') {
        throw new Error('Invalid token purpose');
      }
    } catch {
      return reply.status(401).send({
        statusCode: 401,
        code: 'INVALID_COMPLETION_TOKEN',
        error: 'Unauthorized',
        message: 'Completion token is invalid or expired. Please sign in with Google again.',
      });
    }

    const settings = await getAppSettingsStrict();
    if (!settings.googleAuthEnabled || !validGoogleClientId(settings.googleClientId)) {
      return reply.status(403).send({ message: 'Google Sign-In is disabled' });
    }
    const normalizedEmail = (tokenPayload.email as string).toLowerCase().trim();
    const googleId = tokenPayload.googleId as string;

    const pwCheck = validateParentPassword(parsed.data.password);
    if (!pwCheck.valid) {
      return reply.status(400).send({
        statusCode: 400,
        error: 'Bad Request',
        message: pwCheck.message || 'Password does not meet complexity requirements',
      });
    }
    const derivedFullName = parsed.data.fullName.trim();
    const tokenJti = tokenPayload.jti || crypto.createHash('sha256').update(parsed.data.completionToken).digest('hex');
    const tokenKey = `replay:completion_token:${tokenJti}`;
    const completionExpiresAtMs = tokenPayload.exp ? tokenPayload.exp * 1000 : Date.now() + 900000;

    // Distinguish existing-account profile completion from genuinely new account creation
    const [preExisting] = await db
      .select({ id: parentUsers.id })
      .from(parentUsers)
      .where(sql`LOWER(${parentUsers.email}) = ${normalizedEmail}`)
      .limit(1);

    if (!preExisting) {
      if (!settings.registrationEnabled) {
        return reply.status(403).send({ code: 'REGISTRATION_DISABLED', message: 'Registration is currently closed' });
      }
      return createGoogleParentAccountWithQuota({
        reply,
        request,
        normalizedEmail,
        googleId,
        derivedFullName,
        password: parsed.data.password,
        proofBody: parsed.data,
        deviceInfoLabel: (request.headers['user-agent'] as string) || 'Mobile App (Google Complete Profile)',
        completionReplay: { tokenKey, expiresAtMs: completionExpiresAtMs },
      });
    }

    let passwordHash: string;
    try {
      passwordHash = await hashPasswordBounded(parsed.data.password);
    } catch (err) {
      if (err instanceof PasswordVerificationOverloadError) {
        reply.header('Retry-After', '5');
        return reply.status(503).send({
          statusCode: 503,
          error: 'Service Unavailable',
          code: 'PASSWORD_HASH_OVERLOAD',
          retryAfterSeconds: 5,
          message: 'Authentication service is temporarily busy. Please try again shortly.',
        });
      }
      throw err;
    }

    // Atomically consume token, verify account status, and complete profile in a single transaction
    const txResult = await db.transaction(async (tx) => {
      // 1. Replay Protection: Atomic single-use token consumption
      const [consumed] = await tx
        .insert(parentRateLimits)
        .values({
          key: tokenKey,
          count: 1,
          windowStartedAt: Date.now(),
          expiresAt: completionExpiresAtMs,
        })
        .onConflictDoNothing()
        .returning();

      if (!consumed) {
        return {
          status: 409,
          code: 'COMPLETION_TOKEN_REPLAYED',
          message: 'Completion token has already been consumed. Please sign in with Google again.',
        };
      }

      // 2. Account state check with row locking
      const [lockedExisting] = await tx
        .select()
        .from(parentUsers)
        .where(sql`LOWER(${parentUsers.email}) = ${normalizedEmail}`)
        .limit(1)
        .for('update');

      if (!lockedExisting) {
        return {
          status: 409,
          code: 'REGISTRATION_UNAVAILABLE',
          message: 'Unable to complete profile for this account. Please sign in with Google again.',
        };
      }

      if (lockedExisting.status === 'suspended') {
        return {
          status: 403,
          code: 'ACCOUNT_SUSPENDED',
          message: 'Your account has been suspended. Please contact support.',
        };
      }

      if (lockedExisting.googleId && lockedExisting.googleId !== googleId) {
        return { status: 403, code: 'GOOGLE_ACCOUNT_MISMATCH', message: 'Account link has changed' };
      }

      const [updated] = await tx
        .update(parentUsers)
        .set({
          fullName: derivedFullName,
          passwordHash,
          googleId: googleId || lockedExisting.googleId,
          emailVerified: true,
          updatedAt: sql`NOW()`,
        })
        .where(eq(parentUsers.id, lockedExisting.id))
        .returning();
      const user = updated;

      if (!user) {
        throw new Error('Failed to complete user profile in transaction');
      }

      const sessionFamilyId = crypto.randomUUID();
      const token = signParentAccessToken(user, true, sessionFamilyId);
      const rawRefreshToken = crypto.randomBytes(32).toString('hex');
      const tokenHash = hashRefreshToken(rawRefreshToken);
      const resolvedFullName = user.fullName || user.email.split('@')[0] || 'Parent';

      await tx.insert(parentRefreshTokens).values({
        parentId: user.id,
        tokenHash,
        sessionFamilyId,
        deviceInfo: (request.headers['user-agent'] as string) || 'Mobile App (Google Complete Profile)',
        ipAddress: request.ip,
        expiresAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000), // 365 days
      });

      return {
        user: {
          id: user.id,
          email: user.email,
          fullName: resolvedFullName,
          familyCardNo: user.bindingCode || 'FAM-DEFAULT',
          isGuest: false,
          status: user.status,
        },
        accessToken: token,
        refreshToken: rawRefreshToken,
        expiresIn: 900,
      };
    });

    if ('code' in txResult && typeof txResult.code === 'string') {
      const errorStatus = (txResult as { status: number; code: string; message: string }).status;
      return reply.status(errorStatus).send({
        statusCode: errorStatus,
        code: txResult.code,
        error: errorStatus === 403 ? 'Forbidden' : 'Conflict',
        message: txResult.message,
      });
    }

    return reply.status(200).send(txResult);
  });

  /**
   * GET /me
   * Retrieves profile of currently authenticated parent.
   * Real-time zero-trust status check: rejects suspended parent with HTTP 403.
   */
  app.get('/me', { preHandler: [requireParentAuth] }, async (request, reply) => {
    const user = request.parentUser!;
    const resolvedFullName = user.fullName || user.email.split('@')[0] || 'Parent';

    return reply.send({
      user: {
        id: user.id,
        email: user.email,
        fullName: resolvedFullName,
        familyCardNo: user.bindingCode || 'FAM-DEFAULT',
        isGuest: false,
        status: user.status,
        emailVerified: Boolean(user.emailVerified),
        createdAt: user.createdAt,
      },
    });
  });

  /**
   * POST /refresh
   * Rotates and issues a new access token and new refresh token.
   * - Validates token existence, expiry, and revocation status.
   * - Token reuse detection: if a revoked token is presented, revokes ALL sessions for that parent.
   * - Validates parent account status: rejects suspended accounts with HTTP 403.
   * - Rotates token: revokes old token and generates new token pair.
   */
  app.post('/refresh', { preHandler: [parentRefreshRateLimiter] }, async (request, reply) => {
    const parsed = refreshSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        statusCode: 400,
        error: 'Bad Request',
        message: 'Invalid refresh token payload',
      });
    }

    const tokenHash = hashRefreshToken(parsed.data.refreshToken);

    type RefreshResult =
      | { ok: true; accessToken: string; refreshToken: string; expiresIn: number }
      | { ok: false; status: number; code?: string; error: string; message: string };

    const [candidate] = await db
      .select({
        id: parentRefreshTokens.id,
        parentId: parentRefreshTokens.parentId,
        sessionFamilyId: parentRefreshTokens.sessionFamilyId,
      })
      .from(parentRefreshTokens)
      .where(eq(parentRefreshTokens.tokenHash, tokenHash))
      .limit(1);
    if (!candidate) {
      const invalidCheck = await recordInvalidRefreshAttempt(request.ip);
      if (!invalidCheck.allowed) {
        reply.header('Retry-After', String(invalidCheck.retryAfterSeconds ?? 60));
        return reply.status(429).send({
          statusCode: 429,
          code: 'INVALID_REFRESH_RATE_LIMITED',
          error: 'Too Many Requests',
          message: 'Too many invalid refresh attempts. Please try again shortly.',
          retryAfterSeconds: invalidCheck.retryAfterSeconds ?? 60,
        });
      }
      return reply.status(401).send({ statusCode: 401, error: 'Unauthorized', code: 'INVALID_REFRESH_TOKEN', message: 'Invalid refresh token' });
    }
    if (candidate.sessionFamilyId) {
      const sidLimit = await checkRefreshSessionLimit(candidate.sessionFamilyId);
      if (!sidLimit.allowed) {
        reply.header('Retry-After', String(sidLimit.retryAfterSeconds ?? 60));
        return reply.status(429).send({
          statusCode: 429,
          code: 'SESSION_REFRESH_RATE_LIMITED',
          error: 'Too Many Requests',
          message: 'Too many refresh requests for this session. Please try again shortly.',
          retryAfterSeconds: sidLimit.retryAfterSeconds ?? 60,
        });
      }
    }

    // Lock in parent -> token order. Account suspension uses the same order before revoking sessions.
    const result = await db.transaction<RefreshResult>(async (tx) => {
      const [user] = await tx
        .select({ id: parentUsers.id, email: parentUsers.email, status: parentUsers.status })
        .from(parentUsers)
        .where(eq(parentUsers.id, candidate.parentId))
        .for('update')
        .limit(1);
      if (!user || user.status !== 'active') {
        return { ok: false, status: 403, code: 'ACCOUNT_SUSPENDED', error: 'Forbidden', message: 'Account suspended. Please contact support.' };
      }

      const [record] = await tx
        .select()
        .from(parentRefreshTokens)
        .where(and(eq(parentRefreshTokens.id, candidate.id), eq(parentRefreshTokens.tokenHash, tokenHash)))
        .for('update')
        .limit(1);

      if (!record || record.parentId !== user.id) {
        return {
          ok: false,
          status: 401,
          code: 'INVALID_REFRESH_TOKEN',
          error: 'Unauthorized',
          message: 'Invalid refresh token',
        };
      }

      // 3. Token reuse detection: if a revoked token is presented, compromise is suspected
      if (record.isRevoked) {
        await tx
          .update(parentRefreshTokens)
          .set({
            isRevoked: true,
            revokedAt: sql`NOW()`,
            updatedAt: sql`NOW()`,
          })
          .where(
            and(
              eq(parentRefreshTokens.parentId, record.parentId),
              or(
                eq(parentRefreshTokens.isRevoked, false),
                isNull(parentRefreshTokens.revokedAt)
              )
            )
          );

        return {
          ok: false,
          status: 401,
          code: 'TOKEN_REUSE_DETECTED',
          error: 'Unauthorized',
          message: 'Token reuse detected. All sessions have been revoked for security.',
        };
      }

      // 4. Expiry check
      if (new Date(record.expiresAt).getTime() < Date.now()) {
        return {
          ok: false,
          status: 401,
          code: 'REFRESH_TOKEN_EXPIRED',
          error: 'Unauthorized',
          message: 'Refresh token has expired',
        };
      }

      // 5. Atomic conditional update: revoke current token
      const [revokedRecord] = await tx
        .update(parentRefreshTokens)
        .set({
          isRevoked: true,
          revokedAt: sql`NOW()`,
          updatedAt: sql`NOW()`,
        })
        .where(
          and(
            eq(parentRefreshTokens.id, record.id),
            eq(parentRefreshTokens.isRevoked, false)
          )
        )
        .returning();

      if (!revokedRecord) {
        return {
          ok: false,
          status: 401,
          error: 'Unauthorized',
          message: 'Token reuse detected. All sessions have been revoked for security.',
        };
      }

      // 6. Generate new token pair and persist new token within transaction
      const sessionFamilyId = revokedRecord.sessionFamilyId || crypto.randomUUID();
      const newAccessToken = signParentAccessToken(user, true, sessionFamilyId);
      const newRawRefreshToken = crypto.randomBytes(32).toString('hex');
      const newTokenHash = hashRefreshToken(newRawRefreshToken);

      await tx.insert(parentRefreshTokens).values({
        parentId: user.id,
        tokenHash: newTokenHash,
        sessionFamilyId,
        deviceInfo: (request.headers['user-agent'] as string) || record.deviceInfo,
        ipAddress: request.ip,
        expiresAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000), // 365 days
      });

      return {
        ok: true,
        accessToken: newAccessToken,
        refreshToken: newRawRefreshToken,
        expiresIn: 900,
      };
    });

    if (!result.ok) {
      return reply.status(result.status).send({
        statusCode: result.status,
        error: result.error,
        message: result.message,
        code: result.code,
      });
    }

    return reply.send({
      accessToken: result.accessToken,
      refreshToken: result.refreshToken,
      expiresIn: result.expiresIn,
    });
  });

  /**
   * POST /logout
   * Revokes the provided refresh token and its session family (so active access tokens with `sid` are immediately invalidated).
   * Idempotent: If token is already revoked, preserves the original revoked_at timestamp.
   */
  app.post('/logout', async (request, reply) => {
    const parsed = logoutSchema.safeParse(request.body);
    let sessionFamilyIdToRevoke: string | null = null;

    const authHeader = request.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      try {
        const decoded = jwt.verify(authHeader.slice(7), env.JWT_ACCESS_SECRET, {
          algorithms: ['HS256'],
          issuer: 'parental-control-api',
          audience: 'parental-control-parent',
        }) as { sid?: string };
        if (decoded?.sid) {
          sessionFamilyIdToRevoke = decoded.sid;
        }
      } catch {
        // Ignore expired/invalid Bearer token on logout
      }
    }

    if (parsed.success && parsed.data.refreshToken) {
      const tokenHash = hashRefreshToken(parsed.data.refreshToken);
      const [revoked] = await db
        .update(parentRefreshTokens)
        .set({
          isRevoked: true,
          revokedAt: sql`NOW()`,
          updatedAt: sql`NOW()`,
        })
        .where(
          and(
            eq(parentRefreshTokens.tokenHash, tokenHash),
            or(
              eq(parentRefreshTokens.isRevoked, false),
              isNull(parentRefreshTokens.revokedAt)
            )
          )
        )
        .returning({ sessionFamilyId: parentRefreshTokens.sessionFamilyId });

      if (revoked?.sessionFamilyId) {
        sessionFamilyIdToRevoke = revoked.sessionFamilyId;
      } else if (!sessionFamilyIdToRevoke) {
        const [existing] = await db
          .select({ sessionFamilyId: parentRefreshTokens.sessionFamilyId })
          .from(parentRefreshTokens)
          .where(eq(parentRefreshTokens.tokenHash, tokenHash))
          .limit(1);
        if (existing?.sessionFamilyId) {
          sessionFamilyIdToRevoke = existing.sessionFamilyId;
        }
      }
    }

    if (sessionFamilyIdToRevoke) {
      await db
        .update(parentRefreshTokens)
        .set({
          isRevoked: true,
          revokedAt: sql`NOW()`,
          updatedAt: sql`NOW()`,
        })
        .where(
          and(
            eq(parentRefreshTokens.sessionFamilyId, sessionFamilyIdToRevoke),
            or(
              eq(parentRefreshTokens.isRevoked, false),
              isNull(parentRefreshTokens.revokedAt)
            )
          )
        );
    }

    return reply.send({
      statusCode: 200,
      message: 'Logged out successfully',
    });
  });

  /**
   * POST /forgot-password
   * Enumeration-safe, advisory-locked, rolling-window rate-limited 6-digit OTP dispatch.
   * Decouples public HTTP 200 response from recipient-specific SMTP outcomes and latency.
   */
  app.post('/forgot-password', { preHandler: [parentForgotRateLimiter] }, async (request, reply) => {
    const parsed = forgotPasswordSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        statusCode: 400,
        error: 'Bad Request',
        message: 'Valid email address is required',
      });
    }

    if (!isEmailConfigured()) {
      return reply.status(501).send({
        statusCode: 501,
        error: 'Not Implemented',
        message: 'Email delivery service is not configured. Password reset is currently unavailable.',
      });
    }

    const recoverySlot = acquireRecoveryProcessingSlot();
    if (!recoverySlot) {
      reply.header('Retry-After', '5');
      return reply.status(503).send({
        statusCode: 503,
        error: 'Service Unavailable',
        code: 'RECOVERY_CAPACITY_EXCEEDED',
        cooldownCategory: 'capacity',
        retryAfterSeconds: 5,
        message: 'Password recovery service is temporarily busy. Please try again shortly.',
      });
    }

    const normalizedEmail = parsed.data.email.toLowerCase().trim();
    const rawIp = request.ip || '127.0.0.1';
    const acceptedPayload = (serverTime: string) => ({
      statusCode: 200,
      code: 'PASSWORD_RESET_REQUEST_ACCEPTED',
      resendCooldownSeconds: 60,
      serverTime,
      message: 'If an eligible guardian account exists for this email address, a verification code will be sent.',
    });

    const buildChallengeRequiredResponse = async (serverTime: string) => {
      const challenge =
        parsed.data.installationId && parsed.data.installationPublicKeyPem
          ? await issueInstallationChallenge({
              installationId: parsed.data.installationId,
              publicKeyPem: parsed.data.installationPublicKeyPem,
              operation: 'recovery',
            })
          : null;
      return reply.status(403).send({
        statusCode: 403,
        error: 'Forbidden',
        code: 'CHALLENGE_REQUIRED',
        ...(challenge ? { challenge: challenge.challenge, expiresAt: challenge.expiresAt } : {}),
        serverTime,
        message: 'Additional device verification is required due to elevated network activity.',
      });
    };

    let smtpSlot: ReturnType<typeof acquireSmtpDispatchSlot> = null;
    let smtpOwnershipTransferred = false;

    try {
      // Stage 2: Lightweight incoming traffic recording & network risk evaluation (never consumes OTP send quota)
      const netRisk = await evaluateRecoveryNetworkRisk({ rawIp, recordTraffic: true });
      if (!netRisk.allowed) {
        const retryAfter = netRisk.retryAfterSeconds ?? 60;
        reply.header('Retry-After', String(retryAfter));
        return reply.status(429).send({
          statusCode: 429,
          error: 'Too Many Requests',
          code: 'NETWORK_EMERGENCY_RATE_LIMITED',
          cooldownCategory: 'network',
          retryAfterSeconds: retryAfter,
          retryAt: netRisk.retryAt,
          serverTime: netRisk.serverTime,
          message: `Too many password reset requests from your network. Please try again in ${retryAfter}s.`,
        });
      }

      // Stage 3: Verify installation proof BEFORE acquiring the OTP admission transaction (never consumes send quota)
      let proofVerified = false;
      if (netRisk.requiresChallenge) {
        if (
          !parsed.data.installationId ||
          !parsed.data.installationPublicKeyPem ||
          !parsed.data.challenge ||
          !parsed.data.challengeSignature
        ) {
          return buildChallengeRequiredResponse(netRisk.serverTime);
        }
        proofVerified = await verifyInstallationEcdsaProof({
          challenge: parsed.data.challenge,
          signatureBase64: parsed.data.challengeSignature,
          publicKeyPem: parsed.data.installationPublicKeyPem,
          installationId: parsed.data.installationId,
          operation: 'recovery',
          rawIp,
        });
        if (!proofVerified) {
          return reply.status(403).send({
            statusCode: 403,
            error: 'Forbidden',
            code: 'INVALID_INSTALLATION_PROOF',
            serverTime: netRisk.serverTime,
            message: 'Device installation verification failed. Please retry recovery.',
          });
        }
      }

      // Stage 5: Account-independent SMTP capacity acquisition BEFORE user lookup or OTP admission
      smtpSlot = acquireSmtpDispatchSlot();
      if (!smtpSlot) {
        reply.header('Retry-After', '5');
        return reply.status(503).send({
          statusCode: 503,
          error: 'Service Unavailable',
          code: 'SMTP_CAPACITY_EXCEEDED',
          cooldownCategory: 'capacity',
          retryAfterSeconds: 5,
          message: 'Password recovery service is temporarily busy. Please try again shortly.',
        });
      }

      // Stage 6 & 7: Authoritative sorted-lock transaction for rolling-window admission & OTP generation
      type TxOutcome =
        | { kind: 'rate_limited'; admission: Awaited<ReturnType<typeof admitPasswordResetSend>> }
        | { kind: 'challenge_required'; serverTime: string }
        | { kind: 'accepted'; serverTime: string }
        | { kind: 'dispatch'; tokenId: string; rawCode: string; serverTime: string };

      const txOutcome: TxOutcome = await db.transaction(async (tx) => {
        await acquireRecoveryAdmissionLocksInTx(tx, {
          normalizedEmail,
          installationId: parsed.data.installationId,
        });

        const admission = await admitPasswordResetSend({
          normalizedEmail,
          rawIp,
          installationId: parsed.data.installationId,
          proofVerified,
          txExecutor: tx,
        });
        if (!admission.allowed) {
          if (admission.code === 'CHALLENGE_REQUIRED') {
            return { kind: 'challenge_required', serverTime: admission.serverTime };
          }
          return { kind: 'rate_limited', admission };
        }

        const [user] = await tx
          .select({ id: parentUsers.id, status: parentUsers.status })
          .from(parentUsers)
          .where(sql`LOWER(${parentUsers.email}) = ${normalizedEmail}`)
          .limit(1);

        if (!user || user.status !== 'active') {
          return { kind: 'accepted', serverTime: admission.serverTime };
        }

        const now = new Date();
        const [prevActive] = await tx
          .select({ tokenHash: parentVerificationTokens.tokenHash })
          .from(parentVerificationTokens)
          .where(
            and(
              sql`LOWER(${parentVerificationTokens.email}) = ${normalizedEmail}`,
              eq(parentVerificationTokens.type, 'password_reset'),
              eq(parentVerificationTokens.status, 'pending'),
              eq(parentVerificationTokens.isUsed, false),
              gt(parentVerificationTokens.expiresAt, now),
            ),
          )
          .orderBy(desc(parentVerificationTokens.createdAt))
          .limit(1);

        let rawCode = crypto.randomInt(100000, 1000000).toString();
        if (prevActive) {
          for (let attempt = 0; attempt < 5; attempt++) {
            if (!isVerificationOtpMatch(rawCode, 'password_reset', normalizedEmail, prevActive.tokenHash)) {
              break;
            }
            rawCode = crypto.randomInt(100000, 1000000).toString();
          }
        }
        const tokenHash = hashVerificationOtp(rawCode, 'password_reset', normalizedEmail);

        await tx
          .update(parentVerificationTokens)
          .set({ isUsed: true, status: 'invalidated', usedAt: now })
          .where(
            and(
              sql`LOWER(${parentVerificationTokens.email}) = ${normalizedEmail}`,
              or(
                eq(parentVerificationTokens.type, 'password_reset'),
                eq(parentVerificationTokens.type, 'password_reset_grant'),
              ),
              eq(parentVerificationTokens.status, 'pending'),
              eq(parentVerificationTokens.isUsed, false),
            ),
          );

        const [inserted] = await tx
          .insert(parentVerificationTokens)
          .values({
            parentId: user.id,
            email: normalizedEmail,
            tokenHash,
            type: 'password_reset',
            status: 'pending',
            attempts: 0,
            maxAttempts: 3,
            isUsed: false,
            expiresAt: new Date(now.getTime() + 10 * 60 * 1000),
          })
          .returning({ id: parentVerificationTokens.id });

        return {
          kind: 'dispatch',
          tokenId: inserted!.id,
          rawCode,
          serverTime: admission.serverTime,
        };
      });

      if (txOutcome.kind === 'rate_limited') {
        const { admission } = txOutcome;
        const retryAfter = admission.retryAfterSeconds ?? 60;
        reply.header('Retry-After', String(retryAfter));
        return reply.status(429).send({
          statusCode: 429,
          error: 'Too Many Requests',
          code: admission.code,
          cooldownCategory: admission.cooldownCategory,
          cooldownType: admission.cooldownCategory === 'account' ? 'resend' : admission.cooldownCategory,
          retryAfterSeconds: retryAfter,
          retryAt: admission.retryAt,
          serverTime: admission.serverTime,
          message: admission.message,
        });
      }

      if (txOutcome.kind === 'challenge_required') {
        return buildChallengeRequiredResponse(txOutcome.serverTime);
      }

      if (txOutcome.kind === 'dispatch') {
        // Stage 8: Hand off already-acquired SMTP lease without blocking or leaking recipient-specific SMTP outcomes
        const ownedSmtpSlot = smtpSlot;
        smtpOwnershipTransferred = true;
        void dispatchEmailBounded('password_reset', normalizedEmail, txOutcome.rawCode, txOutcome.tokenId, request.log, ownedSmtpSlot);
      }

      return reply.send(acceptedPayload(txOutcome.serverTime));
    } finally {
      if (smtpSlot && !smtpOwnershipTransferred) {
        smtpSlot.release();
      }
      recoverySlot.release();
    }
  });

  /**
   * POST /verify-reset-otp
   * Atomically verifies and consumes the 6-digit OTP and issues a single-use 256-bit password_reset_grant.
   * Holds recovery capacity slot and rechecks cumulative OTP failure restrictions inside the transaction.
   */
  app.post('/verify-reset-otp', { preHandler: [parentVerifyResetOtpRateLimiter] }, async (request, reply) => {
    const schema = z.object({
      email: z.string().email(),
      otpCode: z.string().regex(/^[0-9]{6}$/, 'Please enter a valid 6-digit verification code'),
    });
    const parsed = schema.safeParse(request.body || {});
    if (!parsed.success) {
      return reply.status(400).send({
        statusCode: 400,
        error: 'Bad Request',
        message: parsed.error.errors[0]?.message || 'Valid email and 6-digit code are required',
      });
    }

    const recoverySlot = acquireRecoveryProcessingSlot();
    if (!recoverySlot) {
      reply.header('Retry-After', '5');
      return reply.status(503).send({
        statusCode: 503,
        error: 'Service Unavailable',
        code: 'RECOVERY_CAPACITY_EXCEEDED',
        cooldownCategory: 'capacity',
        retryAfterSeconds: 5,
        message: 'Password recovery service is temporarily busy. Please try again shortly.',
      });
    }

    const normalizedEmail = parsed.data.email.toLowerCase().trim();
    try {
      const outcome = await db.transaction(async (tx) => {
        await acquireRecoveryAdmissionLocksInTx(tx, { normalizedEmail });

        const admission = await checkResetOtpVerifyAdmission(normalizedEmail, tx);
        if (!admission.allowed) {
          return {
            status: 'cumulative_cooldown' as const,
            retryAfterSeconds: admission.retryAfterSeconds ?? 60,
            retryAt: admission.retryAt,
            code: admission.code,
            serverTime: admission.serverTime,
            message: admission.message,
          };
        }

        const [token] = await tx
          .select()
          .from(parentVerificationTokens)
          .where(
            and(
              sql`LOWER(${parentVerificationTokens.email}) = ${normalizedEmail}`,
              eq(parentVerificationTokens.type, 'password_reset'),
            ),
          )
          .orderBy(desc(parentVerificationTokens.createdAt))
          .for('update')
          .limit(1);

        if (!token) return { status: 'invalid' as const };
        if (token.attempts >= token.maxAttempts) return { status: 'exhausted' as const };
        if (token.status !== 'pending' || token.isUsed) return { status: 'invalid' as const };

        const now = new Date();
        if (token.expiresAt.getTime() <= now.getTime()) return { status: 'expired' as const };

        if (!isVerificationOtpMatch(parsed.data.otpCode.trim(), 'password_reset', normalizedEmail, token.tokenHash, token.createdAt)) {
          const nextAttempts = token.attempts + 1;
          const [updated] = await tx
            .update(parentVerificationTokens)
            .set({
              attempts: nextAttempts,
              ...(nextAttempts >= token.maxAttempts ? { isUsed: true, status: 'invalidated', usedAt: now } : {}),
            })
            .where(
              and(
                eq(parentVerificationTokens.id, token.id),
                eq(parentVerificationTokens.status, 'pending'),
                eq(parentVerificationTokens.isUsed, false),
                gt(parentVerificationTokens.expiresAt, now),
                sql`${parentVerificationTokens.attempts} < ${parentVerificationTokens.maxAttempts}`,
              ),
            )
            .returning({ id: parentVerificationTokens.id });

          if (!updated) {
            return { status: 'invalid' as const };
          }

          const failureBlock = await recordResetOtpFailure(normalizedEmail, tx);
          if (failureBlock.blockedUntil > now.getTime()) {
            return {
              status: 'cumulative_cooldown' as const,
              retryAfterSeconds: failureBlock.retryAfterSeconds,
              retryAt: new Date(failureBlock.blockedUntil).toISOString(),
              code: failureBlock.code,
              serverTime: now.toISOString(),
            };
          }
          return { status: nextAttempts >= token.maxAttempts ? ('exhausted' as const) : ('invalid' as const) };
        }

        const [consumed] = await tx
          .update(parentVerificationTokens)
          .set({ isUsed: true, status: 'consumed', usedAt: now })
          .where(
            and(
              eq(parentVerificationTokens.id, token.id),
              eq(parentVerificationTokens.status, 'pending'),
              eq(parentVerificationTokens.isUsed, false),
              gt(parentVerificationTokens.expiresAt, now),
              sql`${parentVerificationTokens.attempts} < ${parentVerificationTokens.maxAttempts}`,
            ),
          )
          .returning({ id: parentVerificationTokens.id, parentId: parentVerificationTokens.parentId });

        if (!consumed) return { status: 'invalid' as const };

        await tx
          .update(parentVerificationTokens)
          .set({ isUsed: true, status: 'invalidated', usedAt: now })
          .where(
            and(
              sql`LOWER(${parentVerificationTokens.email}) = ${normalizedEmail}`,
              eq(parentVerificationTokens.type, 'password_reset_grant'),
              eq(parentVerificationTokens.status, 'pending'),
              eq(parentVerificationTokens.isUsed, false),
            ),
          );

        const rawResetToken = crypto.randomBytes(32).toString('hex');
        const grantExpiresAt = new Date(now.getTime() + 10 * 60 * 1000);
        await tx.insert(parentVerificationTokens).values({
          parentId: consumed.parentId,
          email: normalizedEmail,
          tokenHash: hashResetGrantToken(rawResetToken),
          type: 'password_reset_grant',
          status: 'pending',
          attempts: 0,
          maxAttempts: 1,
          isUsed: false,
          expiresAt: grantExpiresAt,
        });

        return {
          status: 'verified' as const,
          resetToken: rawResetToken,
          resetTokenExpiresAt: grantExpiresAt.toISOString(),
          serverTime: now.toISOString(),
        };
      });

      if (outcome.status === 'verified') {
        return reply.send({
          statusCode: 200,
          verified: true,
          resetToken: outcome.resetToken,
          resetTokenExpiresAt: outcome.resetTokenExpiresAt,
          serverTime: outcome.serverTime,
          message: 'Verification code confirmed.',
        });
      }
      if (outcome.status === 'cumulative_cooldown') {
        reply.header('Retry-After', String(outcome.retryAfterSeconds));
        return reply.status(429).send({
          statusCode: 429,
          error: 'Too Many Requests',
          code: outcome.code,
          cooldownCategory: 'account',
          retryAfterSeconds: outcome.retryAfterSeconds,
          retryAt: outcome.retryAt,
          serverTime: outcome.serverTime,
          message: outcome.message || 'Too many incorrect code attempts. Please try again later.',
        });
      }
      if (outcome.status === 'expired') {
        return reply.status(400).send({
          statusCode: 400,
          error: 'Bad Request',
          code: 'OTP_EXPIRED',
          message: 'Verification code has expired (10-minute limit). Please request a new code.',
        });
      }
      if (outcome.status === 'exhausted') {
        return reply.status(429).send({
          statusCode: 429,
          error: 'Too Many Requests',
          code: 'OTP_ATTEMPTS_EXHAUSTED',
          cooldownCategory: 'account',
          retryAfterSeconds: 600,
          message: 'Too many incorrect code attempts. Please request a new verification code.',
        });
      }
      return reply.status(400).send({
        statusCode: 400,
        error: 'Bad Request',
        code: 'INVALID_OTP',
        message: 'Invalid verification code. Please check your email and try again.',
      });
    } finally {
      recoverySlot.release();
    }
  });

  /**
   * POST /reset-password
   * Grant-only final password reset with two-stage authorization:
   *   Stage 1: Validate grant, lock user-first, enforce 5/5m per-grant quota, reserve in-flight slot.
   *   Stage 2: Bounded Argon2id hashing outside DB transaction (zero hashing for invalid/concurrent grants).
   *   Stage 3: User-first atomic transaction revalidating grant & reservation, updating password,
   *            clearing terminal password lock, revoking sessions, and invalidating pending recovery tokens.
   */
  app.post('/reset-password', { preHandler: [parentResetPasswordRateLimiter] }, async (request, reply) => {
    const parsed = resetPasswordSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        statusCode: 400,
        error: 'Bad Request',
        code: 'INVALID_RESET_GRANT',
        message: 'Valid email, 64-character resetToken, and newPassword are required',
      });
    }

    const passwordValidation = validateParentPassword(parsed.data.newPassword);
    if (!passwordValidation.valid) {
      return reply.status(400).send({
        statusCode: 400,
        error: 'Bad Request',
        message: passwordValidation.message,
      });
    }

    const recoverySlot = acquireRecoveryProcessingSlot();
    if (!recoverySlot) {
      reply.header('Retry-After', '5');
      return reply.status(503).send({
        statusCode: 503,
        error: 'Service Unavailable',
        code: 'RECOVERY_CAPACITY_EXCEEDED',
        cooldownCategory: 'capacity',
        retryAfterSeconds: 5,
        message: 'Password recovery service is temporarily busy. Please try again shortly.',
      });
    }

    const normalizedEmail = parsed.data.email.toLowerCase().trim();
    const rawGrant = parsed.data.resetToken.trim();
    const reservationToken = crypto.randomBytes(16).toString('hex');
    let reservedGrantId: string | null = null;

    try {
      // Stage 1: Preliminary authorization, user-first lock ordering, grant quota & in-flight reservation
      const stage1 = await db.transaction(async (tx) => {
        await acquireRecoveryAdmissionLocksInTx(tx, { normalizedEmail });

        const [currentUser] = await tx
          .select({ id: parentUsers.id, status: parentUsers.status })
          .from(parentUsers)
          .where(sql`LOWER(${parentUsers.email}) = ${normalizedEmail}`)
          .for('update')
          .limit(1);

        if (!currentUser) {
          return { kind: 'invalid_grant' as const };
        }

        const now = new Date();
        const activeGrants = await tx
          .select({
            id: parentVerificationTokens.id,
            tokenHash: parentVerificationTokens.tokenHash,
          })
          .from(parentVerificationTokens)
          .where(
            and(
              eq(parentVerificationTokens.parentId, currentUser.id),
              sql`LOWER(${parentVerificationTokens.email}) = ${normalizedEmail}`,
              eq(parentVerificationTokens.type, 'password_reset_grant'),
              eq(parentVerificationTokens.status, 'pending'),
              eq(parentVerificationTokens.isUsed, false),
              gt(parentVerificationTokens.expiresAt, now),
            ),
          )
          .orderBy(desc(parentVerificationTokens.createdAt))
          .for('update')
          .limit(5);

        const matched = activeGrants.find((g) => isResetGrantMatch(rawGrant, g.tokenHash));
        if (!matched) {
          return { kind: 'invalid_grant' as const };
        }

        // Evaluate account eligibility only after valid grant matching
        if (currentUser.status !== 'active') {
          return { kind: 'invalid_grant' as const };
        }

        const quota = await checkAndConsumeResetGrantQuota(matched.id, tx);
        if (!quota.allowed) {
          return {
            kind: 'grant_quota' as const,
            retryAfterSeconds: quota.retryAfterSeconds ?? 300,
            retryAt: quota.retryAt,
            serverTime: quota.serverTime,
          };
        }

        const reserved = await reserveResetGrantInFlight(matched.id, reservationToken, 30_000, tx);
        if (!reserved) {
          return { kind: 'in_flight' as const };
        }

        return { kind: 'reserved' as const, grantId: matched.id };
      });

      if (stage1.kind === 'invalid_grant') {
        return reply.status(401).send({
          statusCode: 401,
          error: 'Unauthorized',
          code: 'INVALID_RESET_GRANT',
          message: 'Invalid or expired reset authorization',
        });
      }
      if (stage1.kind === 'grant_quota') {
        reply.header('Retry-After', String(stage1.retryAfterSeconds));
        return reply.status(429).send({
          statusCode: 429,
          error: 'Too Many Requests',
          code: 'RESET_GRANT_RATE_LIMITED',
          cooldownCategory: 'reset_grant',
          retryAfterSeconds: stage1.retryAfterSeconds,
          retryAt: stage1.retryAt,
          serverTime: stage1.serverTime,
          message: `Too many password reset attempts for this authorization. Please try again in ${stage1.retryAfterSeconds}s.`,
        });
      }
      if (stage1.kind === 'in_flight') {
        return reply.status(409).send({
          statusCode: 409,
          error: 'Conflict',
          code: 'RESET_IN_PROGRESS',
          cooldownCategory: 'reset_grant',
          message: 'A password reset is already in progress for this authorization.',
        });
      }

      reservedGrantId = stage1.grantId;

      // Stage 2: Bounded Argon2id hashing outside DB transaction
      let newPasswordHash: string;
      try {
        newPasswordHash = await hashPasswordBounded(parsed.data.newPassword);
      } catch (err) {
        if (err instanceof PasswordVerificationOverloadError) {
          reply.header('Retry-After', '5');
          return reply.status(503).send({
            statusCode: 503,
            error: 'Service Unavailable',
            code: 'PASSWORD_HASH_OVERLOAD',
            cooldownCategory: 'capacity',
            retryAfterSeconds: 5,
            message: 'Authentication service is temporarily busy. Please try again shortly.',
          });
        }
        throw err;
      }

      // Stage 3: Final atomic authorization (user-first lock ordering)
      const stage3 = await db.transaction(async (tx) => {
        await acquireRecoveryAdmissionLocksInTx(tx, { normalizedEmail });

        const now = new Date();
        const [currentUser] = await tx
          .select({ id: parentUsers.id, status: parentUsers.status })
          .from(parentUsers)
          .where(sql`LOWER(${parentUsers.email}) = ${normalizedEmail}`)
          .for('update')
          .limit(1);

        if (!currentUser) return { kind: 'invalid_grant' as const };

        const [grantRow] = await tx
          .select()
          .from(parentVerificationTokens)
          .where(
            and(
              eq(parentVerificationTokens.id, reservedGrantId!),
              eq(parentVerificationTokens.parentId, currentUser.id),
              eq(parentVerificationTokens.type, 'password_reset_grant'),
            ),
          )
          .for('update')
          .limit(1);

        if (
          !grantRow ||
          grantRow.status !== 'pending' ||
          grantRow.isUsed ||
          grantRow.expiresAt.getTime() <= now.getTime() ||
          !isResetGrantMatch(rawGrant, grantRow.tokenHash)
        ) {
          return { kind: 'invalid_grant' as const };
        }

        const stillReserved = await validateResetGrantInFlight(grantRow.id, reservationToken, tx);
        if (!stillReserved) {
          return { kind: 'invalid_grant' as const };
        }

        if (currentUser.status !== 'active') {
          return { kind: 'invalid_grant' as const };
        }

        const [consumed] = await tx
          .update(parentVerificationTokens)
          .set({ isUsed: true, status: 'consumed', usedAt: now })
          .where(
            and(
              eq(parentVerificationTokens.id, grantRow.id),
              eq(parentVerificationTokens.status, 'pending'),
              eq(parentVerificationTokens.isUsed, false),
              gt(parentVerificationTokens.expiresAt, now),
            ),
          )
          .returning({ id: parentVerificationTokens.id });

        if (!consumed) {
          return { kind: 'invalid_grant' as const };
        }

        await tx
          .update(parentUsers)
          .set({ passwordHash: newPasswordHash, updatedAt: now })
          .where(eq(parentUsers.id, currentUser.id));

        await clearTerminalPasswordLockInTx(tx, {
          normalizedEmail,
          actor: 'verified_recovery',
          reason: 'Verified password reset',
        });

        await tx
          .update(parentRefreshTokens)
          .set({ isRevoked: true, revokedAt: now, updatedAt: now })
          .where(
            and(
              eq(parentRefreshTokens.parentId, currentUser.id),
              or(eq(parentRefreshTokens.isRevoked, false), isNull(parentRefreshTokens.revokedAt)),
            ),
          );

        await tx
          .update(parentVerificationTokens)
          .set({ isUsed: true, status: 'invalidated', usedAt: now })
          .where(
            and(
              eq(parentVerificationTokens.parentId, currentUser.id),
              or(
                eq(parentVerificationTokens.type, 'password_reset'),
                eq(parentVerificationTokens.type, 'password_reset_grant'),
              ),
              eq(parentVerificationTokens.status, 'pending'),
              eq(parentVerificationTokens.isUsed, false),
            ),
          );

        await releaseResetGrantInFlight(grantRow.id, reservationToken, tx);
        return { kind: 'success' as const };
      });

      if (stage3.kind !== 'success') {
        return reply.status(401).send({
          statusCode: 401,
          error: 'Unauthorized',
          code: 'INVALID_RESET_GRANT',
          message: 'Invalid or expired reset authorization',
        });
      }

      return reply.send({ statusCode: 200, message: 'Your guardian account password has been reset successfully.' });
    } finally {
      if (reservedGrantId) {
        await releaseResetGrantInFlight(reservedGrantId, reservationToken);
      }
      recoverySlot.release();
    }
  });

  /**
   * POST /resend-verification
   * Dispatches a fresh 6-digit email verification code.
   * - Requires active email provider (returns 501 if unavailable).
   * - Invalidates any previous active email_verification OTP tokens for the account.
   * - Generates and persists a fresh expiring, hashed OTP token.
   * - Rate-limited per IP and per account.
   * - Properly handles SMTP delivery failures (502).
   */
  app.post('/resend-verification', { preHandler: [parentResendVerificationRateLimiter] }, async (request, reply) => {
    if (!isEmailConfigured()) {
      return reply.status(501).send({
        statusCode: 501,
        error: 'Not Implemented',
        message: 'Email delivery service is not configured. Email verification is currently unavailable.',
      });
    }

    const parsed = resendVerificationSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        statusCode: 400,
        error: 'Bad Request',
        message: 'Valid email address is required',
      });
    }

    const recoverySlot = acquireRecoveryProcessingSlot();
    if (!recoverySlot) {
      reply.header('Retry-After', '5');
      return reply.status(503).send({
        statusCode: 503,
        error: 'Service Unavailable',
        code: 'RECOVERY_CAPACITY_EXCEEDED',
        cooldownCategory: 'capacity',
        retryAfterSeconds: 5,
        message: 'Email verification service is temporarily busy. Please try again shortly.',
      });
    }

    const normalizedEmail = parsed.data.email.toLowerCase().trim();
    const rawIp = request.ip || '127.0.0.1';
    let smtpSlot: ReturnType<typeof acquireSmtpDispatchSlot> = null;
    let smtpOwnershipTransferred = false;

    try {
      const netRisk = await evaluateRecoveryNetworkRisk({ rawIp, recordTraffic: true });
      if (!netRisk.allowed) {
        const retryAfter = netRisk.retryAfterSeconds ?? 60;
        reply.header('Retry-After', String(retryAfter));
        return reply.status(429).send({
          statusCode: 429,
          error: 'Too Many Requests',
          code: 'NETWORK_EMERGENCY_RATE_LIMITED',
          cooldownCategory: 'network',
          retryAfterSeconds: retryAfter,
          retryAt: netRisk.retryAt,
          serverTime: netRisk.serverTime,
          message: `Too many email verification requests from your network. Please try again in ${retryAfter}s.`,
        });
      }

      const verifiedInstallationId = await requireVerifiedInstallationProof({
        reply,
        body: parsed.data,
        operation: 'email_verification',
        rawIp,
        serverTime: netRisk.serverTime,
        challengeMessage: 'Additional device verification is required.',
        invalidProofMessage: 'Device installation verification failed. Please retry.',
      });
      if (!verifiedInstallationId) {
        return;
      }

      // Account-independent SMTP capacity check BEFORE user lookup or sending admission
      smtpSlot = acquireSmtpDispatchSlot('verification');
      if (!smtpSlot) {
        reply.header('Retry-After', '5');
        return reply.status(503).send({
          statusCode: 503,
          error: 'Service Unavailable',
          code: 'SMTP_CAPACITY_EXCEEDED',
          cooldownCategory: 'capacity',
          retryAfterSeconds: 5,
          message: 'Email verification service is temporarily busy. Please try again shortly.',
        });
      }

      type ResendTxOutcome =
        | { kind: 'rate_limited'; admission: Awaited<ReturnType<typeof admitEmailVerificationSend>> }
        | { kind: 'accepted'; serverTime: string }
        | { kind: 'dispatch'; tokenId: string; rawCode: string; serverTime: string };

      const txOutcome: ResendTxOutcome = await db.transaction(async (tx) => {
        await acquireRecoveryAdmissionLocksInTx(tx, {
          normalizedEmail,
          installationId: verifiedInstallationId,
        });

        const admission = await admitEmailVerificationSend({
          normalizedEmail,
          rawIp,
          installationId: verifiedInstallationId,
          txExecutor: tx,
        });
        if (!admission.allowed) {
          return { kind: 'rate_limited', admission };
        }

        const [user] = await tx
          .select({
            id: parentUsers.id,
            status: parentUsers.status,
            emailVerified: parentUsers.emailVerified,
          })
          .from(parentUsers)
          .where(sql`LOWER(${parentUsers.email}) = ${normalizedEmail}`)
          .limit(1);

        if (!user || user.status !== 'active' || user.emailVerified) {
          return { kind: 'accepted', serverTime: admission.serverTime };
        }

        const now = new Date();
        const [prevActive] = await tx
          .select({ tokenHash: parentVerificationTokens.tokenHash })
          .from(parentVerificationTokens)
          .where(
            and(
              sql`LOWER(${parentVerificationTokens.email}) = ${normalizedEmail}`,
              eq(parentVerificationTokens.type, 'email_verification'),
              eq(parentVerificationTokens.status, 'pending'),
              eq(parentVerificationTokens.isUsed, false),
              gt(parentVerificationTokens.expiresAt, now),
            ),
          )
          .orderBy(desc(parentVerificationTokens.createdAt))
          .limit(1);

        let rawCode = crypto.randomInt(100000, 1000000).toString();
        if (prevActive) {
          for (let attempt = 0; attempt < 5; attempt++) {
            if (!isVerificationOtpMatch(rawCode, 'email_verification', normalizedEmail, prevActive.tokenHash)) {
              break;
            }
            rawCode = crypto.randomInt(100000, 1000000).toString();
          }
        }
        const tokenHash = hashVerificationOtp(rawCode, 'email_verification', normalizedEmail);

        await tx
          .update(parentVerificationTokens)
          .set({ isUsed: true, status: 'invalidated', usedAt: now })
          .where(
            and(
              sql`LOWER(${parentVerificationTokens.email}) = ${normalizedEmail}`,
              eq(parentVerificationTokens.type, 'email_verification'),
              eq(parentVerificationTokens.status, 'pending'),
              eq(parentVerificationTokens.isUsed, false),
            ),
          );

        const [inserted] = await tx
          .insert(parentVerificationTokens)
          .values({
            parentId: user.id,
            email: normalizedEmail,
            tokenHash,
            type: 'email_verification',
            status: 'pending',
            attempts: 0,
            maxAttempts: 3,
            isUsed: false,
            expiresAt: new Date(now.getTime() + 10 * 60 * 1000),
          })
          .returning({ id: parentVerificationTokens.id });

        return {
          kind: 'dispatch',
          tokenId: inserted!.id,
          rawCode,
          serverTime: admission.serverTime,
        };
      });

      if (txOutcome.kind === 'rate_limited') {
        const { admission } = txOutcome;
        const retryAfter = admission.retryAfterSeconds ?? 60;
        reply.header('Retry-After', String(retryAfter));
        return reply.status(429).send({
          statusCode: 429,
          error: 'Too Many Requests',
          code: admission.code,
          cooldownCategory: admission.cooldownCategory,
          cooldownType: admission.cooldownCategory === 'account' ? 'resend' : admission.cooldownCategory,
          retryAfterSeconds: retryAfter,
          retryAt: admission.retryAt,
          serverTime: admission.serverTime,
          message: admission.message,
        });
      }

      if (txOutcome.kind === 'dispatch') {
        const ownedSmtpSlot = smtpSlot;
        smtpOwnershipTransferred = true;
        void dispatchEmailBounded('email_verification', normalizedEmail, txOutcome.rawCode, txOutcome.tokenId, request.log, ownedSmtpSlot);
      }

      return reply.send({
        statusCode: 200,
        code: 'EMAIL_VERIFICATION_REQUEST_ACCEPTED',
        resendCooldownSeconds: 60,
        serverTime: txOutcome.serverTime,
        message: 'If an eligible account requires email verification, a verification code will be sent.',
      });
    } finally {
      if (smtpSlot && !smtpOwnershipTransferred) {
        smtpSlot.release();
      }
      recoverySlot.release();
    }
  });

  /**
   * POST /verify-email
   * Confirms 6-digit email verification OTP with user-first locking,
   * atomic per-OTP attempt limits (3), and cumulative rolling restrictions (9/30m, 20/24h).
   */
  app.post('/verify-email', { preHandler: [parentVerifyEmailRateLimiter] }, async (request, reply) => {
    if (!isEmailConfigured()) {
      return reply.status(501).send({
        statusCode: 501,
        error: 'Not Implemented',
        message: 'Email delivery service is not configured. Email verification is currently unavailable.',
      });
    }

    const parsed = verifyEmailSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        statusCode: 400,
        error: 'Bad Request',
        code: 'INVALID_OTP',
        message: 'Invalid verification payload',
      });
    }

    const codeProvided = parsed.data.token || parsed.data.otpCode;
    if (!codeProvided) {
      return reply.status(400).send({
        statusCode: 400,
        error: 'Bad Request',
        code: 'INVALID_OTP',
        message: '6-digit verification code is required',
      });
    }

    const recoverySlot = acquireRecoveryProcessingSlot();
    if (!recoverySlot) {
      reply.header('Retry-After', '5');
      return reply.status(503).send({
        statusCode: 503,
        error: 'Service Unavailable',
        code: 'RECOVERY_CAPACITY_EXCEEDED',
        cooldownCategory: 'capacity',
        retryAfterSeconds: 5,
        message: 'Email verification service is temporarily busy. Please try again shortly.',
      });
    }

    const normalizedEmail = parsed.data.email.toLowerCase().trim();

    try {
      type VerifyOutcome =
        | { status: 'consumed' }
        | { status: 'cumulative_blocked'; admission: Awaited<ReturnType<typeof checkEmailVerifyOtpAdmission>> }
        | { status: 'expired' }
        | { status: 'exhausted'; cumulative?: { blockedUntil: number; retryAfterSeconds: number; code?: string } }
        | { status: 'invalid'; cumulative?: { blockedUntil: number; retryAfterSeconds: number; code?: string } };

      const outcome: VerifyOutcome = await db.transaction(async (tx) => {
        await acquireRecoveryAdmissionLocksInTx(tx, { normalizedEmail });

        const [currentUser] = await tx
          .select({
            id: parentUsers.id,
            status: parentUsers.status,
            emailVerified: parentUsers.emailVerified,
          })
          .from(parentUsers)
          .where(sql`LOWER(${parentUsers.email}) = ${normalizedEmail}`)
          .for('update')
          .limit(1);

        if (!currentUser || currentUser.status !== 'active') {
          return { status: 'invalid' };
        }

        const admission = await checkEmailVerifyOtpAdmission(normalizedEmail, tx);
        if (!admission.allowed) {
          return { status: 'cumulative_blocked', admission };
        }

        const [tokenRow] = await tx
          .select()
          .from(parentVerificationTokens)
          .where(
            and(
              eq(parentVerificationTokens.parentId, currentUser.id),
              sql`LOWER(${parentVerificationTokens.email}) = ${normalizedEmail}`,
              eq(parentVerificationTokens.type, 'email_verification'),
            ),
          )
          .orderBy(desc(parentVerificationTokens.createdAt))
          .for('update')
          .limit(1);

        const now = new Date();
        if (!tokenRow) {
          return { status: 'invalid' };
        }
        if (tokenRow.attempts >= tokenRow.maxAttempts || tokenRow.status === 'exhausted') {
          if (tokenRow.status === 'pending' && !tokenRow.isUsed) {
            await tx
              .update(parentVerificationTokens)
              .set({ isUsed: true, status: 'exhausted', usedAt: now })
              .where(eq(parentVerificationTokens.id, tokenRow.id));
          }
          return { status: 'exhausted' };
        }
        if (tokenRow.status !== 'pending' || tokenRow.isUsed || currentUser.emailVerified) {
          return { status: 'invalid' };
        }
        if (tokenRow.expiresAt.getTime() <= now.getTime()) {
          await tx
            .update(parentVerificationTokens)
            .set({ isUsed: true, status: 'expired', usedAt: now })
            .where(eq(parentVerificationTokens.id, tokenRow.id));
          return { status: 'expired' };
        }
        if (tokenRow.attempts >= tokenRow.maxAttempts) {
          await tx
            .update(parentVerificationTokens)
            .set({ isUsed: true, status: 'exhausted', usedAt: now })
            .where(eq(parentVerificationTokens.id, tokenRow.id));
          return { status: 'exhausted' };
        }

        if (!isVerificationOtpMatch(codeProvided, 'email_verification', normalizedEmail, tokenRow.tokenHash)) {
          const nextAttempts = tokenRow.attempts + 1;
          const isNowExhausted = nextAttempts >= tokenRow.maxAttempts;
          await tx
            .update(parentVerificationTokens)
            .set({
              attempts: nextAttempts,
              ...(isNowExhausted ? { isUsed: true, status: 'exhausted', usedAt: now } : {}),
            })
            .where(eq(parentVerificationTokens.id, tokenRow.id));
          const cumulative = await recordEmailVerifyOtpFailure(normalizedEmail, tx);
          return { status: isNowExhausted ? 'exhausted' : 'invalid', cumulative };
        }

        const [consumed] = await tx
          .update(parentVerificationTokens)
          .set({ isUsed: true, status: 'consumed', usedAt: now })
          .where(
            and(
              eq(parentVerificationTokens.id, tokenRow.id),
              eq(parentVerificationTokens.status, 'pending'),
              eq(parentVerificationTokens.isUsed, false),
              gt(parentVerificationTokens.expiresAt, now),
            ),
          )
          .returning({ id: parentVerificationTokens.id });

        if (!consumed) {
          return { status: 'invalid' };
        }

        // Preserve users.status; update only canonical emailVerified timestamped field
        await tx
          .update(parentUsers)
          .set({ emailVerified: true, updatedAt: now })
          .where(eq(parentUsers.id, currentUser.id));

        return { status: 'consumed' };
      });

      if (outcome.status === 'cumulative_blocked') {
        const { admission } = outcome;
        const retryAfter = admission.retryAfterSeconds ?? 1800;
        reply.header('Retry-After', String(retryAfter));
        return reply.status(429).send({
          statusCode: 429,
          error: 'Too Many Requests',
          code: admission.code,
          cooldownCategory: 'account',
          retryAfterSeconds: retryAfter,
          retryAt: admission.retryAt,
          serverTime: admission.serverTime,
          message: admission.message,
        });
      }
      if (outcome.status === 'consumed') {
        return reply.send({ statusCode: 200, emailVerified: true, message: 'Email verified successfully' });
      }
      if (outcome.status === 'expired') {
        return reply.status(400).send({
          statusCode: 400,
          error: 'Bad Request',
          code: 'OTP_EXPIRED',
          message: 'Verification token has expired. Please request a new verification code.',
        });
      }
      if (outcome.status === 'exhausted') {
        if (outcome.cumulative && outcome.cumulative.blockedUntil > 0) {
          reply.header('Retry-After', String(outcome.cumulative.retryAfterSeconds));
        }
        return reply.status(429).send({
          statusCode: 429,
          error: 'Too Many Requests',
          code: outcome.cumulative?.code || 'OTP_ATTEMPTS_EXHAUSTED',
          cooldownCategory: 'account',
          retryAfterSeconds: outcome.cumulative?.retryAfterSeconds || 600,
          message: 'Maximum verification attempts exceeded. Please request a new verification code.',
        });
      }
      return reply.status(400).send({
        statusCode: 400,
        error: 'Bad Request',
        code: 'INVALID_OTP',
        message: 'Invalid verification token',
      });
    } finally {
      recoverySlot.release();
    }
  });

  /**
   * GET /verify-email
   * Email verification requires HTTP POST /verify-email with atomic attempt tracking and dual rate-limiting.
   * Direct GET requests cannot verify tokens and return HTTP 405 Method Not Allowed to eliminate brute-force attack vectors.
   */
  app.get('/verify-email', async (_request, reply) => {
    return reply.status(405).send({
      statusCode: 405,
      error: 'Method Not Allowed',
      message: 'Email verification requires HTTP POST /api/v1/auth/verify-email with a valid verification payload.',
    });
  });
};
