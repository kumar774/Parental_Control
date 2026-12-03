import crypto from 'node:crypto';
import { sql } from 'drizzle-orm';
import { db } from '../db';
import { parentUsers } from '../db/schema/parental-control';
import {
  getPreviousRateLimitHmacKey,
  getRateLimitHmacKey,
  hashRateLimitIdentifier,
  isProductionRateLimiting,
} from '../middleware/parent-rate-limiter';

export const PROGRESSIVE_COOLDOWN_SECONDS: Record<number, number> = {
  5: 30,
  6: 60,
  7: 120,
  8: 300,
  9: 900,
  10: 1800,
};

export const TERMINAL_LOCK_THRESHOLD = 11;
export const FAILURE_DECAY_MS = 24 * 60 * 60 * 1000; // 24 hours for non-terminal counts (<11)
export const TERMINAL_LOCK_EXPIRES_AT = 4102444800000; // 2100-01-01T00:00:00Z (never pruned/expired)

export const INSTALLATION_POLICY = {
  cooldownAttempts: Number(process.env.INSTALL_COOLDOWN_ATTEMPTS || 10),
  cooldownWindowMs: 5 * 60 * 1000,
  cooldownDurationSec: 5 * 60,
  distinctAccountsThreshold: Number(process.env.INSTALL_DISTINCT_ACCOUNTS_THRESHOLD || 5),
  hourlyMaxAttempts: Number(process.env.INSTALL_HOURLY_MAX_ATTEMPTS || 30),
  hourlyWindowMs: 60 * 60 * 1000,
  hourlyRestrictionSec: 30 * 60,
};

export const NETWORK_CGNAT_POLICY = {
  perMinRiskThreshold: Number(process.env.NET_PER_MIN_RISK_THRESHOLD || 50),
  distinctAccounts5MinThreshold: Number(process.env.NET_DISTINCT_ACCOUNTS_THRESHOLD || 30),
  throttle5MinThreshold: Number(process.env.NET_THROTTLE_5MIN_THRESHOLD || 200),
  throttleDurationSec: Number(process.env.NET_THROTTLE_DURATION_SEC || 60),
};

export type CooldownCategory = 'account' | 'installation' | 'network';

export interface LoginAdmissionResult {
  allowed: boolean;
  statusCode?: 429 | 503;
  code?: string;
  message?: string;
  cooldownCategory?: CooldownCategory;
  retryAfterSeconds?: number;
  retryAt?: string;
  serverTime: string;
  terminalLock?: boolean;
  remainingBeforeNextCooldown?: number;
  riskLevel: 'low' | 'elevated' | 'high';
  requiresChallenge?: boolean;
  reservedAttemptCount?: number;
  accountKeys?: string[];
}

export interface AuthSecurityEvent {
  event:
    | 'login_failed'
    | 'login_cooldown'
    | 'terminal_password_lock'
    | 'login_success'
    | 'recovery_unlock'
    | 'support_unlock'
    | 'suspicious_installation'
    | 'network_abuse'
    | 'invalid_installation_proof'
    | 'refresh_token_reuse'
    | 'session_revoked'
    | 'auth_infra_failure';
  emailHash?: string;
  ipHash?: string;
  installationId?: string;
  adminId?: string;
  reason?: string;
  attemptCount?: number;
  cooldownCategory?: CooldownCategory;
}

export function logAuthSecurityEvent(evt: AuthSecurityEvent): void {
  // Privacy-preserving structured audit event (never logs passwords, OTPs, or full tokens)
  const payload = {
    type: 'AUTH_SECURITY_EVENT',
    timestamp: new Date().toISOString(),
    ...evt,
  };
  if (evt.event === 'auth_infra_failure' || evt.event === 'refresh_token_reuse' || evt.event === 'terminal_password_lock') {
    console.warn(JSON.stringify(payload));
  } else {
    console.info(JSON.stringify(payload));
  }
}

export function normalizeIpForRateLimit(rawIp: string): string {
  const trimmed = (rawIp || '127.0.0.1').trim();
  // Strip IPv4-mapped IPv6 prefix ::ffff:
  const cleaned = trimmed.startsWith('::ffff:') ? trimmed.slice(7) : trimmed;
  // For IPv6, bucket by /64 prefix to avoid trivial rotation within a single subscriber block
  if (cleaned.includes(':')) {
    const parts = cleaned.split(':').filter(Boolean);
    return parts.slice(0, 4).join(':') + '::/64';
  }
  return cleaned;
}

export function cooldownSecondsForAttempts(attempts: number): number {
  if (attempts < 5) return 0;
  if (attempts >= TERMINAL_LOCK_THRESHOLD) return -1; // Terminal lock
  return PROGRESSIVE_COOLDOWN_SECONDS[attempts] ?? 1800;
}

export function remainingBeforeNextStep(attempts: number): number {
  if (attempts < 5) return Math.max(0, 5 - attempts);
  return 0;
}

interface MemSlot {
  count: number;
  windowStartedAt: number;
  expiresAt: number;
}
const memAccountStore = new Map<string, MemSlot>();
const memWindowStore = new Map<string, MemSlot>();
const memDistinctStore = new Map<string, Set<string>>();
const memChallengeStore = new Map<string, { pubKeyPem: string; operation: string; expiresAt: number; used: boolean }>();

export function resetLoginSecurityMemoryForTest(): void {
  memAccountStore.clear();
  memWindowStore.clear();
  memDistinctStore.clear();
  memChallengeStore.clear();
}

function getAccountKeys(normalizedEmail: string): string[] {
  const currentKey = getRateLimitHmacKey();
  const keys = [`rl:login:acct:${hashRateLimitIdentifier('login_acct', normalizedEmail, currentKey)}`];
  const prevKey = getPreviousRateLimitHmacKey();
  if (prevKey && !prevKey.equals(currentKey)) {
    keys.push(`rl:login:acct:${hashRateLimitIdentifier('login_acct', normalizedEmail, prevKey)}`);
  }
  return Array.from(new Set(keys));
}

function hasUsableDb(): boolean {
  if (process.env.NODE_ENV === 'test' && !process.env.AUTH001_TEST_DATABASE_NAME) {
    return false;
  }
  return Boolean(db && typeof (db as any).execute === 'function');
}

async function incrementWindowCounter(
  key: string,
  windowMs: number,
  now: number
): Promise<{ count: number; expiresAt: number }> {
  const nextExpires = now + windowMs;
  if (hasUsableDb()) {
    const res = await db.execute<{ count: number; expires_at: string | number }>(sql`
      INSERT INTO parent_rate_limits ("key", "count", "window_started_at", "expires_at")
      VALUES (${key}, 1, ${now}, ${nextExpires})
      ON CONFLICT ("key") DO UPDATE
      SET
        "count" = CASE
          WHEN parent_rate_limits.expires_at <= ${now} THEN 1
          ELSE parent_rate_limits.count + 1
        END,
        "window_started_at" = CASE
          WHEN parent_rate_limits.expires_at <= ${now} THEN ${now}
          ELSE parent_rate_limits.window_started_at
        END,
        "expires_at" = CASE
          WHEN parent_rate_limits.expires_at <= ${now} THEN ${nextExpires}
          ELSE parent_rate_limits.expires_at
        END
      RETURNING "count", "expires_at";
    `);
    const row = (res as any).rows ? (res as any).rows[0] : (res as any)[0];
    return { count: Number(row?.count || 1), expiresAt: Number(row?.expires_at || nextExpires) };
  }
  if (isProductionRateLimiting()) {
    throw new Error('Authoritative PostgreSQL rate-limit store unavailable');
  }
  const existing = memWindowStore.get(key);
  if (!existing || existing.expiresAt <= now) {
    const slot = { count: 1, windowStartedAt: now, expiresAt: nextExpires };
    memWindowStore.set(key, slot);
    return { count: 1, expiresAt: nextExpires };
  }
  existing.count += 1;
  return { count: existing.count, expiresAt: existing.expiresAt };
}

async function trackDistinctAccount(bucketKey: string, acctTag: string, windowMs: number, now: number): Promise<number> {
  // Bounded distinct-account tracking in parent_rate_limits using composite key
  const memberKey = `${bucketKey}:${acctTag}`;
  await incrementWindowCounter(memberKey, windowMs, now);
  if (hasUsableDb()) {
    const prefix = `${bucketKey}:%`;
    const res = await db.execute<{ cnt: number }>(sql`
      SELECT count(*)::int AS cnt FROM parent_rate_limits
      WHERE "key" LIKE ${prefix} AND expires_at > ${now};
    `);
    const row = (res as any).rows ? (res as any).rows[0] : (res as any)[0];
    return Number(row?.cnt || 1);
  }
  let set = memDistinctStore.get(bucketKey);
  if (!set) {
    set = new Set();
    memDistinctStore.set(bucketKey, set);
  }
  set.add(acctTag);
  return set.size;
}

async function readWindowCounter(key: string, now: number): Promise<{ count: number; expiresAt: number }> {
  if (hasUsableDb()) {
    const res = await db.execute<{ count: number; expires_at: string | number }>(sql`
      SELECT "count", "expires_at" FROM parent_rate_limits
      WHERE "key" = ${key} AND "expires_at" > ${now}
      LIMIT 1;
    `);
    const row = (res as any).rows ? (res as any).rows[0] : (res as any)[0];
    return row ? { count: Number(row.count || 0), expiresAt: Number(row.expires_at || now) } : { count: 0, expiresAt: now };
  }
  const existing = memWindowStore.get(key);
  if (!existing || existing.expiresAt <= now) return { count: 0, expiresAt: now };
  return { count: existing.count, expiresAt: existing.expiresAt };
}

async function readDistinctAccountCount(bucketKey: string, now: number): Promise<number> {
  if (hasUsableDb()) {
    const prefix = `${bucketKey}:%`;
    const res = await db.execute<{ cnt: number }>(sql`
      SELECT count(*)::int AS cnt FROM parent_rate_limits
      WHERE "key" LIKE ${prefix} AND expires_at > ${now};
    `);
    const row = (res as any).rows ? (res as any).rows[0] : (res as any)[0];
    return Number(row?.cnt || 0);
  }
  return memDistinctStore.get(bucketKey)?.size ?? 0;
}

/**
 * Atomic admission check & slot reservation before Argon2id verification.
 * - Rejects active cooldowns and terminal locks WITHOUT incrementing failure count or extending cooldown.
 * - Enforces CGNAT-safe network & installation protections independently of account lockouts.
 */
export async function admitLoginAttempt(params: {
  normalizedEmail: string;
  rawIp: string;
  installationId?: string;
}): Promise<LoginAdmissionResult> {
  const now = Date.now();
  const serverTime = new Date(now).toISOString();
  const acctKeys = getAccountKeys(params.normalizedEmail);
  const primaryAcctKey = acctKeys[0]!;
  const netIp = normalizeIpForRateLimit(params.rawIp);
  const ipHash = hashRateLimitIdentifier('login_ip', netIp);
  const emailHash = hashRateLimitIdentifier('login_email', params.normalizedEmail);

  try {
    // 1. Network CGNAT-friendly admission check (reads failed-attempt counters only; never blocks legitimate CGNAT users)
    const net5Min = await readWindowCounter(`rl:login:net5m:${ipHash}`, now);
    if (net5Min.count >= NETWORK_CGNAT_POLICY.throttle5MinThreshold) {
      const retryAfter = Math.max(1, Math.ceil((net5Min.expiresAt - now) / 1000));
      logAuthSecurityEvent({ event: 'network_abuse', ipHash, cooldownCategory: 'network' });
      return {
        allowed: false,
        statusCode: 429,
        code: 'NETWORK_RATE_LIMITED',
        message: `Too many login requests from your network. Please try again in ${retryAfter}s.`,
        cooldownCategory: 'network',
        retryAfterSeconds: retryAfter,
        retryAt: new Date(net5Min.expiresAt).toISOString(),
        serverTime,
        riskLevel: 'high',
      };
    }

    // 2. Installation admission check (independent of shared public IP; reads failed-attempt counters only)
    let riskLevel: 'low' | 'elevated' | 'high' = 'low';
    let requiresChallenge = false;
    if (params.installationId) {
      const instHash = hashRateLimitIdentifier('login_inst', params.installationId);
      const inst5m = await readWindowCounter(`rl:login:inst5m:${instHash}`, now);
      if (inst5m.count >= INSTALLATION_POLICY.cooldownAttempts) {
        const retryAfter = Math.max(1, Math.ceil((inst5m.expiresAt - now) / 1000));
        logAuthSecurityEvent({
          event: 'suspicious_installation',
          installationId: instHash,
          cooldownCategory: 'installation',
        });
        return {
          allowed: false,
          statusCode: 429,
          code: 'INSTALLATION_RATE_LIMITED',
          message: `Too many failed attempts from this app installation. Please try again in ${retryAfter}s.`,
          cooldownCategory: 'installation',
          retryAfterSeconds: retryAfter,
          retryAt: new Date(inst5m.expiresAt).toISOString(),
          serverTime,
          riskLevel: 'high',
        };
      }
      const inst1h = await readWindowCounter(`rl:login:inst1h:${instHash}`, now);
      if (inst1h.count >= INSTALLATION_POLICY.hourlyMaxAttempts) {
        const retryAfter = Math.max(1, Math.ceil((inst1h.expiresAt - now) / 1000));
        return {
          allowed: false,
          statusCode: 429,
          code: 'INSTALLATION_RATE_LIMITED',
          message: `App installation temporarily restricted. Please try again in ${retryAfter}s.`,
          cooldownCategory: 'installation',
          retryAfterSeconds: retryAfter,
          retryAt: new Date(inst1h.expiresAt).toISOString(),
          serverTime,
          riskLevel: 'high',
        };
      }
      const instDistinct = await readDistinctAccountCount(`rl:login:inst_accts:${instHash}`, now);
      if (instDistinct >= INSTALLATION_POLICY.distinctAccountsThreshold) {
        riskLevel = 'high';
        requiresChallenge = true;
      }
    }

    const net1Min = await readWindowCounter(`rl:login:net1m:${ipHash}`, now);
    if (net1Min.count >= NETWORK_CGNAT_POLICY.perMinRiskThreshold) {
      riskLevel = riskLevel === 'high' ? 'high' : 'elevated';
    }
    const netDistinct = await readDistinctAccountCount(`rl:login:net_accts:${ipHash}`, now);
    if (netDistinct >= NETWORK_CGNAT_POLICY.distinctAccounts5MinThreshold) {
      riskLevel = 'high';
      requiresChallenge = true;
    }

    // 3. Account-based atomic slot reservation (only increments if NOT locked/cooling down)
    let currentCount = 0;
    let currentExpiresAt = 0;
    let wasReserved = false;

    if (hasUsableDb()) {
      // Check DB users.password_login_locked_at as authoritative durable lock too
      const [lockedUser] = await db
        .select({ passwordLoginLockedAt: parentUsers.passwordLoginLockedAt })
        .from(parentUsers)
        .where(sql`LOWER(${parentUsers.email}) = ${params.normalizedEmail}`)
        .limit(1);

      if (lockedUser?.passwordLoginLockedAt) {
        return {
          allowed: false,
          statusCode: 429,
          code: 'PASSWORD_LOGIN_LOCKED',
          message: 'Password login is locked after repeated failed attempts. Reset your password or contact support.',
          cooldownCategory: 'account',
          terminalLock: true,
          serverTime,
          riskLevel: 'high',
        };
      }

      // Atomic conditional reservation: only increments count when expires_at <= now AND count < 11.
      // Optimistically stamps cooldown/lock window for count >= 5 so concurrent requests cannot race past.
      const decayCutoff = now - FAILURE_DECAY_MS;
      const res = await db.execute<{ count: number; expires_at: string | number; reserved: boolean }>(sql`
        INSERT INTO parent_rate_limits ("key", "count", "window_started_at", "expires_at")
        VALUES (${primaryAcctKey}, 1, ${now}, ${now})
        ON CONFLICT ("key") DO UPDATE
        SET
          "count" = CASE
            WHEN parent_rate_limits.count >= ${TERMINAL_LOCK_THRESHOLD} THEN parent_rate_limits.count
            WHEN parent_rate_limits.expires_at > ${now} THEN parent_rate_limits.count
            WHEN parent_rate_limits.window_started_at <= ${decayCutoff} THEN 1
            ELSE parent_rate_limits.count + 1
          END,
          "window_started_at" = CASE
            WHEN parent_rate_limits.count >= ${TERMINAL_LOCK_THRESHOLD} THEN parent_rate_limits.window_started_at
            WHEN parent_rate_limits.expires_at > ${now} THEN parent_rate_limits.window_started_at
            ELSE ${now}
          END,
          "expires_at" = CASE
            WHEN parent_rate_limits.count >= ${TERMINAL_LOCK_THRESHOLD} THEN ${TERMINAL_LOCK_EXPIRES_AT}
            WHEN parent_rate_limits.expires_at > ${now} THEN parent_rate_limits.expires_at
            WHEN parent_rate_limits.window_started_at <= ${decayCutoff} THEN ${now}
            WHEN (parent_rate_limits.count + 1) >= ${TERMINAL_LOCK_THRESHOLD} THEN ${TERMINAL_LOCK_EXPIRES_AT}
            WHEN (parent_rate_limits.count + 1) = 5 THEN ${now + 30_000}
            WHEN (parent_rate_limits.count + 1) = 6 THEN ${now + 60_000}
            WHEN (parent_rate_limits.count + 1) = 7 THEN ${now + 120_000}
            WHEN (parent_rate_limits.count + 1) = 8 THEN ${now + 300_000}
            WHEN (parent_rate_limits.count + 1) = 9 THEN ${now + 900_000}
            WHEN (parent_rate_limits.count + 1) = 10 THEN ${now + 1_800_000}
            ELSE ${now}
          END
        RETURNING "count", "expires_at",
          (
            CASE
              WHEN parent_rate_limits.count = 1 AND parent_rate_limits.window_started_at = ${now} AND parent_rate_limits.expires_at = ${now} THEN true
              WHEN parent_rate_limits.window_started_at = ${now} AND parent_rate_limits.count < ${TERMINAL_LOCK_THRESHOLD} THEN true
              ELSE false
            END
          ) AS reserved;
      `);
      const row = (res as any).rows ? (res as any).rows[0] : (res as any)[0];
      currentCount = Number(row?.count || 1);
      currentExpiresAt = Number(row?.expires_at || now);
      wasReserved = Boolean(row?.reserved);
    } else {
      if (isProductionRateLimiting()) {
        throw new Error('Authoritative PostgreSQL rate-limit store unavailable');
      }
      const existing = memAccountStore.get(primaryAcctKey);
      const decayCutoff = now - FAILURE_DECAY_MS;
      if (!existing) {
        memAccountStore.set(primaryAcctKey, { count: 1, windowStartedAt: now, expiresAt: now });
        currentCount = 1;
        currentExpiresAt = now;
        wasReserved = true;
      } else if (existing.count >= TERMINAL_LOCK_THRESHOLD) {
        currentCount = existing.count;
        currentExpiresAt = TERMINAL_LOCK_EXPIRES_AT;
        wasReserved = false;
      } else if (existing.expiresAt > now) {
        currentCount = existing.count;
        currentExpiresAt = existing.expiresAt;
        wasReserved = false;
      } else {
        const nextCount = existing.windowStartedAt <= decayCutoff ? 1 : existing.count + 1;
        const cdSec = cooldownSecondsForAttempts(nextCount);
        const nextExp = nextCount >= TERMINAL_LOCK_THRESHOLD
          ? TERMINAL_LOCK_EXPIRES_AT
          : cdSec > 0
            ? now + cdSec * 1000
            : now;
        existing.count = nextCount;
        existing.windowStartedAt = now;
        existing.expiresAt = nextExp;
        currentCount = nextCount;
        currentExpiresAt = nextExp;
        wasReserved = true;
      }
    }

    if (!wasReserved && currentCount >= TERMINAL_LOCK_THRESHOLD && currentExpiresAt >= TERMINAL_LOCK_EXPIRES_AT) {
      return {
        allowed: false,
        statusCode: 429,
        code: 'PASSWORD_LOGIN_LOCKED',
        message: 'Password login is locked after repeated failed attempts. Reset your password or contact support.',
        cooldownCategory: 'account',
        terminalLock: true,
        serverTime,
        riskLevel: 'high',
      };
    }

    if (!wasReserved && currentExpiresAt > now) {
      const retryAfter = Math.max(1, Math.ceil((currentExpiresAt - now) / 1000));
      logAuthSecurityEvent({
        event: 'login_cooldown',
        emailHash,
        ipHash,
        attemptCount: currentCount,
        cooldownCategory: 'account',
      });
      return {
        allowed: false,
        statusCode: 429,
        code: 'LOGIN_COOLDOWN',
        message: `Too many failed login attempts. Please try again in ${retryAfter}s.`,
        cooldownCategory: 'account',
        retryAfterSeconds: retryAfter,
        retryAt: new Date(currentExpiresAt).toISOString(),
        serverTime,
        remainingBeforeNextCooldown: 0,
        riskLevel,
      };
    }

    return {
      allowed: true,
      serverTime,
      riskLevel,
      requiresChallenge,
      reservedAttemptCount: currentCount,
      remainingBeforeNextCooldown: remainingBeforeNextStep(currentCount),
      accountKeys: acctKeys,
    };
  } catch (err: any) {
    logAuthSecurityEvent({ event: 'auth_infra_failure', emailHash, ipHash, reason: err?.message });
    if (isProductionRateLimiting()) {
      return {
        allowed: false,
        statusCode: 503,
        code: 'AUTH_RATE_LIMIT_UNAVAILABLE',
        message: 'Authentication service is temporarily unavailable. Please try again shortly.',
        serverTime,
        riskLevel: 'high',
      };
    }
    return {
      allowed: true,
      serverTime,
      riskLevel: 'low',
      reservedAttemptCount: 1,
      remainingBeforeNextCooldown: 4,
      accountKeys: acctKeys,
    };
  }
}

/**
 * Commits progressive cooldown or terminal lock after an incorrect password verification.
 */
export async function recordFailedLoginOutcome(params: {
  normalizedEmail: string;
  reservedAttemptCount: number;
  rawIp: string;
  installationId?: string;
}): Promise<{
  cooldownSeconds: number;
  terminalLock: boolean;
  retryAt?: string;
  remainingBeforeNextCooldown: number;
}> {
  const now = Date.now();
  const attempts = params.reservedAttemptCount;
  const cooldownSec = cooldownSecondsForAttempts(attempts);
  const terminalLock = attempts >= TERMINAL_LOCK_THRESHOLD;
  const nextExpiresAt = terminalLock
    ? TERMINAL_LOCK_EXPIRES_AT
    : cooldownSec > 0
      ? now + cooldownSec * 1000
      : now;

  const primaryAcctKey = getAccountKeys(params.normalizedEmail)[0]!;
  const emailHash = hashRateLimitIdentifier('login_email', params.normalizedEmail);
  const ipHash = hashRateLimitIdentifier('login_ip', normalizeIpForRateLimit(params.rawIp));

  // Increment network and installation failure-only counters
  await incrementWindowCounter(`rl:login:net1m:${ipHash}`, 60 * 1000, now);
  await incrementWindowCounter(`rl:login:net5m:${ipHash}`, 5 * 60 * 1000, now);
  await trackDistinctAccount(`rl:login:net_accts:${ipHash}`, emailHash, 5 * 60 * 1000, now);
  if (params.installationId) {
    const instHash = hashRateLimitIdentifier('login_inst', params.installationId);
    await incrementWindowCounter(`rl:login:inst5m:${instHash}`, INSTALLATION_POLICY.cooldownWindowMs, now);
    await incrementWindowCounter(`rl:login:inst1h:${instHash}`, INSTALLATION_POLICY.hourlyWindowMs, now);
    await trackDistinctAccount(`rl:login:inst_accts:${instHash}`, emailHash, 5 * 60 * 1000, now);
  }

  if (hasUsableDb()) {
    await db.execute(sql`
      INSERT INTO parent_rate_limits ("key", "count", "window_started_at", "expires_at")
      VALUES (${primaryAcctKey}, ${attempts}, ${now}, ${nextExpiresAt})
      ON CONFLICT ("key") DO UPDATE
      SET
        "count" = GREATEST(parent_rate_limits.count, ${attempts}),
        "expires_at" = ${nextExpiresAt};
    `);
    if (terminalLock) {
      await db
        .update(parentUsers)
        .set({
          passwordLoginLockedAt: new Date(now),
          passwordLoginLockReason: 'CONSECUTIVE_FAILED_LOGINS',
          updatedAt: new Date(now),
        })
        .where(sql`LOWER(${parentUsers.email}) = ${params.normalizedEmail}`);
    }
  } else {
    const slot = memAccountStore.get(primaryAcctKey);
    if (slot) {
      slot.count = Math.max(slot.count, attempts);
      slot.expiresAt = nextExpiresAt;
    } else {
      memAccountStore.set(primaryAcctKey, { count: attempts, windowStartedAt: now, expiresAt: nextExpiresAt });
    }
  }

  logAuthSecurityEvent({
    event: terminalLock ? 'terminal_password_lock' : 'login_failed',
    emailHash,
    ipHash,
    attemptCount: attempts,
    cooldownCategory: 'account',
  });

  return {
    cooldownSeconds: cooldownSec > 0 ? cooldownSec : 0,
    terminalLock,
    ...(cooldownSec > 0 ? { retryAt: new Date(nextExpiresAt).toISOString() } : {}),
    remainingBeforeNextCooldown: remainingBeforeNextStep(attempts),
  };
}

/**
 * Resets consecutive failed-attempt counter on successful password login.
 */
export async function resetLoginFailureCounter(normalizedEmail: string, rawIp?: string): Promise<void> {
  const keys = getAccountKeys(normalizedEmail);
  const emailHash = hashRateLimitIdentifier('login_email', normalizedEmail);
  const ipHash = rawIp ? hashRateLimitIdentifier('login_ip', normalizeIpForRateLimit(rawIp)) : undefined;

  if (hasUsableDb()) {
    for (const k of keys) {
      await db.execute(sql`DELETE FROM parent_rate_limits WHERE "key" = ${k};`);
    }
  } else {
    for (const k of keys) memAccountStore.delete(k);
  }
  logAuthSecurityEvent({ event: 'login_success', emailHash, ipHash });
}

/**
 * Clears terminal password-login lock and failure counters after verified recovery or authorized admin unlock.
 */
export async function clearTerminalPasswordLock(params: {
  normalizedEmail: string;
  actor: 'verified_recovery' | 'admin_support';
  adminId?: string;
  reason?: string;
}): Promise<void> {
  const now = new Date();
  const keys = getAccountKeys(params.normalizedEmail);
  const emailHash = hashRateLimitIdentifier('login_email', params.normalizedEmail);

  if (hasUsableDb()) {
    await db
      .update(parentUsers)
      .set({
        passwordLoginLockedAt: null,
        passwordLoginLockReason: null,
        passwordLoginUnlockedAt: now,
        updatedAt: now,
      })
      .where(sql`LOWER(${parentUsers.email}) = ${params.normalizedEmail}`);
    for (const k of keys) {
      await db.execute(sql`DELETE FROM parent_rate_limits WHERE "key" = ${k};`);
    }
  } else {
    for (const k of keys) memAccountStore.delete(k);
  }

  logAuthSecurityEvent({
    event: params.actor === 'admin_support' ? 'support_unlock' : 'recovery_unlock',
    emailHash,
    adminId: params.adminId,
    reason: params.reason,
  });
}

// ---------------------------------------------------------------------------
// Installation Challenge & Android Keystore ECDSA P-256 Verification (Tasks 3 & 10)
// ---------------------------------------------------------------------------

function signChallengePayload(payloadB64: string): string {
  return crypto
    .createHmac('sha256', getRateLimitHmacKey())
    .update(`challenge_v1:${payloadB64}`)
    .digest('base64url');
}

export async function issueInstallationChallenge(params: {
  installationId: string;
  publicKeyPem: string;
  operation: 'login' | 'recovery';
}): Promise<{ challenge: string; expiresAt: string }> {
  const nonce = crypto.randomBytes(24).toString('hex');
  const expiresAtMs = Date.now() + 2 * 60 * 1000; // 2 minutes single-use
  const pubHash = crypto.createHash('sha256').update(params.publicKeyPem).digest('hex');
  const payloadB64 = Buffer.from(
    JSON.stringify({
      n: nonce,
      i: params.installationId,
      p: pubHash,
      o: params.operation,
      e: expiresAtMs,
    }),
    'utf8',
  ).toString('base64url');
  const sig = signChallengePayload(payloadB64);
  const challenge = `${payloadB64}.${sig}`;
  return { challenge, expiresAt: new Date(expiresAtMs).toISOString() };
}

export async function verifyInstallationEcdsaProof(params: {
  challenge: string;
  signatureBase64: string;
  publicKeyPem: string;
  installationId: string;
  operation: 'login' | 'recovery';
}): Promise<boolean> {
  const parts = params.challenge.split('.');
  if (parts.length !== 2) return false;
  const [payloadB64, providedSig] = parts;
  if (!payloadB64 || !providedSig) return false;

  const expectedSig = signChallengePayload(payloadB64);
  const a = Buffer.from(providedSig, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return false;
  }

  let parsed: { n?: string; i?: string; p?: string; o?: string; e?: number };
  try {
    parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return false;
  }

  const pubHash = crypto.createHash('sha256').update(params.publicKeyPem).digest('hex');
  if (
    !parsed.n ||
    !parsed.e ||
    parsed.e <= Date.now() ||
    parsed.i !== params.installationId ||
    parsed.p !== pubHash ||
    parsed.o !== params.operation
  ) {
    return false;
  }

  // Single-use replay consumption (DB-backed atomic insert across instances, memory fallback in unit tests)
  const replayKey = `rl:challenge_used:${hashRateLimitIdentifier('challenge', parsed.n)}`;
  if (hasUsableDb()) {
    try {
      const inserted = await db.execute(sql`
        INSERT INTO parent_rate_limits ("key", "count", "window_started_at", "expires_at")
        VALUES (${replayKey}, 1, ${Date.now()}, ${parsed.e})
        ON CONFLICT ("key") DO NOTHING
        RETURNING "key";
      `);
      const rows = (inserted as unknown as { rows?: unknown[] }).rows ?? (Array.isArray(inserted) ? inserted : []);
      if (rows.length === 0) {
        return false; // Already consumed
      }
    } catch {
      if (isProductionRateLimiting()) return false;
    }
  } else {
    if (memChallengeStore.has(parsed.n)) return false;
    memChallengeStore.set(parsed.n, {
      pubKeyPem: pubHash,
      operation: params.operation,
      expiresAt: parsed.e,
      used: true,
    });
  }

  try {
    const canonical = `${params.operation}|${params.installationId}|${params.challenge}`;
    const verifier = crypto.createVerify('SHA256');
    verifier.update(canonical);
    verifier.end();
    return verifier.verify(params.publicKeyPem, Buffer.from(params.signatureBase64, 'base64'));
  } catch {
    return false;
  }
}
