import { FastifyRequest, FastifyReply } from 'fastify';
import crypto from 'node:crypto';
import { db } from '../db';
import { sql } from 'drizzle-orm';
import { env, KNOWN_DEV_RATE_LIMIT_KEY } from '../config/env';

export function getRateLimitHmacKey(): Buffer {
  const keyHex =
    process.env.IDENTIFIER_RATE_LIMIT_KEY !== undefined
      ? process.env.IDENTIFIER_RATE_LIMIT_KEY
      : env.IDENTIFIER_RATE_LIMIT_KEY;
  if (!keyHex) {
    if (isProductionRateLimiting() || process.env.NODE_ENV === 'production') {
      throw new Error('[Security FATAL] IDENTIFIER_RATE_LIMIT_KEY is mandatory in production');
    }
    return Buffer.from('development_rate_limit_hmac_key_32b');
  }

  if (isProductionRateLimiting() || process.env.NODE_ENV === 'production') {
    if (keyHex.toLowerCase() === KNOWN_DEV_RATE_LIMIT_KEY.toLowerCase()) {
      throw new Error(
        '[Security FATAL] IDENTIFIER_RATE_LIMIT_KEY cannot use known development default key in production'
      );
    }
    if (keyHex.length !== 64 || !/^[0-9a-fA-F]+$/.test(keyHex)) {
      throw new Error(
        '[Security FATAL] IDENTIFIER_RATE_LIMIT_KEY must be a valid 64-character hex string (32 bytes) in production'
      );
    }
  }

  return Buffer.from(keyHex, 'hex');
}

export function getPreviousRateLimitHmacKey(): Buffer | null {
  const keyHex = process.env.IDENTIFIER_RATE_LIMIT_PREVIOUS_KEY;
  if (!keyHex) return null;
  if (keyHex.length !== 64 || !/^[0-9a-fA-F]+$/.test(keyHex)) {
    throw new Error(
      '[Security FATAL] IDENTIFIER_RATE_LIMIT_PREVIOUS_KEY must be a valid 64-character hex string (32 bytes)'
    );
  }
  if (isProductionRateLimiting() || process.env.NODE_ENV === 'production') {
    if (keyHex.toLowerCase() === KNOWN_DEV_RATE_LIMIT_KEY.toLowerCase()) {
      throw new Error(
        '[Security FATAL] IDENTIFIER_RATE_LIMIT_PREVIOUS_KEY cannot use known development default key in production'
      );
    }
  }
  return Buffer.from(keyHex, 'hex');
}

export function hashRateLimitIdentifier(domain: string, val: string, keyBuffer?: Buffer): string {
  const secret = keyBuffer || getRateLimitHmacKey();
  return crypto.createHmac('sha256', secret).update(`${domain}:${val}`).digest('hex').slice(0, 32);
}

interface RateRecord {
  timestamps: number[];
}

const memoryStore = new Map<string, RateRecord>();

const memoryLockStore = new Map<string, number>();

// Periodic cleanup every 60s
const cleanupInterval = setInterval(() => {
  const now = Date.now();
  for (const [key, record] of memoryStore.entries()) {
    record.timestamps = record.timestamps.filter((t) => now - t < 900000);
    if (record.timestamps.length === 0) {
      memoryStore.delete(key);
    }
  }
  for (const [key, lockedUntil] of memoryLockStore.entries()) {
    if (lockedUntil <= now) {
      memoryLockStore.delete(key);
    }
  }
}, 60000);
if (cleanupInterval.unref) {
  cleanupInterval.unref();
}

let forceProductionModeForTest: boolean | null = null;

export function setForceProductionModeForTest(val: boolean | null): void {
  forceProductionModeForTest = val;
}

export function isProductionRateLimiting(): boolean {
  if (forceProductionModeForTest !== null) {
    return forceProductionModeForTest;
  }
  return process.env.NODE_ENV === 'production';
}

/**
 * Creates a hybrid rate limiter for parent endpoints:
 * 1. Primary: PostgreSQL atomic upsert on `parent_rate_limits` for durable, multi-instance production distribution.
 * 2. Production Fail-Safe: Fails closed with HTTP 503 if PostgreSQL is unavailable or errors (no silent process-local bypass).
 * 3. Fallback: In-memory sliding-window store ONLY in explicitly non-production / local test environments.
 */
export function createParentRateLimiter(options: {
  windowSeconds: number;
  maxRequests: number;
  cooldownSeconds?: number;
  prefix?: string;
  keyMode?: 'ip_and_acct' | 'acct_preferred' | 'ip_only';
  ipEmergencyMax?: number;
}) {
  const {
    windowSeconds,
    maxRequests,
    cooldownSeconds = windowSeconds,
    prefix = 'rl:parent',
    keyMode = 'ip_and_acct',
    ipEmergencyMax,
  } = options;

  return async function parentRateLimitHook(request: FastifyRequest, reply: FastifyReply) {
    const ip = request.ip || '127.0.0.1';
    const body = (request.body as Record<string, any>) || {};
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';

    const now = Date.now();
    const expiresAt = now + windowSeconds * 1000;
    const cooldownExpiresAt = now + cooldownSeconds * 1000;
    const windowStart = now - windowSeconds * 1000;

    const currentKey = getRateLimitHmacKey();
    const useAcctOnly = keyMode === 'acct_preferred' && Boolean(email);
    const rawKeys = useAcctOnly
      ? [`${prefix}:acct:${hashRateLimitIdentifier('email', email, currentKey)}`]
      : keyMode === 'ip_only'
        ? [`${prefix}:ip:${hashRateLimitIdentifier('ip', ip, currentKey)}`]
        : [
            `${prefix}:ip:${hashRateLimitIdentifier('ip', ip, currentKey)}`,
            ...(email ? [`${prefix}:acct:${hashRateLimitIdentifier('email', email, currentKey)}`] : []),
          ];

    const emergencyKeys: string[] =
      useAcctOnly && ipEmergencyMax && ipEmergencyMax > 0
        ? [`${prefix}:net_emg:${hashRateLimitIdentifier('ip', ip, currentKey)}`]
        : [];

    const prevKey = getPreviousRateLimitHmacKey();
    if (prevKey && !prevKey.equals(currentKey)) {
      if (useAcctOnly) {
        rawKeys.push(`${prefix}:acct:${hashRateLimitIdentifier('email', email, prevKey)}`);
        if (ipEmergencyMax && ipEmergencyMax > 0) {
          emergencyKeys.push(`${prefix}:net_emg:${hashRateLimitIdentifier('ip', ip, prevKey)}`);
        }
      } else if (keyMode === 'ip_only') {
        rawKeys.push(`${prefix}:ip:${hashRateLimitIdentifier('ip', ip, prevKey)}`);
      } else {
        rawKeys.push(`${prefix}:ip:${hashRateLimitIdentifier('ip', ip, prevKey)}`);
        if (email) {
          rawKeys.push(`${prefix}:acct:${hashRateLimitIdentifier('email', email, prevKey)}`);
        }
      }
    }

    const keys = Array.from(new Set(rawKeys));
    const emgKeys = Array.from(new Set(emergencyKeys));

    let handledByDb = false;
    let maxDbCount = 0;

    const checkList = [
      ...keys.map((k) => ({ key: k, limit: maxRequests })),
      ...emgKeys.map((k) => ({ key: k, limit: ipEmergencyMax! })),
    ];

    // 1. Durable PostgreSQL Atomic Upsert (Multi-Instance Production)
    try {
      if (db && typeof (db as any).execute === 'function') {
        for (const item of checkList) {
          const { key, limit: itemLimit } = item;
          const result = await db.execute<{ count: number; expires_at: string | number }>(sql`
            INSERT INTO parent_rate_limits ("key", "count", "window_started_at", "expires_at")
            VALUES (${key}, 1, ${now}, ${expiresAt})
            ON CONFLICT ("key") DO UPDATE
            SET 
              "count" = CASE 
                WHEN parent_rate_limits.expires_at <= ${now} THEN 1 
                WHEN parent_rate_limits.count >= ${itemLimit} THEN ${itemLimit + 1}
                ELSE parent_rate_limits.count + 1 
              END,
              "window_started_at" = CASE 
                WHEN parent_rate_limits.expires_at <= ${now} THEN ${now} 
                ELSE parent_rate_limits.window_started_at 
              END,
              "expires_at" = CASE 
                WHEN parent_rate_limits.expires_at <= ${now} THEN ${expiresAt} 
                WHEN parent_rate_limits.count = ${itemLimit} THEN ${cooldownExpiresAt}
                ELSE parent_rate_limits.expires_at 
              END
            RETURNING "count", "expires_at";
          `);

          const row = (result as any).rows ? (result as any).rows[0] : (result as any)[0];
          if (row) {
            const currentCount = Number(row.count);
            if (currentCount > maxDbCount && itemLimit === maxRequests) {
              maxDbCount = currentCount;
            }
            const keyExpiresAt = Number(row.expires_at);
            if (currentCount > itemLimit) {
              const retryAfter = Math.max(1, Math.ceil((keyExpiresAt - now) / 1000));
              reply.header('Retry-After', String(retryAfter));
              reply.header('X-RateLimit-Limit', String(itemLimit));
              reply.header('X-RateLimit-Remaining', '0');
              return reply.status(429).send({
                statusCode: 429,
                error: 'Too Many Requests',
                code: key.includes(':net_emg:') ? 'NETWORK_EMERGENCY_RATE_LIMITED' : 'RATE_LIMIT_EXCEEDED',
                cooldownCategory: key.includes(':acct:') ? 'account' : 'network',
                limit: itemLimit,
                used: itemLimit,
                remaining: 0,
                retryAfterSeconds: retryAfter,
                retryAt: new Date(now + retryAfter * 1000).toISOString(),
                serverTime: new Date(now).toISOString(),
                message: `Too many requests. Limit is ${itemLimit} per ${windowSeconds}s. Please try again in ${retryAfter}s.`,
              });
            }
          }
        }
        handledByDb = true;
      } else {
        if (isProductionRateLimiting()) {
          request.log?.error?.('PostgreSQL database instance unavailable for production rate limiting');
          reply.header('Retry-After', '60');
          return reply.status(503).send({
            statusCode: 503,
            error: 'Service Unavailable',
            message: 'Rate limiting service temporarily unavailable. Please retry shortly.',
          });
        }
      }
    } catch (err: any) {
      request.log?.error?.({ err }, 'PostgreSQL rate limiter query failed');
      if (isProductionRateLimiting()) {
        // Fail closed in production: Never silently bypass distributed rate limiting
        reply.header('Retry-After', '60');
        return reply.status(503).send({
          statusCode: 503,
          error: 'Service Unavailable',
          message: 'Rate limiting service temporarily unavailable. Please retry shortly.',
        });
      }
      handledByDb = false;
    }

    // 2. In-Memory Fallback (Local Test / Mock DB / Resilience)
    if (!handledByDb) {
      for (const key of keys) {
        const existingLock = memoryLockStore.get(key) || 0;
        if (existingLock > now) {
          const retryAfter = Math.max(1, Math.ceil((existingLock - now) / 1000));
          reply.header('Retry-After', String(retryAfter));
          reply.header('X-RateLimit-Limit', String(maxRequests));
          reply.header('X-RateLimit-Remaining', '0');
          return reply.status(429).send({
            statusCode: 429,
            error: 'Too Many Requests',
            code: 'RATE_LIMIT_EXCEEDED',
            cooldownCategory: key.includes(':acct:') ? 'account' : 'network',
            limit: maxRequests,
            used: maxRequests,
            remaining: 0,
            retryAfterSeconds: retryAfter,
            retryAt: new Date(now + retryAfter * 1000).toISOString(),
            serverTime: new Date(now).toISOString(),
            message: `Too many requests. Limit is ${maxRequests} per ${windowSeconds}s. Please try again in ${retryAfter}s.`,
          });
        }

        let record = memoryStore.get(key);
        if (!record) {
          record = { timestamps: [] };
          memoryStore.set(key, record);
        }

        record.timestamps = record.timestamps.filter((t) => t > windowStart);

        if (record.timestamps.length >= maxRequests) {
          memoryLockStore.set(key, cooldownExpiresAt);
          const retryAfter = Math.max(1, cooldownSeconds);
          reply.header('Retry-After', String(retryAfter));
          reply.header('X-RateLimit-Limit', String(maxRequests));
          reply.header('X-RateLimit-Remaining', '0');
          return reply.status(429).send({
            statusCode: 429,
            error: 'Too Many Requests',
            code: 'RATE_LIMIT_EXCEEDED',
            cooldownCategory: key.includes(':acct:') ? 'account' : 'network',
            limit: maxRequests,
            used: maxRequests,
            remaining: 0,
            retryAfterSeconds: retryAfter,
            retryAt: new Date(now + retryAfter * 1000).toISOString(),
            serverTime: new Date(now).toISOString(),
            message: `Too many requests. Limit is ${maxRequests} per ${windowSeconds}s. Please try again in ${retryAfter}s.`,
          });
        }
      }

      for (const key of keys) {
        const record = memoryStore.get(key)!;
        record.timestamps.push(now);
      }
    }

    const primaryKey = keys[0] as string;
    const memRecord = memoryStore.get(primaryKey);
    const used = handledByDb ? maxDbCount : (memRecord ? memRecord.timestamps.length : 1);
    reply.header('X-RateLimit-Limit', String(maxRequests));
    reply.header('X-RateLimit-Remaining', String(Math.max(0, maxRequests - used)));
  };
}

export const parentRegisterRateLimiter = createParentRateLimiter({
  windowSeconds: 300, // 5 minutes CGNAT-safe emergency network ceiling
  maxRequests: Number(process.env.REGISTER_NET_EMERGENCY_MAX || 300),
  cooldownSeconds: 60,
  prefix: 'rl:parent:register',
  keyMode: 'ip_only',
});

export const parentLoginRateLimiter = createParentRateLimiter({
  windowSeconds: 60, // 1 minute
  maxRequests: 5,
  cooldownSeconds: 600, // 10 minutes lockout
  prefix: 'rl:parent:login',
});

export const parentGoogleAuthRateLimiter = createParentRateLimiter({
  windowSeconds: 60,
  maxRequests: 60,
  cooldownSeconds: 60,
  prefix: 'rl:parent:google',
});

export const parentGoogleCompleteRateLimiter = createParentRateLimiter({
  windowSeconds: 60,
  maxRequests: 20,
  cooldownSeconds: 120,
  prefix: 'rl:parent:google_complete',
});

export const parentRefreshRateLimiter = createParentRateLimiter({
  windowSeconds: 60,
  maxRequests: Number(process.env.REFRESH_NET_EMERGENCY_MAX || 1200),
  cooldownSeconds: 60,
  prefix: 'rl:parent:refresh',
});

export const parentChallengeRateLimiter = createParentRateLimiter({
  windowSeconds: 60,
  maxRequests: Number(process.env.CHALLENGE_NET_EMERGENCY_MAX || 600),
  cooldownSeconds: 60,
  prefix: 'rl:parent:challenge',
});

export const parentForgotRateLimiter = createParentRateLimiter({
  windowSeconds: 300, // 5 minutes emergency CGNAT-safe IP ceiling
  maxRequests: Number(process.env.FORGOT_NET_EMERGENCY_MAX || 300),
  cooldownSeconds: 60,
  prefix: 'rl:parent:forgot',
  keyMode: 'ip_only',
});

export const parentVerifyResetOtpRateLimiter = createParentRateLimiter({
  windowSeconds: 300, // 5 minutes
  maxRequests: 15,
  cooldownSeconds: 300,
  prefix: 'rl:parent:verify-reset-otp',
  keyMode: 'acct_preferred',
  ipEmergencyMax: Number(process.env.VERIFY_OTP_NET_EMERGENCY_MAX || 300),
});

export const parentVerifyEmailRateLimiter = createParentRateLimiter({
  windowSeconds: 300, // 5 minutes
  maxRequests: 15,
  cooldownSeconds: 300,
  prefix: 'rl:parent:verify-email',
  keyMode: 'acct_preferred',
  ipEmergencyMax: Number(process.env.VERIFY_EMAIL_NET_EMERGENCY_MAX || 300),
});

export const parentResendVerificationRateLimiter = createParentRateLimiter({
  windowSeconds: 300, // 5 minutes CGNAT-safe emergency network ceiling
  maxRequests: Number(process.env.EMAIL_VERIFY_NET_EMERGENCY_MAX || 300),
  cooldownSeconds: 60,
  prefix: 'rl:parent:resend-verification',
  keyMode: 'ip_only',
});

export const parentResetPasswordRateLimiter = createParentRateLimiter({
  windowSeconds: 300, // 5 minutes CGNAT-safe emergency network ceiling (grant quota 5/5m enforced per internal grantId)
  maxRequests: Number(process.env.RESET_PASSWORD_NET_EMERGENCY_MAX || 300),
  cooldownSeconds: 60,
  prefix: 'rl:parent:reset-password',
  keyMode: 'ip_only',
});

export const FORBIDDEN_TEST_DATABASES = new Set([
  'parental_control_db',
  'parental_control_admin_db',
  'parental_control_prod_db',
  'parental_control_staging_db',
  'postgres',
  'template0',
  'template1',
]);

function getDatabaseNameFromUrl(urlStr: string): string {
  try {
    const parsed = new URL(urlStr);
    return decodeURIComponent(parsed.pathname.slice(1)).toLowerCase();
  } catch {
    const cleaned = urlStr.split('?')[0]?.split('#')[0] || '';
    const lastSlash = cleaned.lastIndexOf('/');
    return lastSlash >= 0 ? cleaned.slice(lastSlash + 1).toLowerCase() : '';
  }
}

/**
 * Validates whether the current environment is connected to an explicitly verified,
 * isolated disposable test database.
 */
export function isExplicitVerifiedTestDatabase(): boolean {
  if (process.env.NODE_ENV !== 'test') {
    return false;
  }

  const databaseUrl = process.env.DATABASE_URL || '';
  const dbName = getDatabaseNameFromUrl(databaseUrl);
  const lowerUrl = databaseUrl.toLowerCase();

  if (FORBIDDEN_TEST_DATABASES.has(dbName)) {
    return false;
  }

  if (
    lowerUrl.includes('parental_control_admin_db') ||
    lowerUrl.includes('production') ||
    lowerUrl.includes('staging') ||
    lowerUrl.includes('prod')
  ) {
    return false;
  }

  const isPgMem = Boolean((process as any)[Symbol.for('pg-mem.test-engine')]);
  if (isPgMem) {
    return true;
  }

  const verifiedRunId = (process as any)[Symbol.for('parental-control.real-postgres.preflight')];
  const expectedRunId = process.env.AUTH001_TEST_DATABASE_RUN_ID;

  if (verifiedRunId && expectedRunId && verifiedRunId === expectedRunId) {
    return true;
  }

  return false;
}

/**
 * Resets in-memory rate-limiter state only. 100% safe, never executes SQL statements.
 */
export function resetParentRateLimitsMemoryForTest(): void {
  memoryStore.clear();
}

/**
 * Resets rate-limit state for test suites with fail-closed database protection:
 * - Always clears the in-memory store.
 * - Strictly rejects production environments with a Security Violation.
 * - Explicitly rejects protected databases (e.g. parental_control_admin_db, production, staging).
 * - Only executes SQL deletion if the target is positively verified as an isolated disposable test database.
 * - Preserves replay prevention markers (replay:*) and only prunes rate limit keys (rl:*).
 */
export async function resetParentRateLimitsForTest(options?: {
  requireDatabaseReset?: boolean;
}): Promise<void> {
  // 1. Always reset memory-only state safely
  resetParentRateLimitsMemoryForTest();

  // 2. Production safety gate
  if (isProductionRateLimiting() || process.env.NODE_ENV === 'production') {
    throw new Error('[Security Violation] resetParentRateLimitsForTest called in production environment');
  }

  const databaseUrl = process.env.DATABASE_URL || '';
  const dbName = getDatabaseNameFromUrl(databaseUrl);
  const lowerUrl = databaseUrl.toLowerCase();
  const isForbidden =
    FORBIDDEN_TEST_DATABASES.has(dbName) ||
    lowerUrl.includes('parental_control_admin_db') ||
    lowerUrl.includes('production') ||
    lowerUrl.includes('staging') ||
    lowerUrl.includes('prod');

  if (isForbidden) {
    if (options?.requireDatabaseReset) {
      throw new Error(
        '[Database Safety Violation] Destructive resetParentRateLimitsForTest rejected: target is a protected database.'
      );
    }
    // Fail closed: do not execute SQL deletion against protected or development databases
    return;
  }

  // 3. Positive verification of disposable test database preflight
  if (!isExplicitVerifiedTestDatabase()) {
    if (options?.requireDatabaseReset) {
      throw new Error(
        '[Database Safety Violation] Destructive resetParentRateLimitsForTest rejected: target is not verified as a disposable test database.'
      );
    }
    // Fail closed: without verified disposable test database preflight, do not execute SQL deletion
    return;
  }

  try {
    if (db && typeof (db as any).execute === 'function') {
      await db.execute(
        sql`DELETE FROM parent_rate_limits WHERE "key" LIKE 'rl:%' AND "key" NOT LIKE 'replay:%' AND "key" NOT LIKE 'used_completion_token:%'`
      );
    }
  } catch (err: any) {
    if (
      err.message?.includes('Database Safety Violation') ||
      err.message?.includes('Security Violation')
    ) {
      throw err;
    }
    // Swallow undefined table error (42P01) or mock errors during unit test runs
  }
}
