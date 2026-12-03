import crypto from 'node:crypto';
import net from 'node:net';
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
export const NONEXISTENT_TERMINAL_RETENTION_MS = 7 * 24 * 60 * 60 * 1000; // 7 days max for nonexistent emails
export const RESERVATION_TTL_MS = 30 * 1000; // 30s bounded in-flight reservation TTL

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

export type ReservationOutcome =
  | 'failed_password'
  | 'succeeded'
  | 'aborted'
  | 'invalid_proof'
  | 'challenge_required'
  | 'overload'
  | 'db_error'
  | 'cancelled'
  | 'internal_error';

export interface LoginAdmissionResult {
  allowed: boolean;
  reservationId?: string;
  resetGeneration?: number;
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
    | 'replayed_installation_proof'
    | 'refresh_token_reuse'
    | 'session_revoked'
    | 'auth_overload'
    | 'auth_infra_failure';
  emailHash?: string;
  ipHash?: string;
  installationHash?: string;
  adminId?: string;
  reason?: string;
  attemptCount?: number;
  cooldownCategory?: CooldownCategory;
}

// Injectable clock for deterministic time-dependent tests
let clockFn: () => number = () => Date.now();
export function setLoginSecurityClockForTest(fn: (() => number) | null): void {
  clockFn = fn ?? (() => Date.now());
}
export function getSecurityNowMs(): number {
  return clockFn();
}

const LOG_RATE_WINDOW_MS = 60_000;
const MAX_LOGS_PER_WINDOW = 200;
let logWindowStart = 0;
let logCountInWindow = 0;

export function logAuthSecurityEvent(evt: AuthSecurityEvent): void {
  const now = Date.now();
  if (now - logWindowStart > LOG_RATE_WINDOW_MS) {
    logWindowStart = now;
    logCountInWindow = 0;
  }
  logCountInWindow += 1;
  if (logCountInWindow > MAX_LOGS_PER_WINDOW && evt.event !== 'support_unlock' && evt.event !== 'recovery_unlock') {
    return; // Bound log volume during volumetric attacks while preserving audit unlocks
  }

  const sanitizedReason = evt.reason ? String(evt.reason).replace(/[\r\n\t]/g, ' ').slice(0, 160) : undefined;
  const payload = {
    type: 'AUTH_SECURITY_EVENT',
    timestamp: new Date(now).toISOString(),
    ...evt,
    ...(sanitizedReason ? { reason: sanitizedReason } : {}),
  };
  if (
    evt.event === 'auth_infra_failure' ||
    evt.event === 'refresh_token_reuse' ||
    evt.event === 'terminal_password_lock' ||
    evt.event === 'auth_overload'
  ) {
    console.warn(JSON.stringify(payload));
  } else {
    console.info(JSON.stringify(payload));
  }
}

/**
 * Expands compressed IPv6 into 8 4-char hex groups and returns canonical /64 prefix.
 * Handles IPv4, IPv4-mapped IPv6 (::ffff:a.b.c.d), compressed/expanded IPv6, and invalid inputs.
 */
export function normalizeIpForRateLimit(rawIp: string): string {
  const trimmed = (rawIp || '').trim().split('%')[0] || '';
  if (!trimmed) return '127.0.0.1';

  if (net.isIPv4(trimmed)) {
    return trimmed;
  }

  if (net.isIPv6(trimmed)) {
    const lower = trimmed.toLowerCase();
    // Handle IPv4-mapped IPv6 ::ffff:a.b.c.d or ::ffff:xxxx:yyyy
    if (lower.startsWith('::ffff:')) {
      const rest = lower.slice(7);
      if (net.isIPv4(rest)) return rest;
    }

    // Expand :: and embedded IPv4 suffix if present
    let ipv6Str = lower;
    const lastColon = ipv6Str.lastIndexOf(':');
    const tail = ipv6Str.slice(lastColon + 1);
    if (net.isIPv4(tail)) {
      const octets = tail.split('.').map((n) => Number(n));
      const h1 = ((octets[0]! << 8) | octets[1]!).toString(16);
      const h2 = ((octets[2]! << 8) | octets[3]!).toString(16);
      ipv6Str = `${ipv6Str.slice(0, lastColon)}:${h1}:${h2}`;
    }

    const halves = ipv6Str.split('::');
    const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
    const right = halves.length > 1 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
    const missing = Math.max(0, 8 - (left.length + right.length));
    const full = [...left, ...Array(missing).fill('0'), ...right].map((g) => g.padStart(4, '0'));
    if (full.length === 8) {
      return `${full.slice(0, 4).join(':')}::/64`;
    }
  }

  return 'invalid-ip';
}

export function cooldownSecondsForAttempts(attempts: number): number {
  if (attempts < 5) return 0;
  if (attempts >= TERMINAL_LOCK_THRESHOLD) return -1;
  return PROGRESSIVE_COOLDOWN_SECONDS[attempts] ?? 1800;
}

export function remainingBeforeNextStep(attempts: number): number {
  if (attempts < 5) return Math.max(0, 5 - attempts);
  return 0;
}

// ---------------------------------------------------------------------------
// In-Memory Test Store (strictly mirrors PostgreSQL state machine semantics)
// ---------------------------------------------------------------------------

interface MemSecurityState {
  emailHmac: string;
  parentId: string | null;
  failedAttempts: number;
  lastFailedAt: number | null;
  blockedUntil: number;
  retentionExpiresAt: number;
  terminalLockedAt: number | null;
  terminalLockReason: string | null;
  stateVersion: number;
  resetGeneration: number;
}

interface MemReservation {
  id: string;
  emailHmac: string;
  resetGeneration: number;
  status: 'pending' | 'failed_password' | 'succeeded' | 'aborted' | 'expired';
  expiresAt: number;
  createdAt: number;
}

interface MemSlot {
  count: number;
  windowStartedAt: number;
  expiresAt: number;
}

const memStates = new Map<string, MemSecurityState>();
const memReservations = new Map<string, MemReservation>();
const memWindowStore = new Map<string, MemSlot>();
const memDistinctStore = new Map<string, Map<string, number>>();
const memChallengeStore = new Map<string, number>();
const memInstPinStore = new Map<string, string>();
let forceInMemoryForTest = false;

export function resetLoginSecurityMemoryForTest(): void {
  forceInMemoryForTest = true;
  memStates.clear();
  memReservations.clear();
  memWindowStore.clear();
  memDistinctStore.clear();
  memChallengeStore.clear();
  memInstPinStore.clear();
}

export function getAccountKeys(normalizedEmail: string): string[] {
  const currentKey = getRateLimitHmacKey();
  const keys = [hashRateLimitIdentifier('login_acct_v2', normalizedEmail, currentKey)];
  const prevKey = getPreviousRateLimitHmacKey();
  if (prevKey && !prevKey.equals(currentKey)) {
    keys.push(hashRateLimitIdentifier('login_acct_v2', normalizedEmail, prevKey));
  }
  return Array.from(new Set(keys));
}

function emailHmacInSql(keys: string[]) {
  return sql`email_hmac IN (${sql.join(keys.map((k) => sql`${k}`), sql`, `)})`;
}

function hasUsableDb(): boolean {
  if (forceInMemoryForTest) {
    return false;
  }
  if (process.env.NODE_ENV === 'test' && !process.env.AUTH001_TEST_DATABASE_NAME) {
    return false;
  }
  return Boolean(db && typeof (db as any).execute === 'function');
}

async function incrementWindowCounter(
  key: string,
  windowMs: number,
  now: number,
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

async function trackDistinctAccount(bucketKey: string, acctTag: string, windowMs: number, now: number): Promise<number> {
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
  let map = memDistinctStore.get(bucketKey);
  if (!map) {
    map = new Map();
    memDistinctStore.set(bucketKey, map);
  }
  // Expire stale entries in memory identically to PG expires_at
  for (const [tag, exp] of map.entries()) {
    if (exp <= now) map.delete(tag);
  }
  map.set(acctTag, now + windowMs);
  return map.size;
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
  const map = memDistinctStore.get(bucketKey);
  if (!map) return 0;
  for (const [tag, exp] of map.entries()) {
    if (exp <= now) map.delete(tag);
  }
  return map.size;
}

// ---------------------------------------------------------------------------
// 1. Incoming Request Admission & Reservation (never increments failed_attempts)
// ---------------------------------------------------------------------------

export async function admitLoginAttempt(params: {
  normalizedEmail: string;
  rawIp: string;
  installationId?: string;
}): Promise<LoginAdmissionResult> {
  const now = getSecurityNowMs();
  const serverTime = new Date(now).toISOString();
  const acctKeys = getAccountKeys(params.normalizedEmail);
  const primaryKey = acctKeys[0]!;
  const netIp = normalizeIpForRateLimit(params.rawIp);
  const ipHash = hashRateLimitIdentifier('login_ip', netIp);
  const emailLogHash = hashRateLimitIdentifier('login_email', params.normalizedEmail);
  const instHash = params.installationId ? hashRateLimitIdentifier('login_inst', params.installationId) : undefined;

  try {
    // A. Network CGNAT-safe read-only risk & adaptive throttling check
    let riskLevel: 'low' | 'elevated' | 'high' = 'low';
    let requiresChallenge = false;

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

    const net1Min = await readWindowCounter(`rl:login:net1m:${ipHash}`, now);
    if (net1Min.count >= NETWORK_CGNAT_POLICY.perMinRiskThreshold) {
      riskLevel = 'elevated';
    }
    const netDistinct = await readDistinctAccountCount(`rl:login:net_accts:${ipHash}`, now);
    if (netDistinct >= NETWORK_CGNAT_POLICY.distinctAccounts5MinThreshold) {
      riskLevel = 'high';
      requiresChallenge = true;
    }

    // B. Installation read-only check (independent of shared public IP)
    if (instHash) {
      const inst5m = await readWindowCounter(`rl:login:inst5m:${instHash}`, now);
      if (inst5m.count >= INSTALLATION_POLICY.cooldownAttempts) {
        const retryAfter = Math.max(1, Math.ceil((inst5m.expiresAt - now) / 1000));
        logAuthSecurityEvent({
          event: 'suspicious_installation',
          installationHash: instHash,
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

    // C. Authoritative Account State + Bounded In-Flight Reservation
    const reservationId = crypto.randomUUID();
    const resExpiresAt = now + RESERVATION_TTL_MS;

    if (hasUsableDb()) {
      const result = await db.transaction(async (tx) => {
        // Check durable users.password_login_locked_at
        const [lockedUser] = await tx
          .select({
            id: parentUsers.id,
            passwordLoginLockedAt: parentUsers.passwordLoginLockedAt,
          })
          .from(parentUsers)
          .where(sql`LOWER(${parentUsers.email}) = ${params.normalizedEmail}`)
          .limit(1);

        if (lockedUser?.passwordLoginLockedAt) {
          return { kind: 'terminal_lock' as const };
        }

        // Ensure primary state row exists; migrate any previous-key state seamlessly (Task 17)
        await tx.execute(sql`
          INSERT INTO parent_login_security_states (
            email_hmac, parent_id, failed_attempts, blocked_until, retention_expires_at, state_version, reset_generation
          )
          VALUES (${primaryKey}, ${lockedUser?.id ?? null}, 0, 0, 0, 1, 1)
          ON CONFLICT (email_hmac) DO NOTHING;
        `);

        // Lock all key variants (current + previous) in consistent order to prevent key-rotation bypass
        const sortedKeys = [...acctKeys].sort();
        const stateRes = await tx.execute<{
          email_hmac: string;
          failed_attempts: number;
          last_failed_at: string | number | null;
          blocked_until: string | number;
          retention_expires_at: string | number;
          terminal_locked_at: string | number | null;
          reset_generation: string | number;
        }>(sql`
          SELECT email_hmac, failed_attempts, last_failed_at, blocked_until, retention_expires_at,
                 terminal_locked_at, reset_generation
          FROM parent_login_security_states
          WHERE ${emailHmacInSql(sortedKeys)}
          ORDER BY email_hmac ASC
          FOR UPDATE;
        `);
        const rows = (stateRes as any).rows ?? stateRes;
        let failedAttempts = 0;
        let blockedUntil = 0;
        let terminalLockedAt: number | null = null;
        let resetGeneration = 1;

        for (const r of rows) {
          const rTerm = r.terminal_locked_at != null ? Number(r.terminal_locked_at) : null;
          if (rTerm != null) terminalLockedAt = Math.max(terminalLockedAt ?? 0, rTerm);
          const rBlocked = Number(r.blocked_until || 0);
          if (rBlocked > blockedUntil) blockedUntil = rBlocked;
          const rLast = r.last_failed_at != null ? Number(r.last_failed_at) : null;
          const rRet = Number(r.retention_expires_at || 0);
          const isDecayed = rTerm == null && rRet > 0 && rRet <= now && (rLast == null || now - rLast >= FAILURE_DECAY_MS);
          if (!isDecayed) {
            failedAttempts = Math.max(failedAttempts, Number(r.failed_attempts || 0));
          }
          resetGeneration = Math.max(resetGeneration, Number(r.reset_generation || 1));
        }

        if (terminalLockedAt != null) {
          return { kind: 'terminal_lock' as const };
        }
        if (blockedUntil > now) {
          return { kind: 'cooldown' as const, blockedUntil };
        }

        // Count active pending non-expired reservations across keys
        const pendingRes = await tx.execute<{ cnt: number }>(sql`
          SELECT count(*)::int AS cnt
          FROM parent_login_reservations
          WHERE ${emailHmacInSql(sortedKeys)}
            AND status = 'pending'
            AND expires_at > ${now};
        `);
        const pendingRow = (pendingRes as any).rows ? (pendingRes as any).rows[0] : (pendingRes as any)[0];
        const pendingCount = Number(pendingRow?.cnt || 0);
        const budget = failedAttempts < 5 ? Math.max(1, 5 - failedAttempts) : 1;

        if (pendingCount >= budget) {
          return { kind: 'budget_exceeded' as const };
        }

        await tx.execute(sql`
          INSERT INTO parent_login_reservations (id, email_hmac, reset_generation, status, expires_at, created_at)
          VALUES (${reservationId}, ${primaryKey}, ${resetGeneration}, 'pending', ${resExpiresAt}, ${now});
        `);

        return {
          kind: 'admitted' as const,
          failedAttempts,
          resetGeneration,
        };
      });

      if (result.kind === 'terminal_lock') {
        return {
          allowed: false,
          statusCode: 429,
          code: 'PASSWORD_LOGIN_LOCKED',
          message:
            'Password login is locked after repeated failed attempts. Reset your password or contact support.',
          cooldownCategory: 'account',
          terminalLock: true,
          serverTime,
          riskLevel: 'high',
        };
      }
      if (result.kind === 'cooldown') {
        const retryAfter = Math.max(1, Math.ceil((result.blockedUntil - now) / 1000));
        logAuthSecurityEvent({
          event: 'login_cooldown',
          emailHash: emailLogHash,
          ipHash,
          cooldownCategory: 'account',
        });
        return {
          allowed: false,
          statusCode: 429,
          code: 'LOGIN_COOLDOWN',
          message: `Too many failed login attempts. Please try again in ${retryAfter}s.`,
          cooldownCategory: 'account',
          retryAfterSeconds: retryAfter,
          retryAt: new Date(result.blockedUntil).toISOString(),
          serverTime,
          remainingBeforeNextCooldown: 0,
          riskLevel,
        };
      }
      if (result.kind === 'budget_exceeded') {
        return {
          allowed: false,
          statusCode: 429,
          code: 'LOGIN_COOLDOWN_ACTIVE',
          message: 'Too many concurrent sign-in attempts. Please wait a moment and try again.',
          cooldownCategory: 'account',
          retryAfterSeconds: 5,
          retryAt: new Date(now + 5000).toISOString(),
          serverTime,
          remainingBeforeNextCooldown: 0,
          riskLevel,
        };
      }

      return {
        allowed: true,
        reservationId,
        resetGeneration: result.resetGeneration,
        serverTime,
        riskLevel,
        requiresChallenge,
        remainingBeforeNextCooldown: remainingBeforeNextStep(result.failedAttempts),
      };
    }

    // In-memory path (unit tests without DB)
    if (isProductionRateLimiting()) {
      throw new Error('Authoritative PostgreSQL login-security store unavailable');
    }

    let state = memStates.get(primaryKey);
    if (!state) {
      // Check previous keys for HMAC key continuity
      for (const k of acctKeys) {
        const prev = memStates.get(k);
        if (prev) {
          state = { ...prev, emailHmac: primaryKey };
          memStates.set(primaryKey, state);
          break;
        }
      }
    }
    if (!state) {
      state = {
        emailHmac: primaryKey,
        parentId: null,
        failedAttempts: 0,
        lastFailedAt: null,
        blockedUntil: 0,
        retentionExpiresAt: 0,
        terminalLockedAt: null,
        terminalLockReason: null,
        stateVersion: 1,
        resetGeneration: 1,
      };
      memStates.set(primaryKey, state);
    }

    // Apply 24h decay for non-terminal counts
    if (
      state.terminalLockedAt == null &&
      state.retentionExpiresAt > 0 &&
      state.retentionExpiresAt <= now &&
      (state.lastFailedAt == null || now - state.lastFailedAt >= FAILURE_DECAY_MS)
    ) {
      state.failedAttempts = 0;
      state.blockedUntil = 0;
      state.retentionExpiresAt = 0;
    }

    if (state.terminalLockedAt != null) {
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

    if (state.blockedUntil > now) {
      const retryAfter = Math.max(1, Math.ceil((state.blockedUntil - now) / 1000));
      logAuthSecurityEvent({
        event: 'login_cooldown',
        emailHash: emailLogHash,
        ipHash,
        attemptCount: state.failedAttempts,
        cooldownCategory: 'account',
      });
      return {
        allowed: false,
        statusCode: 429,
        code: 'LOGIN_COOLDOWN',
        message: `Too many failed login attempts. Please try again in ${retryAfter}s.`,
        cooldownCategory: 'account',
        retryAfterSeconds: retryAfter,
        retryAt: new Date(state.blockedUntil).toISOString(),
        serverTime,
        remainingBeforeNextCooldown: 0,
        riskLevel,
      };
    }

    let pendingCount = 0;
    for (const r of memReservations.values()) {
      if (acctKeys.includes(r.emailHmac) && r.status === 'pending' && r.expiresAt > now) {
        pendingCount += 1;
      }
    }
    const budget = state.failedAttempts < 5 ? Math.max(1, 5 - state.failedAttempts) : 1;
    if (pendingCount >= budget) {
      return {
        allowed: false,
        statusCode: 429,
        code: 'LOGIN_COOLDOWN_ACTIVE',
        message: 'Too many concurrent sign-in attempts. Please wait a moment and try again.',
        cooldownCategory: 'account',
        retryAfterSeconds: 5,
        retryAt: new Date(now + 5000).toISOString(),
        serverTime,
        remainingBeforeNextCooldown: 0,
        riskLevel,
      };
    }

    memReservations.set(reservationId, {
      id: reservationId,
      emailHmac: primaryKey,
      resetGeneration: state.resetGeneration,
      status: 'pending',
      expiresAt: resExpiresAt,
      createdAt: now,
    });

    return {
      allowed: true,
      reservationId,
      resetGeneration: state.resetGeneration,
      serverTime,
      riskLevel,
      requiresChallenge,
      remainingBeforeNextCooldown: remainingBeforeNextStep(state.failedAttempts),
    };
  } catch (err: any) {
    logAuthSecurityEvent({ event: 'auth_infra_failure', emailHash: emailLogHash, ipHash, reason: err?.message });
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
      allowed: false,
      statusCode: 503,
      code: 'AUTH_RATE_LIMIT_UNAVAILABLE',
      message: 'Authentication service is temporarily unavailable. Please try again shortly.',
      serverTime,
      riskLevel: 'high',
    };
  }
}

// ---------------------------------------------------------------------------
// 2. Idempotent Reservation Completion (Out-of-Order & Generation Safe)
// ---------------------------------------------------------------------------

export async function completeLoginReservation(params: {
  reservationId?: string;
  normalizedEmail: string;
  outcome: ReservationOutcome;
  rawIp: string;
  installationId?: string;
  parentId?: string | null;
}): Promise<{
  cooldownSeconds: number;
  terminalLock: boolean;
  retryAt?: string;
  remainingBeforeNextCooldown: number;
}> {
  const now = getSecurityNowMs();
  const acctKeys = getAccountKeys(params.normalizedEmail);
  const primaryKey = acctKeys[0]!;
  const emailLogHash = hashRateLimitIdentifier('login_email', params.normalizedEmail);
  const ipHash = hashRateLimitIdentifier('login_ip', normalizeIpForRateLimit(params.rawIp));
  const instHash = params.installationId ? hashRateLimitIdentifier('login_inst', params.installationId) : undefined;

  const isConfirmedFailure = params.outcome === 'failed_password';
  const isSuccess = params.outcome === 'succeeded';
  const finalStatus = isConfirmedFailure ? 'failed_password' : isSuccess ? 'succeeded' : 'aborted';

  // Record network/installation abuse metrics ONLY on confirmed failed password or invalid proof
  if (isConfirmedFailure) {
    await incrementWindowCounter(`rl:login:net1m:${ipHash}`, 60 * 1000, now);
    await incrementWindowCounter(`rl:login:net5m:${ipHash}`, 5 * 60 * 1000, now);
    await trackDistinctAccount(`rl:login:net_accts:${ipHash}`, emailLogHash, 5 * 60 * 1000, now);
    if (instHash) {
      await incrementWindowCounter(`rl:login:inst5m:${instHash}`, INSTALLATION_POLICY.cooldownWindowMs, now);
      await incrementWindowCounter(`rl:login:inst1h:${instHash}`, INSTALLATION_POLICY.hourlyWindowMs, now);
      await trackDistinctAccount(`rl:login:inst_accts:${instHash}`, emailLogHash, 5 * 60 * 1000, now);
    }
  }

  if (!isConfirmedFailure && !isSuccess) {
    // Non-password outcomes (overload, invalid proof, db error, cancelled, etc.) NEVER touch account failure state
    if (params.reservationId) {
      if (hasUsableDb()) {
        await db.execute(sql`
          UPDATE parent_login_reservations
          SET status = ${finalStatus}
          WHERE id = ${params.reservationId} AND status = 'pending';
        `);
      } else {
        const res = memReservations.get(params.reservationId);
        if (res && res.status === 'pending') res.status = 'aborted';
      }
    }
    return { cooldownSeconds: 0, terminalLock: false, remainingBeforeNextCooldown: 0 };
  }

  if (hasUsableDb()) {
    return db.transaction(async (tx) => {
      let reservationResetGen: number | null = null;
      if (params.reservationId) {
        const resUpdate = await tx.execute<{ email_hmac: string; reset_generation: string | number }>(sql`
          UPDATE parent_login_reservations
          SET status = ${finalStatus}
          WHERE id = ${params.reservationId} AND status = 'pending'
          RETURNING email_hmac, reset_generation;
        `);
        const row = (resUpdate as any).rows ? (resUpdate as any).rows[0] : (resUpdate as any)[0];
        if (!row) {
          // Already finalized (idempotent)
          return { cooldownSeconds: 0, terminalLock: false, remainingBeforeNextCooldown: 0 };
        }
        reservationResetGen = Number(row.reset_generation);
      }

      const sortedKeys = [...acctKeys].sort();
      const stateRes = await tx.execute<{
        email_hmac: string;
        parent_id: string | null;
        failed_attempts: number;
        last_failed_at: string | number | null;
        blocked_until: string | number;
        retention_expires_at: string | number;
        terminal_locked_at: string | number | null;
        state_version: string | number;
        reset_generation: string | number;
      }>(sql`
        SELECT email_hmac, parent_id, failed_attempts, last_failed_at, blocked_until,
               retention_expires_at, terminal_locked_at, state_version, reset_generation
        FROM parent_login_security_states
        WHERE ${emailHmacInSql(sortedKeys)}
        ORDER BY email_hmac ASC
        FOR UPDATE;
      `);
      const rows = (stateRes as any).rows ?? stateRes;
      const primaryRow = rows.find((r: any) => r.email_hmac === primaryKey) ?? rows[0];
      const currentResetGen = primaryRow ? Number(primaryRow.reset_generation) : 1;

      if (isSuccess) {
        await tx.execute(sql`
          UPDATE parent_login_security_states
          SET failed_attempts = 0,
              last_failed_at = NULL,
              blocked_until = 0,
              retention_expires_at = 0,
              terminal_locked_at = NULL,
              terminal_lock_reason = NULL,
              state_version = state_version + 1,
              reset_generation = reset_generation + 1,
              updated_at = NOW()
          WHERE ${emailHmacInSql(sortedKeys)};
        `);
        // Invalidate any other in-flight reservations
        await tx.execute(sql`
          UPDATE parent_login_reservations
          SET status = 'aborted'
          WHERE ${emailHmacInSql(sortedKeys)} AND status = 'pending';
        `);
        return { cooldownSeconds: 0, terminalLock: false, remainingBeforeNextCooldown: 5 };
      }

      // Confirmed incorrect password:
      // 1. Stale generation check: if login succeeded or unlocked since reservation started, ignore stale failure
      if (reservationResetGen !== null && reservationResetGen !== currentResetGen) {
        return { cooldownSeconds: 0, terminalLock: false, remainingBeforeNextCooldown: 5 };
      }

      const existingTerm = primaryRow?.terminal_locked_at != null ? Number(primaryRow.terminal_locked_at) : null;
      if (existingTerm != null) {
        // Never overwrite an existing terminal lock
        return { cooldownSeconds: 0, terminalLock: true, remainingBeforeNextCooldown: 0 };
      }

      const lastFailed = primaryRow?.last_failed_at != null ? Number(primaryRow.last_failed_at) : null;
      const retExp = Number(primaryRow?.retention_expires_at || 0);
      const decayed = retExp > 0 && retExp <= now && (lastFailed == null || now - lastFailed >= FAILURE_DECAY_MS);
      const baseAttempts = decayed ? 0 : Number(primaryRow?.failed_attempts || 0);
      const nextAttempts = baseAttempts + 1;
      const cooldownSec = cooldownSecondsForAttempts(nextAttempts);
      const terminalLock = nextAttempts >= TERMINAL_LOCK_THRESHOLD;
      const candidateBlockedUntil = cooldownSec > 0 ? now + cooldownSec * 1000 : 0;
      const existingBlocked = Number(primaryRow?.blocked_until || 0);
      // Never allow an older concurrent request to shorten a newer active cooldown
      const nextBlockedUntil = Math.max(existingBlocked, candidateBlockedUntil);
      const nextRetention = terminalLock
        ? params.parentId
          ? 0
          : now + NONEXISTENT_TERMINAL_RETENTION_MS
        : now + FAILURE_DECAY_MS;

      await tx.execute(sql`
        INSERT INTO parent_login_security_states (
          email_hmac, parent_id, failed_attempts, last_failed_at, blocked_until,
          retention_expires_at, terminal_locked_at, terminal_lock_reason, state_version, reset_generation, updated_at
        )
        VALUES (
          ${primaryKey}, ${params.parentId ?? null}, ${nextAttempts}, ${now}, ${nextBlockedUntil},
          ${nextRetention}, ${terminalLock ? now : null}, ${terminalLock ? 'CONSECUTIVE_FAILED_LOGINS' : null},
          1, ${currentResetGen}, NOW()
        )
        ON CONFLICT (email_hmac) DO UPDATE
        SET parent_id = COALESCE(parent_login_security_states.parent_id, EXCLUDED.parent_id),
            failed_attempts = ${nextAttempts},
            last_failed_at = ${now},
            blocked_until = GREATEST(parent_login_security_states.blocked_until, ${nextBlockedUntil}),
            retention_expires_at = ${nextRetention},
            terminal_locked_at = COALESCE(parent_login_security_states.terminal_locked_at, ${terminalLock ? now : null}),
            terminal_lock_reason = COALESCE(parent_login_security_states.terminal_lock_reason, ${terminalLock ? 'CONSECUTIVE_FAILED_LOGINS' : null}),
            state_version = parent_login_security_states.state_version + 1,
            updated_at = NOW();
      `);

      if (terminalLock && params.parentId) {
        await tx
          .update(parentUsers)
          .set({
            passwordLoginLockedAt: new Date(now),
            passwordLoginLockReason: 'CONSECUTIVE_FAILED_LOGINS',
            updatedAt: new Date(now),
          })
          .where(sql`LOWER(${parentUsers.email}) = ${params.normalizedEmail}`);
      }

      logAuthSecurityEvent({
        event: terminalLock ? 'terminal_password_lock' : 'login_failed',
        emailHash: emailLogHash,
        ipHash,
        attemptCount: nextAttempts,
        cooldownCategory: 'account',
      });

      const effectiveCooldown = nextBlockedUntil > now ? Math.ceil((nextBlockedUntil - now) / 1000) : 0;
      return {
        cooldownSeconds: effectiveCooldown,
        terminalLock,
        ...(effectiveCooldown > 0 ? { retryAt: new Date(nextBlockedUntil).toISOString() } : {}),
        remainingBeforeNextCooldown: remainingBeforeNextStep(nextAttempts),
      };
    });
  }

  // In-memory path
  if (params.reservationId) {
    const res = memReservations.get(params.reservationId);
    if (!res || res.status !== 'pending') {
      return { cooldownSeconds: 0, terminalLock: false, remainingBeforeNextCooldown: 0 };
    }
    res.status = isSuccess ? 'succeeded' : 'failed_password';
    const state = memStates.get(primaryKey);
    if (isSuccess) {
      if (state) {
        state.failedAttempts = 0;
        state.lastFailedAt = null;
        state.blockedUntil = 0;
        state.retentionExpiresAt = 0;
        state.terminalLockedAt = null;
        state.terminalLockReason = null;
        state.stateVersion += 1;
        state.resetGeneration += 1;
      }
      for (const r of memReservations.values()) {
        if (acctKeys.includes(r.emailHmac) && r.status === 'pending') r.status = 'aborted';
      }
      return { cooldownSeconds: 0, terminalLock: false, remainingBeforeNextCooldown: 5 };
    }
    if (state && res.resetGeneration !== state.resetGeneration) {
      return { cooldownSeconds: 0, terminalLock: false, remainingBeforeNextCooldown: 5 };
    }
  }

  let state = memStates.get(primaryKey);
  if (!state) {
    state = {
      emailHmac: primaryKey,
      parentId: params.parentId ?? null,
      failedAttempts: 0,
      lastFailedAt: null,
      blockedUntil: 0,
      retentionExpiresAt: 0,
      terminalLockedAt: null,
      terminalLockReason: null,
      stateVersion: 1,
      resetGeneration: 1,
    };
    memStates.set(primaryKey, state);
  }

  if (isSuccess) {
    state.failedAttempts = 0;
    state.lastFailedAt = null;
    state.blockedUntil = 0;
    state.retentionExpiresAt = 0;
    state.terminalLockedAt = null;
    state.terminalLockReason = null;
    state.stateVersion += 1;
    state.resetGeneration += 1;
    return { cooldownSeconds: 0, terminalLock: false, remainingBeforeNextCooldown: 5 };
  }

  if (state.terminalLockedAt != null) {
    return { cooldownSeconds: 0, terminalLock: true, remainingBeforeNextCooldown: 0 };
  }

  const decayed =
    state.retentionExpiresAt > 0 &&
    state.retentionExpiresAt <= now &&
    (state.lastFailedAt == null || now - state.lastFailedAt >= FAILURE_DECAY_MS);
  const baseAttempts = decayed ? 0 : state.failedAttempts;
  const nextAttempts = baseAttempts + 1;
  const cooldownSec = cooldownSecondsForAttempts(nextAttempts);
  const terminalLock = nextAttempts >= TERMINAL_LOCK_THRESHOLD;
  const candidateBlocked = cooldownSec > 0 ? now + cooldownSec * 1000 : 0;

  state.failedAttempts = nextAttempts;
  state.lastFailedAt = now;
  state.blockedUntil = Math.max(state.blockedUntil, candidateBlocked);
  state.retentionExpiresAt = terminalLock
    ? params.parentId
      ? 0
      : now + NONEXISTENT_TERMINAL_RETENTION_MS
    : now + FAILURE_DECAY_MS;
  if (terminalLock) {
    state.terminalLockedAt = now;
    state.terminalLockReason = 'CONSECUTIVE_FAILED_LOGINS';
  }
  state.stateVersion += 1;

  logAuthSecurityEvent({
    event: terminalLock ? 'terminal_password_lock' : 'login_failed',
    emailHash: emailLogHash,
    ipHash,
    attemptCount: nextAttempts,
    cooldownCategory: 'account',
  });

  const effectiveCooldown = state.blockedUntil > now ? Math.ceil((state.blockedUntil - now) / 1000) : 0;
  return {
    cooldownSeconds: effectiveCooldown,
    terminalLock,
    ...(effectiveCooldown > 0 ? { retryAt: new Date(state.blockedUntil).toISOString() } : {}),
    remainingBeforeNextCooldown: remainingBeforeNextStep(nextAttempts),
  };
}

// ---------------------------------------------------------------------------
// 3. Atomic Recovery & Support Unlock (transactional, invalidates stale reservations)
// ---------------------------------------------------------------------------

export async function clearTerminalPasswordLockInTx(
  tx: any,
  params: {
    normalizedEmail: string;
    actor: 'verified_recovery' | 'admin_support';
    adminId?: string;
    reason?: string;
  },
): Promise<void> {
  const now = getSecurityNowMs();
  const acctKeys = getAccountKeys(params.normalizedEmail);
  const emailLogHash = hashRateLimitIdentifier('login_email', params.normalizedEmail);

  await tx
    .update(parentUsers)
    .set({
      passwordLoginLockedAt: null,
      passwordLoginLockReason: null,
      passwordLoginUnlockedAt: new Date(now),
      updatedAt: new Date(now),
    })
    .where(sql`LOWER(${parentUsers.email}) = ${params.normalizedEmail}`);

  await tx.execute(sql`
    UPDATE parent_login_security_states
    SET failed_attempts = 0,
        last_failed_at = NULL,
        blocked_until = 0,
        retention_expires_at = 0,
        terminal_locked_at = NULL,
        terminal_lock_reason = NULL,
        state_version = state_version + 1,
        reset_generation = reset_generation + 1,
        updated_at = NOW()
    WHERE ${emailHmacInSql(acctKeys)};
  `);

  await tx.execute(sql`
    UPDATE parent_login_reservations
    SET status = 'aborted'
    WHERE ${emailHmacInSql(acctKeys)} AND status = 'pending';
  `);

  logAuthSecurityEvent({
    event: params.actor === 'admin_support' ? 'support_unlock' : 'recovery_unlock',
    emailHash: emailLogHash,
    adminId: params.adminId,
    reason: params.reason,
  });
}

export async function clearTerminalPasswordLock(params: {
  normalizedEmail: string;
  actor: 'verified_recovery' | 'admin_support';
  adminId?: string;
  reason?: string;
}): Promise<void> {
  if (hasUsableDb()) {
    await db.transaction(async (tx) => {
      await clearTerminalPasswordLockInTx(tx, params);
    });
    return;
  }

  const acctKeys = getAccountKeys(params.normalizedEmail);
  for (const k of acctKeys) {
    const s = memStates.get(k);
    if (s) {
      s.failedAttempts = 0;
      s.lastFailedAt = null;
      s.blockedUntil = 0;
      s.retentionExpiresAt = 0;
      s.terminalLockedAt = null;
      s.terminalLockReason = null;
      s.stateVersion += 1;
      s.resetGeneration += 1;
    }
  }
  for (const r of memReservations.values()) {
    if (acctKeys.includes(r.emailHmac) && r.status === 'pending') r.status = 'aborted';
  }
  logAuthSecurityEvent({
    event: params.actor === 'admin_support' ? 'support_unlock' : 'recovery_unlock',
    emailHash: hashRateLimitIdentifier('login_email', params.normalizedEmail),
    adminId: params.adminId,
    reason: params.reason,
  });
}

// ---------------------------------------------------------------------------
// 4. Installation Challenge & Strict ECDSA P-256 Proof Verification (Task 8)
// ---------------------------------------------------------------------------

function signChallengePayload(payloadB64: string): string {
  return crypto
    .createHmac('sha256', getRateLimitHmacKey())
    .update(`challenge_v2:${payloadB64}`)
    .digest('base64url');
}

function validateEcP256PublicKey(publicKeyPem: string): crypto.KeyObject | null {
  if (!publicKeyPem || publicKeyPem.length > 2048) return null;
  try {
    const keyObj = crypto.createPublicKey(publicKeyPem);
    if (keyObj.asymmetricKeyType !== 'ec') return null;
    if (keyObj.asymmetricKeyDetails?.namedCurve !== 'prime256v1') return null;
    return keyObj;
  } catch {
    return null;
  }
}

export async function issueInstallationChallenge(params: {
  installationId: string;
  publicKeyPem: string;
  operation: 'login' | 'recovery';
}): Promise<{ challenge: string; expiresAt: string } | null> {
  const keyObj = validateEcP256PublicKey(params.publicKeyPem);
  if (!keyObj) return null;

  const now = getSecurityNowMs();
  const nonce = crypto.randomBytes(24).toString('hex');
  const expiresAtMs = now + 2 * 60 * 1000;
  const pubHash = crypto.createHash('sha256').update(params.publicKeyPem.trim()).digest('hex');

  // Enforce per-installation public-key pinning before issuing a new challenge
  const instHash = hashRateLimitIdentifier('login_inst', params.installationId);
  const pinKey = `rl:inst_pin:${instHash}`;
  if (hasUsableDb()) {
    try {
      const existingPin = await db.execute<{ window_started_at: string | number }>(sql`
        SELECT window_started_at FROM parent_rate_limits WHERE "key" = ${pinKey} LIMIT 1;
      `);
      const pinRow = (existingPin as any).rows ? (existingPin as any).rows[0] : (existingPin as any)[0];
      const expectedPinTag = parseInt(pubHash.slice(0, 12), 16);
      if (pinRow && Number(pinRow.window_started_at) !== expectedPinTag) {
        logAuthSecurityEvent({ event: 'invalid_installation_proof', installationHash: instHash, reason: 'pub_key_mismatch' });
        return null;
      }
    } catch {
      if (isProductionRateLimiting()) return null;
    }
  } else {
    const pinned = memInstPinStore.get(instHash);
    if (pinned && pinned !== pubHash) {
      logAuthSecurityEvent({ event: 'invalid_installation_proof', installationHash: instHash, reason: 'pub_key_mismatch' });
      return null;
    }
  }

  const payloadB64 = Buffer.from(
    JSON.stringify({ n: nonce, i: params.installationId, p: pubHash, o: params.operation, e: expiresAtMs }),
    'utf8',
  ).toString('base64url');
  const sig = signChallengePayload(payloadB64);
  return { challenge: `${payloadB64}.${sig}`, expiresAt: new Date(expiresAtMs).toISOString() };
}

export async function verifyInstallationEcdsaProof(params: {
  challenge: string;
  signatureBase64: string;
  publicKeyPem: string;
  installationId: string;
  operation: 'login' | 'recovery';
}): Promise<boolean> {
  if (!params.challenge || params.challenge.length > 1024) return false;
  if (!params.signatureBase64 || params.signatureBase64.length > 512) return false;

  const keyObj = validateEcP256PublicKey(params.publicKeyPem);
  if (!keyObj) return false;

  const parts = params.challenge.split('.');
  if (parts.length !== 2) return false;
  const [payloadB64, providedSig] = parts;
  if (!payloadB64 || !providedSig) return false;

  const expectedSig = signChallengePayload(payloadB64);
  const a = Buffer.from(providedSig, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;

  let parsed: { n?: string; i?: string; p?: string; o?: string; e?: number };
  try {
    parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return false;
  }

  const now = getSecurityNowMs();
  const pubHash = crypto.createHash('sha256').update(params.publicKeyPem.trim()).digest('hex');
  if (
    !parsed.n ||
    !parsed.e ||
    parsed.e <= now ||
    parsed.i !== params.installationId ||
    parsed.p !== pubHash ||
    parsed.o !== params.operation
  ) {
    return false;
  }

  // Prevent arbitrary public key substitution for an already-pinned installationId
  const instHash = hashRateLimitIdentifier('login_inst', params.installationId);
  const pinKey = `rl:inst_pin:${instHash}`;
  if (hasUsableDb()) {
    try {
      const existingPin = await db.execute<{ count: number; window_started_at: string | number }>(sql`
        SELECT count, window_started_at FROM parent_rate_limits WHERE "key" = ${pinKey} LIMIT 1;
      `);
      const pinRow = (existingPin as any).rows ? (existingPin as any).rows[0] : (existingPin as any)[0];
      const expectedPinTag = parseInt(pubHash.slice(0, 12), 16);
      if (pinRow) {
        if (Number(pinRow.window_started_at) !== expectedPinTag) {
          logAuthSecurityEvent({ event: 'invalid_installation_proof', installationHash: instHash, reason: 'pub_key_mismatch' });
          return false;
        }
      } else {
        await db.execute(sql`
          INSERT INTO parent_rate_limits ("key", "count", "window_started_at", "expires_at")
          VALUES (${pinKey}, 1, ${expectedPinTag}, ${now + 365 * 24 * 60 * 60 * 1000})
          ON CONFLICT ("key") DO NOTHING;
        `);
      }
    } catch {
      if (isProductionRateLimiting()) return false;
    }
  } else {
    const pinned = memInstPinStore.get(instHash);
    if (pinned && pinned !== pubHash) {
      logAuthSecurityEvent({ event: 'invalid_installation_proof', installationHash: instHash, reason: 'pub_key_mismatch' });
      return false;
    }
    memInstPinStore.set(instHash, pubHash);
  }

  // Single-use atomic replay consumption
  const replayKey = `rl:challenge_used:${hashRateLimitIdentifier('challenge', parsed.n)}`;
  if (hasUsableDb()) {
    try {
      const inserted = await db.execute(sql`
        INSERT INTO parent_rate_limits ("key", "count", "window_started_at", "expires_at")
        VALUES (${replayKey}, 1, ${now}, ${parsed.e})
        ON CONFLICT ("key") DO NOTHING
        RETURNING "key";
      `);
      const rows = (inserted as any).rows ?? (Array.isArray(inserted) ? inserted : []);
      if (rows.length === 0) {
        logAuthSecurityEvent({ event: 'replayed_installation_proof', installationHash: instHash });
        return false;
      }
    } catch {
      if (isProductionRateLimiting()) return false;
    }
  } else {
    if (memChallengeStore.has(parsed.n)) {
      logAuthSecurityEvent({ event: 'replayed_installation_proof', installationHash: instHash });
      return false;
    }
    memChallengeStore.set(parsed.n, parsed.e);
  }

  try {
    const canonical = `${params.operation}|${params.installationId}|${params.challenge}`;
    const verifier = crypto.createVerify('SHA256');
    verifier.update(canonical);
    verifier.end();
    return verifier.verify(keyObj, Buffer.from(params.signatureBase64, 'base64'));
  } catch {
    return false;
  }
}
