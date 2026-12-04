import crypto from 'node:crypto';
import net from 'node:net';
import { sql } from 'drizzle-orm';
import { db } from '../db';
import { parentRefreshTokens, parentUsers } from '../db/schema/parental-control';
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
function parseBoundedPositiveInt(raw: string | undefined, fallback: number, min = 1, max = 10_000): number {
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < min || n > max) {
    return fallback;
  }
  return n;
}

export const RESERVATION_TTL_MS = 30 * 1000; // 30s bounded in-flight reservation TTL
export const INSTALLATION_BINDING_TTL_MS = 365 * 24 * 60 * 60 * 1000; // 365d inactivity expiry
export const INSTALLATION_BINDING_RENEWAL_THRESHOLD_MS = 300 * 24 * 60 * 60 * 1000; // renew when <300d remain
export const INSTALLATION_BINDING_CREATION_LIMIT_PER_HOUR = parseBoundedPositiveInt(
  process.env.INSTALL_BINDING_HOURLY_LIMIT,
  30,
);
export const CHALLENGE_ISSUANCE_PER_INST_PER_MIN = parseBoundedPositiveInt(
  process.env.CHALLENGE_PER_INST_PER_MIN,
  15,
);
export const CHALLENGE_GLOBAL_INFLIGHT_MAX = parseBoundedPositiveInt(
  process.env.CHALLENGE_GLOBAL_INFLIGHT_MAX,
  200,
);
export const LOGIN_ADMISSION_GLOBAL_INFLIGHT_MAX = parseBoundedPositiveInt(
  process.env.LOGIN_ADMISSION_GLOBAL_INFLIGHT_MAX,
  128,
);
export const RECOVERY_GLOBAL_INFLIGHT_MAX = parseBoundedPositiveInt(
  process.env.RECOVERY_GLOBAL_INFLIGHT_MAX,
  64,
);
export const SMTP_DISPATCH_GLOBAL_INFLIGHT_MAX = parseBoundedPositiveInt(
  process.env.SMTP_DISPATCH_GLOBAL_INFLIGHT_MAX,
  32,
);
export const SMTP_VERIFICATION_INFLIGHT_MAX = parseBoundedPositiveInt(
  process.env.SMTP_VERIFICATION_INFLIGHT_MAX,
  24,
);
export const REGISTRATION_GLOBAL_INFLIGHT_MAX = parseBoundedPositiveInt(
  process.env.REGISTRATION_GLOBAL_INFLIGHT_MAX,
  32,
);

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

export interface LoginFinalizationResult {
  authorized: boolean;
  reason?:
    | 'terminal_lock'
    | 'account_suspended'
    | 'stale_generation'
    | 'password_changed'
    | 'reservation_missing_or_expired'
    | 'cooldown_active'
    | 'failed_password'
    | 'aborted';
  sessionFamilyId?: string;
  statusCode?: 401 | 403 | 429;
  code?: string;
  message?: string;
  cooldownSeconds: number;
  terminalLock: boolean;
  retryAt?: string;
  remainingBeforeNextCooldown: number;
}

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
    let ipv6Str = trimmed.toLowerCase();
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
    const full = [...left, ...Array(missing).fill('0'), ...right];
    if (full.length === 8) {
      const nums = full.map((g) => parseInt(g, 16));
      if (
        nums[0] === 0 &&
        nums[1] === 0 &&
        nums[2] === 0 &&
        nums[3] === 0 &&
        nums[4] === 0 &&
        nums[5] === 0xffff
      ) {
        return `${nums[6]! >> 8}.${nums[6]! & 0xff}.${nums[7]! >> 8}.${nums[7]! & 0xff}`;
      }
      return `${nums
        .slice(0, 4)
        .map((n) => n.toString(16).padStart(4, '0'))
        .join(':')}::/64`;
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
  blockedUntil?: number;
}

interface MemInstPin {
  pubHash: string;
  createdAt: number;
  expiresAt: number;
}

const memStates = new Map<string, MemSecurityState>();
const memReservations = new Map<string, MemReservation>();
const memWindowStore = new Map<string, MemSlot>();
const memDistinctStore = new Map<string, Map<string, number>>();
const memChallengeStore = new Map<string, number>();
const memInstPinStore = new Map<string, MemInstPin>();
let forceInMemoryForTest = false;
let activeLoginAdmissions = 0;
let activeChallengeOps = 0;
let activeRecoveryOps = 0;
let activeRegistrationOps = 0;
let activeSmtpDispatches = 0;
let activeVerificationSmtpDispatches = 0;
let testLoginInflightMax: number | null = null;
let testChallengeInflightMax: number | null = null;
let testRecoveryInflightMax: number | null = null;
let testRegistrationInflightMax: number | null = null;
let testSmtpInflightMax: number | null = null;
let testSmtpVerificationInflightMax: number | null = null;

export interface ProcessingSlotLease {
  release: () => void;
}

export function setLifecycleCapacityForTest(
  opts: {
    loginMax?: number;
    challengeMax?: number;
    recoveryMax?: number;
    registrationMax?: number;
    smtpMax?: number;
    smtpVerificationMax?: number;
  } | null,
): void {
  testLoginInflightMax = opts?.loginMax ?? null;
  testChallengeInflightMax = opts?.challengeMax ?? null;
  testRecoveryInflightMax = opts?.recoveryMax ?? null;
  testRegistrationInflightMax = opts?.registrationMax ?? null;
  testSmtpInflightMax = opts?.smtpMax ?? null;
  testSmtpVerificationInflightMax = opts?.smtpVerificationMax ?? null;
  if (opts === null) {
    activeLoginAdmissions = 0;
    activeChallengeOps = 0;
    activeRecoveryOps = 0;
    activeRegistrationOps = 0;
    activeSmtpDispatches = 0;
    activeVerificationSmtpDispatches = 0;
  }
}

export function getActiveLifecycleCountsForTest(): {
  login: number;
  challenge: number;
  recovery: number;
  registration: number;
  smtp: number;
  smtpVerification: number;
} {
  return {
    login: activeLoginAdmissions,
    challenge: activeChallengeOps,
    recovery: activeRecoveryOps,
    registration: activeRegistrationOps,
    smtp: activeSmtpDispatches,
    smtpVerification: activeVerificationSmtpDispatches,
  };
}

function makeSlotLease(getCount: () => number, setCount: (n: number) => void, max: number): ProcessingSlotLease | null {
  if (getCount() >= max) return null;
  setCount(getCount() + 1);
  let released = false;
  return {
    release: () => {
      if (!released) {
        released = true;
        setCount(Math.max(0, getCount() - 1));
      }
    },
  };
}

export function acquireLoginProcessingSlot(): ProcessingSlotLease | null {
  return makeSlotLease(
    () => activeLoginAdmissions,
    (n) => { activeLoginAdmissions = n; },
    testLoginInflightMax ?? LOGIN_ADMISSION_GLOBAL_INFLIGHT_MAX,
  );
}

export function acquireChallengeProcessingSlot(): ProcessingSlotLease | null {
  return makeSlotLease(
    () => activeChallengeOps,
    (n) => { activeChallengeOps = n; },
    testChallengeInflightMax ?? CHALLENGE_GLOBAL_INFLIGHT_MAX,
  );
}

export function acquireRecoveryProcessingSlot(): ProcessingSlotLease | null {
  return makeSlotLease(
    () => activeRecoveryOps,
    (n) => { activeRecoveryOps = n; },
    testRecoveryInflightMax ?? RECOVERY_GLOBAL_INFLIGHT_MAX,
  );
}

export function acquireRegistrationProcessingSlot(): ProcessingSlotLease | null {
  return makeSlotLease(
    () => activeRegistrationOps,
    (n) => { activeRegistrationOps = n; },
    testRegistrationInflightMax ?? REGISTRATION_GLOBAL_INFLIGHT_MAX,
  );
}

export function acquireSmtpDispatchSlot(purpose: 'recovery' | 'verification' = 'recovery'): ProcessingSlotLease | null {
  const globalMax = testSmtpInflightMax ?? SMTP_DISPATCH_GLOBAL_INFLIGHT_MAX;
  if (activeSmtpDispatches >= globalMax) return null;

  if (purpose === 'verification') {
    const verifMax = testSmtpVerificationInflightMax
      ?? (testSmtpInflightMax !== null
        ? Math.max(1, Math.min(testSmtpInflightMax, Math.floor((testSmtpInflightMax * 3) / 4)))
        : SMTP_VERIFICATION_INFLIGHT_MAX);
    if (activeVerificationSmtpDispatches >= verifMax) return null;
    activeSmtpDispatches += 1;
    activeVerificationSmtpDispatches += 1;
    let released = false;
    return {
      release: () => {
        if (!released) {
          released = true;
          activeSmtpDispatches = Math.max(0, activeSmtpDispatches - 1);
          activeVerificationSmtpDispatches = Math.max(0, activeVerificationSmtpDispatches - 1);
        }
      },
    };
  }

  return makeSlotLease(
    () => activeSmtpDispatches,
    (n) => { activeSmtpDispatches = n; },
    globalMax,
  );
}

export class InstallationCapacityExceededError extends Error {
  readonly retryAfterSeconds: number;
  constructor(retryAfterSeconds = 60) {
    super('Installation binding creation capacity temporarily exceeded');
    this.name = 'InstallationCapacityExceededError';
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export function resetLoginSecurityMemoryForTest(): void {
  forceInMemoryForTest = true;
  memStates.clear();
  memReservations.clear();
  memWindowStore.clear();
  memDistinctStore.clear();
  memChallengeStore.clear();
  memInstPinStore.clear();
}

export function getAccountKeys(normalizedEmail: string, parentId?: string | null): string[] {
  const currentKey = getRateLimitHmacKey();
  const keys: string[] = [];
  if (parentId) {
    keys.push(`rl:login:acct:uid:${parentId}`);
  }
  keys.push(`rl:login:acct:hmac:${hashRateLimitIdentifier('login_acct_v2', normalizedEmail, currentKey)}`);
  const prevKey = getPreviousRateLimitHmacKey();
  if (prevKey && !prevKey.equals(currentKey)) {
    keys.push(`rl:login:acct:hmac:${hashRateLimitIdentifier('login_acct_v2', normalizedEmail, prevKey)}`);
  }
  return Array.from(new Set(keys));
}

function getScopedHmacKeys(prefix: string, scope: string, rawId: string): string[] {
  const currentKey = getRateLimitHmacKey();
  const keys = [`${prefix}${hashRateLimitIdentifier(scope, rawId, currentKey)}`];
  const prevKey = getPreviousRateLimitHmacKey();
  if (prevKey && !prevKey.equals(currentKey)) {
    keys.push(`${prefix}${hashRateLimitIdentifier(scope, rawId, prevKey)}`);
  }
  return Array.from(new Set(keys));
}

function keyInSql(keys: string[]) {
  return sql`"key" IN (${sql.join(keys.map((k) => sql`${k}`), sql`, `)})`;
}

function ownerKeyInSql(keys: string[]) {
  return sql`reservation_owner_key IN (${sql.join(keys.map((k) => sql`${k}`), sql`, `)})`;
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
  executor: { execute: typeof db.execute } = db,
): Promise<{ count: number; expiresAt: number }> {
  const nextExpires = now + windowMs;
  if (hasUsableDb()) {
    const res = await executor.execute<{ count: number; expires_at: string | number }>(sql`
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

async function readWindowCounter(
  key: string,
  now: number,
  executor: { execute: typeof db.execute } = db,
): Promise<{ count: number; expiresAt: number }> {
  if (hasUsableDb()) {
    const res = await executor.execute<{ count: number; expires_at: string | number }>(sql`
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

async function recordInstallationFailure(
  key: string,
  windowMs: number,
  threshold: number,
  restrictionSec: number,
  now: number,
  executor: { execute: typeof db.execute } = db,
): Promise<{ count: number; blockedUntil: number }> {
  const windowEnd = now + windowMs;
  const restrictUntil = now + restrictionSec * 1000;
  if (hasUsableDb()) {
    const res = await executor.execute<{ count: number; blocked_until: string | number }>(sql`
      INSERT INTO parent_rate_limits (
        "key", "count", "window_started_at", "expires_at", "blocked_until", "record_type"
      )
      VALUES (
        ${key},
        1,
        ${now}::bigint,
        ${threshold <= 1 ? Math.max(windowEnd, restrictUntil) : windowEnd}::bigint,
        ${threshold <= 1 ? restrictUntil : 0}::bigint,
        'counter'
      )
      ON CONFLICT ("key") DO UPDATE
      SET
        "count" = CASE
          WHEN (${now}::bigint - parent_rate_limits.window_started_at) >= ${windowMs}::bigint
            OR (parent_rate_limits.blocked_until > 0 AND parent_rate_limits.blocked_until <= ${now}::bigint AND parent_rate_limits.count >= ${threshold})
            THEN 1
          ELSE parent_rate_limits.count + 1
        END,
        "window_started_at" = CASE
          WHEN (${now}::bigint - parent_rate_limits.window_started_at) >= ${windowMs}::bigint
            OR (parent_rate_limits.blocked_until > 0 AND parent_rate_limits.blocked_until <= ${now}::bigint AND parent_rate_limits.count >= ${threshold})
            THEN ${now}::bigint
          ELSE parent_rate_limits.window_started_at
        END,
        "blocked_until" = GREATEST(
          parent_rate_limits.blocked_until,
          CASE
            WHEN (
              CASE
                WHEN (${now}::bigint - parent_rate_limits.window_started_at) >= ${windowMs}::bigint
                  OR (parent_rate_limits.blocked_until > 0 AND parent_rate_limits.blocked_until <= ${now}::bigint AND parent_rate_limits.count >= ${threshold})
                  THEN 1
                ELSE parent_rate_limits.count + 1
              END
            ) >= ${threshold} THEN ${restrictUntil}::bigint
            ELSE 0::bigint
          END
        ),
        "expires_at" = GREATEST(
          CASE
            WHEN (${now}::bigint - parent_rate_limits.window_started_at) >= ${windowMs}::bigint
              OR (parent_rate_limits.blocked_until > 0 AND parent_rate_limits.blocked_until <= ${now}::bigint AND parent_rate_limits.count >= ${threshold})
              THEN ${windowEnd}::bigint
            ELSE parent_rate_limits.expires_at
          END,
          CASE
            WHEN (
              CASE
                WHEN (${now}::bigint - parent_rate_limits.window_started_at) >= ${windowMs}::bigint
                  OR (parent_rate_limits.blocked_until > 0 AND parent_rate_limits.blocked_until <= ${now}::bigint AND parent_rate_limits.count >= ${threshold})
                  THEN 1
                ELSE parent_rate_limits.count + 1
              END
            ) >= ${threshold} THEN ${restrictUntil}::bigint
            ELSE 0::bigint
          END
        )
      RETURNING "count", "blocked_until";
    `);
    const row = (res as any).rows ? (res as any).rows[0] : (res as any)[0];
    return { count: Number(row?.count || 1), blockedUntil: Number(row?.blocked_until || 0) };
  }

  const existing = memWindowStore.get(key);
  const expiredWindow =
    !existing ||
    now - existing.windowStartedAt >= windowMs ||
    ((existing.blockedUntil ?? 0) > 0 && (existing.blockedUntil ?? 0) <= now && existing.count >= threshold);
  if (expiredWindow) {
    const blockedUntil = threshold <= 1 ? restrictUntil : 0;
    memWindowStore.set(key, {
      count: 1,
      windowStartedAt: now,
      expiresAt: Math.max(windowEnd, blockedUntil),
      blockedUntil,
    });
    return { count: 1, blockedUntil };
  }
  existing.count += 1;
  if (existing.count >= threshold) {
    existing.blockedUntil = Math.max(existing.blockedUntil ?? 0, restrictUntil);
    existing.expiresAt = Math.max(existing.expiresAt, existing.blockedUntil);
  }
  return { count: existing.count, blockedUntil: existing.blockedUntil ?? 0 };
}

async function readInstallationBlock(
  keys: string[],
  now: number,
  executor: { execute: typeof db.execute } = db,
): Promise<number> {
  if (hasUsableDb()) {
    const res = await executor.execute<{ max_blocked: string | number | null }>(sql`
      SELECT MAX(blocked_until) AS max_blocked
      FROM parent_rate_limits
      WHERE ${keyInSql(keys)} AND blocked_until > ${now}::bigint;
    `);
    const row = (res as any).rows ? (res as any).rows[0] : (res as any)[0];
    return Number(row?.max_blocked || 0);
  }
  let maxBlocked = 0;
  for (const k of keys) {
    const slot = memWindowStore.get(k);
    if (slot && (slot.blockedUntil ?? 0) > now) {
      maxBlocked = Math.max(maxBlocked, slot.blockedUntil ?? 0);
    }
  }
  return maxBlocked;
}

export async function checkChallengeIssuanceAdmission(params: {
  installationId: string;
  rawIp: string;
}): Promise<{ allowed: boolean; statusCode?: 429 | 503; retryAfterSeconds?: number; code?: string; message?: string }> {
  const now = getSecurityNowMs();
  const instKey = `rl:chal:inst:${hashRateLimitIdentifier('login_inst', params.installationId)}`;
  const counter = await incrementWindowCounter(instKey, 60 * 1000, now);
  if (counter.count > CHALLENGE_ISSUANCE_PER_INST_PER_MIN) {
    const retryAfter = Math.max(1, Math.ceil((counter.expiresAt - now) / 1000));
    return {
      allowed: false,
      statusCode: 429,
      retryAfterSeconds: retryAfter,
      code: 'INSTALLATION_CHALLENGE_RATE_LIMITED',
      message: `Too many challenge requests from this installation. Please try again in ${retryAfter}s.`,
    };
  }
  return { allowed: true };
}

async function trackDistinctAccount(
  bucketKey: string,
  acctTag: string,
  windowMs: number,
  now: number,
  executor: { execute: typeof db.execute } = db,
): Promise<number> {
  const memberKey = `${bucketKey}:${acctTag}`;
  await incrementWindowCounter(memberKey, windowMs, now, executor);
  if (hasUsableDb()) {
    const prefix = `${bucketKey}:%`;
    const res = await executor.execute<{ cnt: number }>(sql`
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
  const ipHashes = getScopedHmacKeys('', 'login_ip', netIp);
  const emailLogHash = hashRateLimitIdentifier('login_email', params.normalizedEmail);
  const instHash = params.installationId ? hashRateLimitIdentifier('login_inst', params.installationId) : undefined;
  const instHashes = params.installationId ? getScopedHmacKeys('', 'login_inst', params.installationId) : [];

  try {
    // A. Network CGNAT-safe read-only risk check (never blanket-rejects shared public IPs)
    let riskLevel: 'low' | 'elevated' | 'high' = 'low';
    let requiresChallenge = false;

    for (const ih of ipHashes) {
      const net5Min = await readWindowCounter(`rl:login:net5m:${ih}`, now);
      if (net5Min.count >= NETWORK_CGNAT_POLICY.throttle5MinThreshold) {
        logAuthSecurityEvent({ event: 'network_abuse', ipHash, cooldownCategory: 'network' });
        riskLevel = 'high';
        requiresChallenge = true;
      }
      const net1Min = await readWindowCounter(`rl:login:net1m:${ih}`, now);
      if (net1Min.count >= NETWORK_CGNAT_POLICY.perMinRiskThreshold && riskLevel === 'low') {
        riskLevel = 'elevated';
      }
      const netDistinct = await readDistinctAccountCount(`rl:login:net_accts:${ih}`, now);
      if (netDistinct >= NETWORK_CGNAT_POLICY.distinctAccounts5MinThreshold) {
        riskLevel = 'high';
        requiresChallenge = true;
      }
    }

    // B. Installation read-only check (independent of shared public IP; uses exact blocked_until)
    if (instHash && instHashes.length > 0) {
      const instCheckKeys = [
        ...instHashes.map((h) => `rl:login:inst5m:${h}`),
        ...instHashes.map((h) => `rl:login:inst1h:${h}`),
      ];
      const instBlockedUntil = await readInstallationBlock(instCheckKeys, now);
      if (instBlockedUntil > now) {
        const retryAfter = Math.max(1, Math.ceil((instBlockedUntil - now) / 1000));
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
          retryAt: new Date(instBlockedUntil).toISOString(),
          serverTime,
          riskLevel: 'high',
        };
      }
      for (const ih of instHashes) {
        const instDistinct = await readDistinctAccountCount(`rl:login:inst_accts:${ih}`, now);
        if (instDistinct >= INSTALLATION_POLICY.distinctAccountsThreshold) {
          riskLevel = 'high';
          requiresChallenge = true;
        }
      }
    }

    // C. Authoritative Account State + Bounded In-Flight Reservation
    const reservationId = crypto.randomUUID();
    const resExpiresAt = now + RESERVATION_TTL_MS;

    if (hasUsableDb()) {
      const result = await db.transaction(async (tx) => {
        // Lock Order 1: users
        const userRes = await tx.execute<{
          id: string;
          password_login_locked_at: Date | string | null;
        }>(sql`
          SELECT id, password_login_locked_at
          FROM users
          WHERE LOWER(email) = ${params.normalizedEmail}
          LIMIT 1
          FOR UPDATE;
        `);
        const lockedUser = ((userRes as any).rows ?? userRes)[0];

        if (lockedUser?.password_login_locked_at) {
          return { kind: 'terminal_lock' as const };
        }

        const resolvedKeys = getAccountKeys(params.normalizedEmail, lockedUser?.id);
        const ownerKey = resolvedKeys[0]!;
        const sortedKeys = [...resolvedKeys].sort();

        // Ensure canonical account row exists in parent_rate_limits
        await tx.execute(sql`
          INSERT INTO parent_rate_limits (
            "key", "count", "window_started_at", "expires_at", "blocked_until",
            "last_failed_at", "state_generation", "record_type"
          )
          VALUES (${ownerKey}, 0, ${now}, ${now + FAILURE_DECAY_MS}, 0, NULL, 1, 'login_account')
          ON CONFLICT ("key") DO NOTHING;
        `);

        // Lock Order 2: account rows in parent_rate_limits
        const stateRes = await tx.execute<{
          key: string;
          count: number;
          last_failed_at: string | number | null;
          blocked_until: string | number;
          expires_at: string | number;
          state_generation: string | number | null;
        }>(sql`
          SELECT "key", "count", last_failed_at, blocked_until, expires_at, state_generation
          FROM parent_rate_limits
          WHERE ${keyInSql(sortedKeys)} AND record_type = 'login_account'
          ORDER BY "key" ASC
          FOR UPDATE;
        `);
        const rows = (stateRes as any).rows ?? stateRes;
        let failedAttempts = 0;
        let blockedUntil = 0;
        let resetGeneration = 1;

        for (const r of rows) {
          const rBlocked = Number(r.blocked_until || 0);
          if (rBlocked > blockedUntil) blockedUntil = rBlocked;
          const rLast = r.last_failed_at != null ? Number(r.last_failed_at) : null;
          const rExp = Number(r.expires_at || 0);
          const isDecayed =
            rBlocked <= now && rExp > 0 && rExp <= now && (rLast == null || now - rLast >= FAILURE_DECAY_MS);
          if (!isDecayed) {
            failedAttempts = Math.max(failedAttempts, Number(r.count || 0));
          }
          resetGeneration = Math.max(resetGeneration, Number(r.state_generation || 1));
        }

        if (!lockedUser && failedAttempts >= TERMINAL_LOCK_THRESHOLD && blockedUntil > now) {
          return { kind: 'terminal_lock' as const };
        }
        if (blockedUntil > now) {
          return { kind: 'cooldown' as const, blockedUntil };
        }

        // Lock Order 3: reservation rows in parent_rate_limits
        const pendingRes = await tx.execute<{ cnt: number }>(sql`
          SELECT count(*)::int AS cnt
          FROM parent_rate_limits
          WHERE record_type = 'login_reservation'
            AND ${ownerKeyInSql(sortedKeys)}
            AND expires_at > ${now};
        `);
        const pendingRow = (pendingRes as any).rows ? (pendingRes as any).rows[0] : (pendingRes as any)[0];
        const pendingCount = Number(pendingRow?.cnt || 0);
        const budget = failedAttempts < 5 ? Math.max(1, 5 - failedAttempts) : 1;

        if (pendingCount >= budget) {
          return { kind: 'budget_exceeded' as const };
        }

        const resKey = `rl:login:res:${reservationId}`;
        await tx.execute(sql`
          INSERT INTO parent_rate_limits (
            "key", "count", "window_started_at", "expires_at", "blocked_until",
            "state_generation", "record_type", "reservation_owner_key"
          )
          VALUES (
            ${resKey}, 1, ${now}, ${resExpiresAt}, 0,
            ${resetGeneration}, 'login_reservation', ${ownerKey}
          );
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

    // Apply 24h decay for non-terminal counts, and 7d bounded expiry for unknown-email terminal restrictions
    if (
      state.retentionExpiresAt > 0 &&
      state.retentionExpiresAt <= now &&
      state.blockedUntil <= now &&
      (state.terminalLockedAt == null || state.parentId == null) &&
      (state.lastFailedAt == null || now - state.lastFailedAt >= FAILURE_DECAY_MS)
    ) {
      state.failedAttempts = 0;
      state.blockedUntil = 0;
      state.retentionExpiresAt = 0;
      state.terminalLockedAt = null;
      state.terminalLockReason = null;
    }

    if (state.terminalLockedAt != null && (state.parentId != null || state.blockedUntil > now)) {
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

async function recordConfirmedFailureMetrics(
  ipHash: string,
  emailLogHash: string,
  instHash: string | undefined,
  now: number,
  executor: { execute: typeof db.execute } = db,
): Promise<void> {
  await incrementWindowCounter(`rl:login:net1m:${ipHash}`, 60 * 1000, now, executor);
  await incrementWindowCounter(`rl:login:net5m:${ipHash}`, 5 * 60 * 1000, now, executor);
  await trackDistinctAccount(`rl:login:net_accts:${ipHash}`, emailLogHash, 5 * 60 * 1000, now, executor);
  if (instHash) {
    await recordInstallationFailure(
      `rl:login:inst5m:${instHash}`,
      INSTALLATION_POLICY.cooldownWindowMs,
      INSTALLATION_POLICY.cooldownAttempts,
      INSTALLATION_POLICY.cooldownDurationSec,
      now,
      executor,
    );
    await recordInstallationFailure(
      `rl:login:inst1h:${instHash}`,
      INSTALLATION_POLICY.hourlyWindowMs,
      INSTALLATION_POLICY.hourlyMaxAttempts,
      INSTALLATION_POLICY.hourlyRestrictionSec,
      now,
      executor,
    );
    await trackDistinctAccount(`rl:login:inst_accts:${instHash}`, emailLogHash, 5 * 60 * 1000, now, executor);
  }
}

export async function completeLoginReservation(params: {
  reservationId?: string;
  normalizedEmail: string;
  outcome: ReservationOutcome;
  rawIp: string;
  installationId?: string;
  parentId?: string | null;
  verifiedPasswordHash?: string;
  sessionInsert?: {
    sessionFamilyId: string;
    tokenHash: string;
    deviceInfo: string;
    ipAddress: string;
    expiresAt: Date;
  };
}): Promise<LoginFinalizationResult> {
  const now = getSecurityNowMs();
  const acctKeys = getAccountKeys(params.normalizedEmail, params.parentId);
  const primaryKey = acctKeys[0]!;
  const emailLogHash = hashRateLimitIdentifier('login_email', params.normalizedEmail);
  const ipHash = hashRateLimitIdentifier('login_ip', normalizeIpForRateLimit(params.rawIp));
  const instHash = params.installationId ? hashRateLimitIdentifier('login_inst', params.installationId) : undefined;

  const isConfirmedFailure = params.outcome === 'failed_password';
  const isSuccess = params.outcome === 'succeeded';

  if (!isConfirmedFailure && !isSuccess) {
    // Non-password outcomes (overload, invalid proof, db error, cancelled, etc.) NEVER touch account failure state
    if (params.reservationId) {
      if (hasUsableDb()) {
        const resKey = `rl:login:res:${params.reservationId}`;
        await db.execute(sql`
          DELETE FROM parent_rate_limits
          WHERE "key" = ${resKey} AND record_type = 'login_reservation';
        `);
      } else {
        const res = memReservations.get(params.reservationId);
        if (res && res.status === 'pending') res.status = 'aborted';
      }
    }
    return { authorized: false, reason: 'aborted', cooldownSeconds: 0, terminalLock: false, remainingBeforeNextCooldown: 0 };
  }

  if (hasUsableDb()) {
    return db.transaction(async (tx): Promise<LoginFinalizationResult> => {
      // Lock Order 1: users
      const userRes = await tx.execute<{
        id: string;
        password_hash: string | null;
        status: string;
        password_login_locked_at: Date | string | null;
      }>(sql`
        SELECT id, password_hash, status, password_login_locked_at
        FROM users
        WHERE LOWER(email) = ${params.normalizedEmail}
        LIMIT 1
        FOR UPDATE;
      `);
      const lockedUser = ((userRes as any).rows ?? userRes)[0];

      const resolvedKeys = getAccountKeys(params.normalizedEmail, lockedUser?.id ?? params.parentId);
      const ownerKey = resolvedKeys[0]!;
      const sortedKeys = [...resolvedKeys].sort();

      // Lock Order 2: account rows in parent_rate_limits
      const stateRes = await tx.execute<{
        key: string;
        count: number;
        last_failed_at: string | number | null;
        blocked_until: string | number;
        expires_at: string | number;
        state_generation: string | number | null;
      }>(sql`
        SELECT "key", "count", last_failed_at, blocked_until, expires_at, state_generation
        FROM parent_rate_limits
        WHERE ${keyInSql(sortedKeys)} AND record_type = 'login_account'
        ORDER BY "key" ASC
        FOR UPDATE;
      `);
      const rows = (stateRes as any).rows ?? stateRes;
      let currentResetGen = 1;
      let maxBlockedUntil = 0;
      for (const r of rows) {
        currentResetGen = Math.max(currentResetGen, Number(r.state_generation || 1));
        maxBlockedUntil = Math.max(maxBlockedUntil, Number(r.blocked_until || 0));
      }

      // Lock Order 3: require & consume reservation atomically
      if (!params.reservationId) {
        return {
          authorized: false,
          reason: 'reservation_missing_or_expired',
          statusCode: 401,
          code: 'LOGIN_SESSION_EXPIRED',
          message: 'Missing sign-in reservation. Please try again.',
          cooldownSeconds: 0,
          terminalLock: false,
          remainingBeforeNextCooldown: 0,
        };
      }
      const resKey = `rl:login:res:${params.reservationId}`;
      const resDel = await tx.execute<{
        state_generation: string | number | null;
        expires_at: string | number;
        reservation_owner_key: string | null;
      }>(sql`
        DELETE FROM parent_rate_limits
        WHERE "key" = ${resKey}
          AND record_type = 'login_reservation'
        RETURNING state_generation, expires_at, reservation_owner_key;
      `);
      const resRow = (resDel as any).rows ? (resDel as any).rows[0] : (resDel as any)[0];
      if (!resRow || Number(resRow.expires_at) <= now || !resRow.reservation_owner_key || !sortedKeys.includes(resRow.reservation_owner_key)) {
        return {
          authorized: false,
          reason: 'reservation_missing_or_expired',
          statusCode: 401,
          code: 'LOGIN_SESSION_EXPIRED',
          message: 'Sign-in attempt expired, mismatched, or already completed. Please try again.',
          cooldownSeconds: 0,
          terminalLock: false,
          remainingBeforeNextCooldown: 0,
        };
      }
      if (Number(resRow.state_generation || 1) !== currentResetGen) {
        return {
          authorized: false,
          reason: 'stale_generation',
          statusCode: 401,
          code: 'LOGIN_SESSION_EXPIRED',
          message: 'Sign-in attempt superseded. Please try again.',
          cooldownSeconds: 0,
          terminalLock: false,
          remainingBeforeNextCooldown: 5,
        };
      }

      if (isSuccess) {
        if (!lockedUser) {
          return {
            authorized: false,
            reason: 'reservation_missing_or_expired',
            statusCode: 401,
            code: 'UNAUTHORIZED',
            message: 'Incorrect email or password.',
            cooldownSeconds: 0,
            terminalLock: false,
            remainingBeforeNextCooldown: 0,
          };
        }
        if (lockedUser.password_login_locked_at != null) {
          return {
            authorized: false,
            reason: 'terminal_lock',
            statusCode: 429,
            code: 'PASSWORD_LOGIN_LOCKED',
            message: 'Password sign-in is locked after too many incorrect attempts. Reset your password or contact support to unlock.',
            cooldownSeconds: 0,
            terminalLock: true,
            remainingBeforeNextCooldown: 0,
          };
        }
        if (lockedUser.status !== 'active') {
          return {
            authorized: false,
            reason: 'account_suspended',
            statusCode: 403,
            code: 'ACCOUNT_SUSPENDED',
            message: 'Account suspended. Please contact support.',
            cooldownSeconds: 0,
            terminalLock: false,
            remainingBeforeNextCooldown: 0,
          };
        }
        if (params.verifiedPasswordHash !== undefined && lockedUser.password_hash !== params.verifiedPasswordHash) {
          return {
            authorized: false,
            reason: 'password_changed',
            statusCode: 401,
            code: 'PASSWORD_CHANGED',
            message: 'Credentials changed during sign-in. Please try again.',
            cooldownSeconds: 0,
            terminalLock: false,
            remainingBeforeNextCooldown: 0,
          };
        }
        if (maxBlockedUntil > now) {
          const retryAfter = Math.max(1, Math.ceil((maxBlockedUntil - now) / 1000));
          return {
            authorized: false,
            reason: 'cooldown_active',
            statusCode: 429,
            code: 'LOGIN_COOLDOWN_ACTIVE',
            message: `Too many incorrect attempts. Please try again in ${retryAfter} seconds.`,
            cooldownSeconds: retryAfter,
            terminalLock: false,
            retryAt: new Date(maxBlockedUntil).toISOString(),
            remainingBeforeNextCooldown: 0,
          };
        }

        const nextGen = currentResetGen + 1;
        await tx.execute(sql`
          INSERT INTO parent_rate_limits (
            "key", "count", "window_started_at", "expires_at", "blocked_until",
            "last_failed_at", "state_generation", "record_type"
          )
          VALUES (${ownerKey}, 0, ${now}, ${now + FAILURE_DECAY_MS}, 0, NULL, ${nextGen}, 'login_account')
          ON CONFLICT ("key") DO UPDATE
          SET "count" = 0,
              "last_failed_at" = NULL,
              "blocked_until" = 0,
              "expires_at" = ${now + FAILURE_DECAY_MS},
              "state_generation" = ${nextGen};
        `);
        await tx.execute(sql`
          UPDATE parent_rate_limits
          SET "count" = 0,
              "last_failed_at" = NULL,
              "blocked_until" = 0,
              "expires_at" = ${now + FAILURE_DECAY_MS},
              "state_generation" = ${nextGen}
          WHERE ${keyInSql(sortedKeys)} AND record_type = 'login_account';
        `);
        await tx.execute(sql`
          DELETE FROM parent_rate_limits
          WHERE record_type = 'login_reservation'
            AND ${ownerKeyInSql(sortedKeys)};
        `);

        // Lock Order 4: create session atomically inside finalization TX
        if (params.sessionInsert) {
          await tx.insert(parentRefreshTokens).values({
            parentId: lockedUser.id,
            tokenHash: params.sessionInsert.tokenHash,
            sessionFamilyId: params.sessionInsert.sessionFamilyId,
            deviceInfo: params.sessionInsert.deviceInfo,
            ipAddress: params.sessionInsert.ipAddress,
            expiresAt: params.sessionInsert.expiresAt,
          });
        }

        return {
          authorized: true,
          sessionFamilyId: params.sessionInsert?.sessionFamilyId,
          cooldownSeconds: 0,
          terminalLock: false,
          remainingBeforeNextCooldown: 5,
        };
      }

      // Confirmed incorrect password:
      if (lockedUser?.password_login_locked_at != null) {
        return { authorized: false, reason: 'terminal_lock', cooldownSeconds: 0, terminalLock: true, remainingBeforeNextCooldown: 0 };
      }
      if (!lockedUser && maxBlockedUntil > now) {
        // Active unknown-email restriction must not be extended by ordinary blocked attempts
        let maxCount = 0;
        for (const r of rows) maxCount = Math.max(maxCount, Number(r.count || 0));
        if (maxCount >= TERMINAL_LOCK_THRESHOLD) {
          return { authorized: false, reason: 'terminal_lock', cooldownSeconds: 0, terminalLock: true, remainingBeforeNextCooldown: 0 };
        }
      }

      // Reconcile across all locked key aliases (current + previous HMAC)
      let baseAttempts = 0;
      for (const r of rows) {
        const rLast = r.last_failed_at != null ? Number(r.last_failed_at) : null;
        const rExp = Number(r.expires_at || 0);
        const rBlocked = Number(r.blocked_until || 0);
        const rDecayed =
          rBlocked <= now && rExp > 0 && rExp <= now && (rLast == null || now - rLast >= FAILURE_DECAY_MS);
        if (!rDecayed) {
          baseAttempts = Math.max(baseAttempts, Number(r.count || 0));
        }
      }

      const nextAttempts = baseAttempts + 1;
      const cooldownSec = cooldownSecondsForAttempts(nextAttempts);
      const terminalLock = nextAttempts >= TERMINAL_LOCK_THRESHOLD;
      const candidateBlockedUntil = cooldownSec > 0 ? now + cooldownSec * 1000 : 0;
      const nextBlockedUntil =
        terminalLock && !lockedUser
          ? Math.max(maxBlockedUntil, now + NONEXISTENT_TERMINAL_RETENTION_MS)
          : Math.max(maxBlockedUntil, candidateBlockedUntil);
      const nextRetention = terminalLock
        ? lockedUser
          ? now + FAILURE_DECAY_MS
          : nextBlockedUntil
        : now + FAILURE_DECAY_MS;

      await tx.execute(sql`
        INSERT INTO parent_rate_limits (
          "key", "count", "window_started_at", "expires_at", "blocked_until",
          "last_failed_at", "state_generation", "record_type"
        )
        VALUES (
          ${ownerKey}, ${nextAttempts}, ${now}, ${nextRetention}, ${nextBlockedUntil},
          ${now}, ${currentResetGen}, 'login_account'
        )
        ON CONFLICT ("key") DO UPDATE
        SET "count" = ${nextAttempts},
            "last_failed_at" = ${now},
            "blocked_until" = GREATEST(parent_rate_limits.blocked_until, ${nextBlockedUntil}),
            "expires_at" = ${nextRetention},
            "state_generation" = ${currentResetGen};
      `);

      // Retire obsolete HMAC aliases once reconciled into canonical ownerKey and transfer any pending reservations
      const obsoleteAliases = sortedKeys.filter((k) => k !== ownerKey);
      if (obsoleteAliases.length > 0) {
        await tx.execute(sql`
          UPDATE parent_rate_limits
          SET reservation_owner_key = ${ownerKey}
          WHERE record_type = 'login_reservation'
            AND ${ownerKeyInSql(obsoleteAliases)};
        `);
        await tx.execute(sql`
          DELETE FROM parent_rate_limits
          WHERE ${keyInSql(obsoleteAliases)} AND record_type = 'login_account';
        `);
      }

      if (terminalLock && lockedUser) {
        await tx
          .update(parentUsers)
          .set({
            passwordLoginLockedAt: new Date(now),
            passwordLoginLockReason: 'CONSECUTIVE_FAILED_LOGINS',
            updatedAt: new Date(now),
          })
          .where(sql`LOWER(${parentUsers.email}) = ${params.normalizedEmail}`);
      }

      await recordConfirmedFailureMetrics(ipHash, emailLogHash, instHash, now, tx);

      logAuthSecurityEvent({
        event: terminalLock ? 'terminal_password_lock' : 'login_failed',
        emailHash: emailLogHash,
        ipHash,
        attemptCount: nextAttempts,
        cooldownCategory: 'account',
      });

      const effectiveCooldown = terminalLock ? 0 : nextBlockedUntil > now ? Math.ceil((nextBlockedUntil - now) / 1000) : 0;
      return {
        authorized: false,
        reason: 'failed_password',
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
    if (!res || res.status !== 'pending' || res.expiresAt <= now || !acctKeys.includes(res.emailHmac)) {
      return {
        authorized: false,
        reason: 'reservation_missing_or_expired',
        statusCode: 401,
        code: 'LOGIN_SESSION_EXPIRED',
        message: 'Sign-in attempt expired or already completed. Please try again.',
        cooldownSeconds: 0,
        terminalLock: false,
        remainingBeforeNextCooldown: 0,
      };
    }
    res.status = isSuccess ? 'succeeded' : 'failed_password';
    const state = memStates.get(primaryKey) ?? acctKeys.map((k) => memStates.get(k)).find(Boolean);
    if (isSuccess) {
      if (state && res.resetGeneration !== state.resetGeneration) {
        return {
          authorized: false,
          reason: 'stale_generation',
          statusCode: 401,
          code: 'LOGIN_SESSION_EXPIRED',
          message: 'Sign-in attempt superseded. Please try again.',
          cooldownSeconds: 0,
          terminalLock: false,
          remainingBeforeNextCooldown: 5,
        };
      }
      if (state?.terminalLockedAt != null) {
        return {
          authorized: false,
          reason: 'terminal_lock',
          statusCode: 429,
          code: 'PASSWORD_LOGIN_LOCKED',
          cooldownSeconds: 0,
          terminalLock: true,
          remainingBeforeNextCooldown: 0,
        };
      }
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
      return {
        authorized: true,
        sessionFamilyId: params.sessionInsert?.sessionFamilyId,
        cooldownSeconds: 0,
        terminalLock: false,
        remainingBeforeNextCooldown: 5,
      };
    }
    if (state && res.resetGeneration !== state.resetGeneration) {
      return { authorized: false, reason: 'stale_generation', cooldownSeconds: 0, terminalLock: false, remainingBeforeNextCooldown: 5 };
    }
  }

  let state = memStates.get(primaryKey);
  if (!state) {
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
    if (state.terminalLockedAt != null) {
      return { authorized: false, reason: 'terminal_lock', statusCode: 429, cooldownSeconds: 0, terminalLock: true, remainingBeforeNextCooldown: 0 };
    }
    state.failedAttempts = 0;
    state.lastFailedAt = null;
    state.blockedUntil = 0;
    state.retentionExpiresAt = 0;
    state.terminalLockedAt = null;
    state.terminalLockReason = null;
    state.stateVersion += 1;
    state.resetGeneration += 1;
    return {
      authorized: true,
      sessionFamilyId: params.sessionInsert?.sessionFamilyId,
      cooldownSeconds: 0,
      terminalLock: false,
      remainingBeforeNextCooldown: 5,
    };
  }

  if (state.terminalLockedAt != null && (state.parentId != null || state.blockedUntil > now)) {
    return { authorized: false, reason: 'terminal_lock', cooldownSeconds: 0, terminalLock: true, remainingBeforeNextCooldown: 0 };
  }

  const decayed =
    state.retentionExpiresAt > 0 &&
    state.retentionExpiresAt <= now &&
    state.blockedUntil <= now &&
    (state.lastFailedAt == null || now - state.lastFailedAt >= FAILURE_DECAY_MS);
  const baseAttempts = decayed ? 0 : state.failedAttempts;
  const nextAttempts = baseAttempts + 1;
  const cooldownSec = cooldownSecondsForAttempts(nextAttempts);
  const terminalLock = nextAttempts >= TERMINAL_LOCK_THRESHOLD;
  const candidateBlocked = cooldownSec > 0 ? now + cooldownSec * 1000 : 0;

  state.failedAttempts = nextAttempts;
  state.lastFailedAt = now;
  state.blockedUntil =
    terminalLock && !params.parentId
      ? Math.max(state.blockedUntil, now + NONEXISTENT_TERMINAL_RETENTION_MS)
      : Math.max(state.blockedUntil, candidateBlocked);
  state.retentionExpiresAt = terminalLock
    ? params.parentId
      ? 0
      : state.blockedUntil
    : now + FAILURE_DECAY_MS;
  if (terminalLock) {
    state.terminalLockedAt = now;
    state.terminalLockReason = 'CONSECUTIVE_FAILED_LOGINS';
  }
  state.stateVersion += 1;
  for (const k of acctKeys) {
    if (k !== primaryKey) memStates.delete(k);
  }

  await recordConfirmedFailureMetrics(ipHash, emailLogHash, instHash, now);

  logAuthSecurityEvent({
    event: terminalLock ? 'terminal_password_lock' : 'login_failed',
    emailHash: emailLogHash,
    ipHash,
    attemptCount: nextAttempts,
    cooldownCategory: 'account',
  });

  const effectiveCooldown = terminalLock ? 0 : state.blockedUntil > now ? Math.ceil((state.blockedUntil - now) / 1000) : 0;
  return {
    authorized: false,
    reason: 'failed_password',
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
  const emailLogHash = hashRateLimitIdentifier('login_email', params.normalizedEmail);

  // Lock Order 1: users
  const updatedUsers = await tx
    .update(parentUsers)
    .set({
      passwordLoginLockedAt: null,
      passwordLoginLockReason: null,
      passwordLoginUnlockedAt: new Date(now),
      updatedAt: new Date(now),
    })
    .where(sql`LOWER(${parentUsers.email}) = ${params.normalizedEmail}`)
    .returning({ id: parentUsers.id });
  const unlockedUserId = updatedUsers?.[0]?.id ?? null;

  const sortedKeys = getAccountKeys(params.normalizedEmail, unlockedUserId).sort();

  // Lock Order 2: account rows in parent_rate_limits
  await tx.execute(sql`
    UPDATE parent_rate_limits
    SET "count" = 0,
        "last_failed_at" = NULL,
        "blocked_until" = 0,
        "expires_at" = ${now + FAILURE_DECAY_MS},
        "state_generation" = COALESCE(state_generation, 1) + 1
    WHERE ${keyInSql(sortedKeys)} AND record_type = 'login_account';
  `);

  // Lock Order 3: delete pending reservations in parent_rate_limits
  await tx.execute(sql`
    DELETE FROM parent_rate_limits
    WHERE record_type = 'login_reservation'
      AND ${ownerKeyInSql(sortedKeys)};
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

function signChallengePayload(payloadB64: string, key = getRateLimitHmacKey()): string {
  return crypto
    .createHmac('sha256', key)
    .update(`challenge_v2:${payloadB64}`)
    .digest('base64url');
}

function verifyChallengePayloadSignature(payloadB64: string, providedSig: string): boolean {
  const a = Buffer.from(providedSig, 'utf8');
  const keys = [getRateLimitHmacKey()];
  const prev = getPreviousRateLimitHmacKey();
  if (prev && !prev.equals(keys[0]!)) keys.push(prev);
  for (const k of keys) {
    const b = Buffer.from(signChallengePayload(payloadB64, k), 'utf8');
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) return true;
  }
  return false;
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
  operation: 'login' | 'recovery' | 'registration';
}): Promise<{ challenge: string; expiresAt: string } | null> {
  const keyObj = validateEcP256PublicKey(params.publicKeyPem);
  if (!keyObj) return null;

  const now = getSecurityNowMs();
  const nonce = crypto.randomBytes(24).toString('hex');
  const expiresAtMs = now + 2 * 60 * 1000;
  const pubHash = crypto.createHash('sha256').update(params.publicKeyPem.trim()).digest('hex');
  const legacyTag = parseInt(pubHash.slice(0, 12), 16);

  // Enforce per-installation public-key pinning across current + previous HMAC keys
  const instHash = hashRateLimitIdentifier('login_inst', params.installationId);
  const pinKeys = getScopedHmacKeys('rl:inst_pin:', 'login_inst', params.installationId);
  if (hasUsableDb()) {
    try {
      const existingPin = await db.execute<{
        binding_fingerprint: string | null;
        record_type: string;
        window_started_at: string | number;
      }>(sql`
        SELECT binding_fingerprint, record_type, window_started_at
        FROM parent_rate_limits
        WHERE ${keyInSql(pinKeys)}
          AND record_type IN ('installation_binding', 'counter')
          AND expires_at > ${now}
        ORDER BY "key" ASC;
      `);
      const pinRows = (existingPin as any).rows ?? existingPin;
      for (const pinRow of pinRows) {
        const matches = pinRow.binding_fingerprint
          ? pinRow.binding_fingerprint === pubHash
          : Number(pinRow.window_started_at) === legacyTag;
        if (!matches) {
          logAuthSecurityEvent({ event: 'invalid_installation_proof', installationHash: instHash, reason: 'pub_key_mismatch' });
          return null;
        }
      }
    } catch {
      if (isProductionRateLimiting()) return null;
    }
  } else {
    for (const pk of pinKeys) {
      const pinned = memInstPinStore.get(pk);
      if (pinned && pinned.expiresAt > now && pinned.pubHash !== pubHash) {
        logAuthSecurityEvent({ event: 'invalid_installation_proof', installationHash: instHash, reason: 'pub_key_mismatch' });
        return null;
      }
    }
  }

  const payloadB64 = Buffer.from(
    JSON.stringify({ n: nonce, i: params.installationId, p: pubHash, o: params.operation, e: expiresAtMs }),
    'utf8',
  ).toString('base64url');
  const sig = signChallengePayload(payloadB64);
  return { challenge: `${payloadB64}.${sig}`, expiresAt: new Date(expiresAtMs).toISOString() };
}

class RollbackProofError extends Error {
  constructor() {
    super('Proof rejected; rollback transaction');
  }
}

export async function verifyInstallationEcdsaProof(params: {
  challenge: string;
  signatureBase64: string;
  publicKeyPem: string;
  installationId: string;
  operation: 'login' | 'recovery' | 'registration';
  rawIp?: string;
}): Promise<boolean> {
  if (!params.challenge || params.challenge.length > 1024) return false;
  if (!params.signatureBase64 || params.signatureBase64.length > 512) return false;

  const keyObj = validateEcP256PublicKey(params.publicKeyPem);
  if (!keyObj) return false;

  const parts = params.challenge.split('.');
  if (parts.length !== 2) return false;
  const [payloadB64, providedSig] = parts;
  if (!payloadB64 || !providedSig) return false;

  if (!verifyChallengePayloadSignature(payloadB64, providedSig)) return false;

  let parsed: { n?: string; i?: string; p?: string; o?: string; e?: number };
  try {
    parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return false;
  }

  const now = getSecurityNowMs();
  const pubHash = crypto.createHash('sha256').update(params.publicKeyPem.trim()).digest('hex');
  const legacyTag = parseInt(pubHash.slice(0, 12), 16);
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

  // 1. Verify ECDSA P-256 signature BEFORE mutating any DB binding or replay state
  try {
    const canonical = `${params.operation}|${params.installationId}|${params.challenge}`;
    const verifier = crypto.createVerify('SHA256');
    verifier.update(canonical);
    verifier.end();
    if (!verifier.verify(keyObj, Buffer.from(params.signatureBase64, 'base64'))) {
      return false;
    }
  } catch {
    return false;
  }

  // 2. Atomically reconcile/bind full 64-char SHA-256 fingerprint (with rolling 365d inactivity expiry) & consume nonce
  const instHash = hashRateLimitIdentifier('login_inst', params.installationId);
  const pinKeys = getScopedHmacKeys('rl:inst_pin:', 'login_inst', params.installationId);
  const pinKey = pinKeys[0]!;
  const replayKeys = getScopedHmacKeys('rl:challenge_used:', 'challenge', parsed.n);
  const replayKey = replayKeys[0]!;
  const nextBindingExpiry = now + INSTALLATION_BINDING_TTL_MS;

  if (hasUsableDb()) {
    try {
      return await db.transaction(async (tx) => {
        const pinRes = await tx.execute<{
          key: string;
          binding_fingerprint: string | null;
          record_type: string;
          window_started_at: string | number;
          expires_at: string | number;
        }>(sql`
          SELECT "key", binding_fingerprint, record_type, window_started_at, expires_at
          FROM parent_rate_limits
          WHERE ${keyInSql(pinKeys)}
            AND record_type IN ('installation_binding', 'counter')
          ORDER BY "key" ASC
          FOR UPDATE;
        `);
        const pinRows = ((pinRes as any).rows ?? pinRes).filter((r: any) => Number(r.expires_at) > now);

        if (pinRows.length > 0) {
          let earliestCreated = now;
          let maxExpires = 0;
          for (const r of pinRows) {
            const matches = r.binding_fingerprint
              ? r.binding_fingerprint === pubHash
              : Number(r.window_started_at) === legacyTag;
            if (!matches) {
              logAuthSecurityEvent({ event: 'invalid_installation_proof', installationHash: instHash, reason: 'pub_key_mismatch' });
              throw new RollbackProofError();
            }
            earliestCreated = Math.min(earliestCreated, Number(r.window_started_at || now));
            maxExpires = Math.max(maxExpires, Number(r.expires_at || 0));
          }
          const shouldRenew = maxExpires - now < INSTALLATION_BINDING_RENEWAL_THRESHOLD_MS;
          const targetExpiry = shouldRenew ? nextBindingExpiry : maxExpires;
          const hasCanonical = pinRows.some((r: any) => r.key === pinKey && r.record_type === 'installation_binding' && r.binding_fingerprint === pubHash);
          if (!hasCanonical || shouldRenew) {
            await tx.execute(sql`
              INSERT INTO parent_rate_limits (
                "key", "count", "window_started_at", "expires_at", "blocked_until",
                "record_type", "binding_fingerprint"
              )
              VALUES (
                ${pinKey}, 1, ${earliestCreated}, ${targetExpiry}, 0,
                'installation_binding', ${pubHash}
              )
              ON CONFLICT ("key") DO UPDATE
              SET "window_started_at" = LEAST(parent_rate_limits.window_started_at, ${earliestCreated}),
                  "expires_at" = ${targetExpiry},
                  "record_type" = 'installation_binding',
                  "binding_fingerprint" = ${pubHash};
            `);
          }
          const obsoletePins = pinKeys.filter((k) => k !== pinKey);
          if (obsoletePins.length > 0) {
            await tx.execute(sql`
              DELETE FROM parent_rate_limits
              WHERE ${keyInSql(obsoletePins)} AND record_type IN ('installation_binding', 'counter');
            `);
          }
        } else {
          if (params.rawIp) {
            const netIp = normalizeIpForRateLimit(params.rawIp);
            const bindCounter = await incrementWindowCounter(
              `rl:inst_bind_net:${hashRateLimitIdentifier('login_ip', netIp)}`,
              60 * 60 * 1000,
              now,
            );
            if (bindCounter.count > INSTALLATION_BINDING_CREATION_LIMIT_PER_HOUR) {
              logAuthSecurityEvent({ event: 'suspicious_installation', installationHash: instHash, reason: 'new_binding_budget_exceeded' });
              const retrySec = Math.max(1, Math.ceil((bindCounter.expiresAt - now) / 1000));
              throw new InstallationCapacityExceededError(retrySec);
            }
          }
          await tx.execute(sql`
            INSERT INTO parent_rate_limits (
              "key", "count", "window_started_at", "expires_at", "blocked_until",
              "record_type", "binding_fingerprint"
            )
            VALUES (
              ${pinKey}, 1, ${now}, ${nextBindingExpiry}, 0,
              'installation_binding', ${pubHash}
            )
            ON CONFLICT ("key") DO UPDATE
            SET "window_started_at" = ${now},
                "expires_at" = ${nextBindingExpiry},
                "record_type" = 'installation_binding',
                "binding_fingerprint" = ${pubHash}
            WHERE parent_rate_limits.expires_at <= ${now};
          `);
        }

        // Authoritative re-read & verification across ALL paths (prevents first-time / expired-binding races)
        const authRes = await tx.execute<{
          binding_fingerprint: string | null;
          record_type: string;
          expires_at: string | number;
        }>(sql`
          SELECT binding_fingerprint, record_type, expires_at
          FROM parent_rate_limits
          WHERE "key" = ${pinKey}
          FOR UPDATE;
        `);
        const authRow = (authRes as any).rows ? (authRes as any).rows[0] : (authRes as any)[0];
        if (
          !authRow ||
          authRow.record_type !== 'installation_binding' ||
          authRow.binding_fingerprint !== pubHash ||
          Number(authRow.expires_at) <= now
        ) {
          logAuthSecurityEvent({ event: 'invalid_installation_proof', installationHash: instHash, reason: 'pub_key_mismatch' });
          throw new RollbackProofError();
        }

        const existingReplay = await tx.execute<{ key: string }>(sql`
          SELECT "key" FROM parent_rate_limits
          WHERE ${keyInSql(replayKeys)} AND record_type = 'challenge_replay'
          LIMIT 1;
        `);
        const replayRows = (existingReplay as any).rows ?? existingReplay;
        if (replayRows.length > 0) {
          logAuthSecurityEvent({ event: 'replayed_installation_proof', installationHash: instHash });
          throw new RollbackProofError();
        }

        const inserted = await tx.execute(sql`
          INSERT INTO parent_rate_limits (
            "key", "count", "window_started_at", "expires_at", "blocked_until", "record_type"
          )
          VALUES (${replayKey}, 1, ${now}, ${parsed.e}, 0, 'challenge_replay')
          ON CONFLICT ("key") DO NOTHING
          RETURNING "key";
        `);
        const rows = (inserted as any).rows ?? (Array.isArray(inserted) ? inserted : []);
        if (rows.length === 0) {
          logAuthSecurityEvent({ event: 'replayed_installation_proof', installationHash: instHash });
          throw new RollbackProofError();
        }

        return true;
      });
    } catch (err) {
      if (err instanceof InstallationCapacityExceededError) {
        throw err;
      }
      if (err instanceof RollbackProofError) {
        return false;
      }
      return false;
    }
  }

  let existingMemPin: MemInstPin | undefined;
  for (const pk of pinKeys) {
    const p = memInstPinStore.get(pk);
    if (p && p.expiresAt > now) {
      if (p.pubHash !== pubHash) {
        logAuthSecurityEvent({ event: 'invalid_installation_proof', installationHash: instHash, reason: 'pub_key_mismatch' });
        return false;
      }
      existingMemPin = p;
    }
  }
  if (memChallengeStore.has(parsed.n)) {
    logAuthSecurityEvent({ event: 'replayed_installation_proof', installationHash: instHash });
    return false;
  }
  if (existingMemPin) {
    const shouldRenew = existingMemPin.expiresAt - now < INSTALLATION_BINDING_RENEWAL_THRESHOLD_MS;
    memInstPinStore.set(pinKey, {
      pubHash,
      createdAt: existingMemPin.createdAt,
      expiresAt: shouldRenew ? nextBindingExpiry : existingMemPin.expiresAt,
    });
    for (const pk of pinKeys) {
      if (pk !== pinKey) memInstPinStore.delete(pk);
    }
  } else {
    if (params.rawIp) {
      const netIp = normalizeIpForRateLimit(params.rawIp);
      const bindCounter = await incrementWindowCounter(
        `rl:inst_bind_net:${hashRateLimitIdentifier('login_ip', netIp)}`,
        60 * 60 * 1000,
        now,
      );
      if (bindCounter.count > INSTALLATION_BINDING_CREATION_LIMIT_PER_HOUR) {
        return false;
      }
    }
    memInstPinStore.set(pinKey, { pubHash, createdAt: now, expiresAt: nextBindingExpiry });
  }
  memChallengeStore.set(parsed.n, parsed.e);
  return true;
}

export async function checkRefreshSessionLimit(sessionFamilyId: string): Promise<{
  allowed: boolean;
  retryAfterSeconds?: number;
}> {
  const now = getSecurityNowMs();
  const key = `rl:refresh:sid:${hashRateLimitIdentifier('refresh_sid', sessionFamilyId)}`;
  const counter = await incrementWindowCounter(key, 60 * 1000, now);
  if (counter.count > 30) {
    return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((counter.expiresAt - now) / 1000)) };
  }
  return { allowed: true };
}

export async function recordInvalidRefreshAttempt(rawIp: string): Promise<{
  allowed: boolean;
  retryAfterSeconds?: number;
}> {
  const now = getSecurityNowMs();
  const netIp = normalizeIpForRateLimit(rawIp);
  const key = `rl:refresh:invalid:${hashRateLimitIdentifier('login_ip', netIp)}`;
  const counter = await incrementWindowCounter(key, 60 * 1000, now);
  if (counter.count > 60) {
    return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((counter.expiresAt - now) / 1000)) };
  }
  return { allowed: true };
}

// ---------------------------------------------------------------------------
// Forgot Password & OTP Verification Rate Limits / Risk Admission
// ---------------------------------------------------------------------------

export type RecoveryCooldownCategory = CooldownCategory | 'reset_grant' | 'capacity';

export interface RecoveryAdmissionResult {
  allowed: boolean;
  statusCode?: 429;
  code?: string;
  cooldownCategory?: RecoveryCooldownCategory;
  retryAfterSeconds?: number;
  retryAt?: string;
  serverTime: string;
  message?: string;
  riskLevel: 'low' | 'elevated' | 'high';
  requiresChallenge: boolean;
}

const FORGOT_ACCOUNT_WINDOWS = [
  { windowMs: 60 * 1000, max: 1, code: 'RESEND_COOLDOWN_ACTIVE', label: '60s resend interval' },
  { windowMs: 15 * 60 * 1000, max: 3, code: 'ACCOUNT_RECOVERY_RATE_LIMITED', label: '15-minute account limit' },
  { windowMs: 60 * 60 * 1000, max: 5, code: 'ACCOUNT_RECOVERY_RATE_LIMITED', label: 'hourly account limit' },
  { windowMs: 24 * 60 * 60 * 1000, max: 10, code: 'ACCOUNT_RECOVERY_DAILY_LIMITED', label: 'daily account limit' },
] as const;

const FORGOT_INSTALL_WINDOWS = [
  { windowMs: 15 * 60 * 1000, max: 5, code: 'INSTALLATION_RECOVERY_RATE_LIMITED', label: '15-minute installation limit' },
  { windowMs: 24 * 60 * 60 * 1000, max: 20, code: 'INSTALLATION_RECOVERY_DAILY_LIMITED', label: 'daily installation limit' },
] as const;

const ROLLING_24H_MS = 24 * 60 * 60 * 1000;
const FORGOT_NET_5M_RISK = parseBoundedPositiveInt(process.env.FORGOT_NET_5M_RISK, 30);
const FORGOT_NET_1H_RISK = parseBoundedPositiveInt(process.env.FORGOT_NET_1H_RISK, 100);
const FORGOT_NET_EMERGENCY_MAX = parseBoundedPositiveInt(process.env.FORGOT_NET_EMERGENCY_MAX, 300);

function canonicalRecoveryLockKey(kind: 'acct' | 'inst' | 'net', normalizedId: string): string {
  const digest = crypto.createHash('sha256').update(`recovery-lock:${kind}:${normalizedId}`).digest('hex').slice(0, 32);
  return `recovery-lock:${kind}:${digest}`;
}

/**
 * Acquires PostgreSQL transaction-scoped advisory locks in deterministic lexicographical order
 * across all participating recovery identities (account, installation, optional network).
 * Lock Hierarchy for Recovery Transactions:
 *   1. Sorted recovery advisory locks (this helper)
 *   2. Authoritative users row (FOR UPDATE)
 *   3. parent_rate_limits account/grant rows
 *   4. parent_verification_tokens rows (FOR UPDATE)
 *   5. parent_refresh_tokens updates
 */
export async function acquireRecoveryAdmissionLocksInTx(
  tx: { execute: typeof db.execute },
  params: { normalizedEmail?: string; installationId?: string; emergencyNetIp?: string },
): Promise<void> {
  if (!hasUsableDb()) return;
  const lockKeys: string[] = [];
  if (params.normalizedEmail) {
    lockKeys.push(canonicalRecoveryLockKey('acct', params.normalizedEmail.trim().toLowerCase()));
  }
  if (params.installationId) {
    lockKeys.push(canonicalRecoveryLockKey('inst', params.installationId.trim()));
  }
  if (params.emergencyNetIp) {
    lockKeys.push(canonicalRecoveryLockKey('net', normalizeIpForRateLimit(params.emergencyNetIp)));
  }
  lockKeys.sort();
  for (const lk of lockKeys) {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lk}, 0))`);
  }
}

async function readRollingEventTimestamps(
  eventPrefix: string,
  tags: string[],
  maxRetentionMs: number,
  now: number,
  maxScanLimit: number,
  executor: { execute: typeof db.execute } = db,
): Promise<number[]> {
  const cutoff = now - maxRetentionMs;
  const byEventId = new Map<string, number>();

  if (hasUsableDb()) {
    const patterns = tags.map((tag) => `${eventPrefix}:${tag}:%`);
    const likeConditions = patterns.map((pat) => sql`"key" LIKE ${pat}`);
    const res = await executor.execute<{ key: string; window_started_at: string | number }>(sql`
      SELECT "key", "window_started_at"
      FROM parent_rate_limits
      WHERE (${sql.join(likeConditions, sql` OR `)})
        AND "expires_at" > ${now}::bigint
        AND "window_started_at" > ${cutoff}::bigint
      ORDER BY "window_started_at" DESC
      LIMIT ${maxScanLimit};
    `);
    const rows = ((res as any).rows ?? res) as Array<{ key: string; window_started_at: string | number }>;
    for (const r of rows) {
      const ts = Number(r.window_started_at);
      const lastColon = r.key.lastIndexOf(':');
      const eventId = lastColon >= 0 ? r.key.slice(lastColon + 1) : r.key;
      if (!byEventId.has(eventId)) {
        byEventId.set(eventId, ts);
      }
    }
  } else {
    if (isProductionRateLimiting()) {
      throw new Error('Authoritative PostgreSQL rate-limit store unavailable');
    }
    for (const tag of tags) {
      const prefix = `${eventPrefix}:${tag}:`;
      for (const [k, slot] of memWindowStore.entries()) {
        if (k.startsWith(prefix) && slot.expiresAt > now && slot.windowStartedAt > cutoff) {
          const eventId = k.slice(prefix.length);
          if (!byEventId.has(eventId)) {
            byEventId.set(eventId, slot.windowStartedAt);
          }
        }
      }
    }
  }

  return Array.from(byEventId.values()).sort((a, b) => a - b);
}

async function insertRollingEvent(
  eventPrefix: string,
  tag: string,
  retentionMs: number,
  now: number,
  executor: { execute: typeof db.execute } = db,
): Promise<void> {
  const eventId = crypto.randomBytes(8).toString('hex');
  const key = `${eventPrefix}:${tag}:${eventId}`;
  const expiresAt = now + retentionMs;
  if (hasUsableDb()) {
    await executor.execute(sql`
      INSERT INTO parent_rate_limits ("key", "count", "window_started_at", "expires_at", "blocked_until", "record_type")
      VALUES (${key}, 1, ${now}::bigint, ${expiresAt}::bigint, 0::bigint, 'counter')
      ON CONFLICT ("key") DO NOTHING;
    `);
    return;
  }
  if (isProductionRateLimiting()) {
    throw new Error('Authoritative PostgreSQL rate-limit store unavailable');
  }
  memWindowStore.set(key, { count: 1, windowStartedAt: now, expiresAt, blockedUntil: 0 });
}

function evaluateRollingWindows(
  sortedTimestamps: number[],
  windows: ReadonlyArray<{ windowMs: number; max: number; code: string; label: string }>,
  now: number,
): { blocked: boolean; code?: string; label?: string; retryAtMs: number } {
  let latestRetryAtMs = 0;
  let blockingCode: string | undefined;
  let blockingLabel: string | undefined;

  for (const win of windows) {
    const windowCutoff = now - win.windowMs;
    const inWindow = sortedTimestamps.filter((ts) => ts > windowCutoff);
    if (inWindow.length >= win.max) {
      const oldestBlockingTs = inWindow[inWindow.length - win.max]!;
      const retryAtMs = oldestBlockingTs + win.windowMs;
      if (retryAtMs > latestRetryAtMs) {
        latestRetryAtMs = retryAtMs;
        blockingCode = win.code;
        blockingLabel = win.label;
      }
    }
  }

  return {
    blocked: latestRetryAtMs > now,
    code: blockingCode,
    label: blockingLabel,
    retryAtMs: latestRetryAtMs,
  };
}

async function evaluateNetworkRiskInternal(
  net5mPrefix: string,
  net1hPrefix: string,
  hmacScope: string,
  params: {
    rawIp: string;
    recordTraffic?: boolean;
    executor?: { execute: typeof db.execute };
  },
): Promise<{
  allowed: boolean;
  riskLevel: 'low' | 'elevated' | 'high';
  requiresChallenge: boolean;
  retryAfterSeconds?: number;
  retryAt?: string;
  serverTime: string;
}> {
  const now = getSecurityNowMs();
  const serverTime = new Date(now).toISOString();
  const executor = params.executor ?? db;
  const netIp = normalizeIpForRateLimit(params.rawIp);
  const net5mKeys = getScopedHmacKeys(net5mPrefix, hmacScope, netIp);
  const net1hKeys = getScopedHmacKeys(net1hPrefix, hmacScope, netIp);

  let emergencyMaxExp = 0;
  let emergencyCount = 0;
  for (const k of net5mKeys) {
    const slot = await readWindowCounter(k, now, executor);
    if (slot.count > emergencyCount) emergencyCount = slot.count;
    if (slot.expiresAt > emergencyMaxExp) emergencyMaxExp = slot.expiresAt;
  }

  if (emergencyCount >= FORGOT_NET_EMERGENCY_MAX) {
    const retryAfterSeconds = Math.max(1, Math.ceil((emergencyMaxExp - now) / 1000));
    return {
      allowed: false,
      riskLevel: 'high',
      requiresChallenge: true,
      retryAfterSeconds,
      retryAt: new Date(now + retryAfterSeconds * 1000).toISOString(),
      serverTime,
    };
  }

  let riskLevel: 'low' | 'elevated' | 'high' = 'low';
  let requiresChallenge = false;
  if (emergencyCount >= FORGOT_NET_5M_RISK) {
    riskLevel = 'high';
    requiresChallenge = true;
  } else {
    for (const k of net1hKeys) {
      const slot = await readWindowCounter(k, now, executor);
      if (slot.count >= FORGOT_NET_1H_RISK) {
        riskLevel = 'elevated';
        requiresChallenge = true;
      }
    }
  }

  if (params.recordTraffic) {
    const primaryNet5m = `${net5mPrefix}${hashRateLimitIdentifier(hmacScope, netIp)}`;
    const primaryNet1h = `${net1hPrefix}${hashRateLimitIdentifier(hmacScope, netIp)}`;
    await incrementWindowCounter(primaryNet5m, 5 * 60 * 1000, now, executor);
    await incrementWindowCounter(primaryNet1h, 60 * 60 * 1000, now, executor);
  }

  return { allowed: true, riskLevel, requiresChallenge, serverTime };
}

export async function evaluateRecoveryNetworkRisk(params: {
  rawIp: string;
  recordTraffic?: boolean;
  executor?: { execute: typeof db.execute };
}) {
  return evaluateNetworkRiskInternal('rl:forgot:net5m:', 'rl:forgot:net1h:', 'forgot_net', params);
}

export async function evaluateRegistrationNetworkRisk(params: {
  rawIp: string;
  recordTraffic?: boolean;
  executor?: { execute: typeof db.execute };
}) {
  return evaluateNetworkRiskInternal('rl:register:net5m:', 'rl:register:net1h:', 'register_net', params);
}

export async function admitPasswordResetSend(params: {
  normalizedEmail: string;
  rawIp: string;
  installationId?: string;
  proofVerified?: boolean;
  txExecutor?: { execute: typeof db.execute };
}): Promise<RecoveryAdmissionResult> {
  const now = getSecurityNowMs();
  const serverTime = new Date(now).toISOString();
  const executor = params.txExecutor ?? db;

  // 1. Re-evaluate network risk & emergency ceiling inside authoritative transaction
  const netRisk = await evaluateRecoveryNetworkRisk({
    rawIp: params.rawIp,
    recordTraffic: false,
    executor,
  });
  if (!netRisk.allowed) {
    return {
      allowed: false,
      statusCode: 429,
      code: 'NETWORK_EMERGENCY_RATE_LIMITED',
      cooldownCategory: 'network',
      retryAfterSeconds: netRisk.retryAfterSeconds,
      retryAt: netRisk.retryAt,
      serverTime,
      message: `Too many password reset requests from your network. Please try again in ${netRisk.retryAfterSeconds}s.`,
      riskLevel: 'high',
      requiresChallenge: true,
    };
  }
  if (netRisk.requiresChallenge && !params.proofVerified) {
    return {
      allowed: false,
      code: 'CHALLENGE_REQUIRED',
      serverTime,
      riskLevel: netRisk.riskLevel,
      requiresChallenge: true,
    };
  }

  // 2. Account rolling windows (1/60s, 3/15m, 5/60m, 10/24h) with HMAC rotation continuity
  const acctTags = getScopedHmacKeys('', 'forgot_acct', params.normalizedEmail);
  const acctEvents = await readRollingEventTimestamps('rl:forgot:event:acct', acctTags, ROLLING_24H_MS, now, 32, executor);
  const acctEval = evaluateRollingWindows(acctEvents, FORGOT_ACCOUNT_WINDOWS, now);

  // Also respect any pre-existing fixed-window account block during transition
  let legacyAcctBlockedUntil = 0;
  for (const suffix of ['60s', '15m', '60m', '24h'] as const) {
    const legacyKeys = getScopedHmacKeys(`rl:forgot:acct:${suffix}:`, 'forgot_acct', params.normalizedEmail);
    const maxForSuffix = suffix === '60s' ? 1 : suffix === '15m' ? 3 : suffix === '60m' ? 5 : 10;
    for (const lk of legacyKeys) {
      const slot = await readWindowCounter(lk, now, executor);
      if (slot.count >= maxForSuffix && slot.expiresAt > legacyAcctBlockedUntil) {
        legacyAcctBlockedUntil = slot.expiresAt;
      }
    }
  }

  // 3. Installation rolling windows (5/15m, 20/24h) with HMAC rotation continuity
  let instEval: { blocked: boolean; code?: string; label?: string; retryAtMs: number } = { blocked: false, retryAtMs: 0 };
  let instTags: string[] = [];
  if (params.installationId) {
    instTags = getScopedHmacKeys('', 'forgot_inst', params.installationId);
    const instEvents = await readRollingEventTimestamps('rl:forgot:event:inst', instTags, ROLLING_24H_MS, now, 48, executor);
    instEval = evaluateRollingWindows(instEvents, FORGOT_INSTALL_WINDOWS, now);
  }

  const acctBlockedUntil = Math.max(acctEval.retryAtMs, legacyAcctBlockedUntil);
  const instBlockedUntil = instEval.retryAtMs;
  const maxBlockedUntil = Math.max(acctBlockedUntil, instBlockedUntil);

  if (maxBlockedUntil > now) {
    const retryAfterSeconds = Math.max(1, Math.ceil((maxBlockedUntil - now) / 1000));
    const retryAt = new Date(maxBlockedUntil).toISOString();
    if (acctBlockedUntil >= instBlockedUntil) {
      const code = acctEval.code || 'ACCOUNT_RECOVERY_RATE_LIMITED';
      return {
        allowed: false,
        statusCode: 429,
        code,
        cooldownCategory: 'account',
        retryAfterSeconds,
        retryAt,
        serverTime,
        message:
          code === 'RESEND_COOLDOWN_ACTIVE'
            ? `Please wait ${retryAfterSeconds}s before requesting another verification code.`
            : `Too many password reset requests for this account (${acctEval.label || 'account limit'}). Please try again in ${retryAfterSeconds}s.`,
        riskLevel: netRisk.riskLevel,
        requiresChallenge: false,
      };
    }
    return {
      allowed: false,
      statusCode: 429,
      code: instEval.code || 'INSTALLATION_RECOVERY_RATE_LIMITED',
      cooldownCategory: 'installation',
      retryAfterSeconds,
      retryAt,
      serverTime,
      message: `Too many password reset requests from this device (${instEval.label || 'device limit'}). Please try again in ${retryAfterSeconds}s.`,
      riskLevel: 'elevated',
      requiresChallenge: false,
    };
  }

  // 4. All checks passed -> atomically commit one account event and one installation event under canonical current tag
  await insertRollingEvent('rl:forgot:event:acct', acctTags[0]!, ROLLING_24H_MS, now, executor);
  if (params.installationId && instTags[0]) {
    await insertRollingEvent('rl:forgot:event:inst', instTags[0], ROLLING_24H_MS, now, executor);
  }

  return {
    allowed: true,
    serverTime,
    riskLevel: netRisk.riskLevel,
    requiresChallenge: netRisk.requiresChallenge,
  };
}

export async function admitEmailVerificationSend(params: {
  normalizedEmail: string;
  rawIp: string;
  installationId?: string;
  txExecutor?: { execute: typeof db.execute };
}): Promise<RecoveryAdmissionResult> {
  const now = getSecurityNowMs();
  const serverTime = new Date(now).toISOString();
  const executor = params.txExecutor ?? db;

  const acctTags = getScopedHmacKeys('', 'email_verify_acct', params.normalizedEmail);
  const acctEvents = await readRollingEventTimestamps('rl:email_verify:event:acct', acctTags, ROLLING_24H_MS, now, 32, executor);
  const acctEval = evaluateRollingWindows(acctEvents, FORGOT_ACCOUNT_WINDOWS, now);

  let instEval: { blocked: boolean; code?: string; label?: string; retryAtMs: number } = { blocked: false, retryAtMs: 0 };
  let instTags: string[] = [];
  if (params.installationId) {
    instTags = getScopedHmacKeys('', 'email_verify_inst', params.installationId);
    const instEvents = await readRollingEventTimestamps('rl:email_verify:event:inst', instTags, ROLLING_24H_MS, now, 48, executor);
    instEval = evaluateRollingWindows(instEvents, FORGOT_INSTALL_WINDOWS, now);
  }

  const maxBlockedUntil = Math.max(acctEval.retryAtMs, instEval.retryAtMs);
  if (maxBlockedUntil > now) {
    const retryAfterSeconds = Math.max(1, Math.ceil((maxBlockedUntil - now) / 1000));
    const retryAt = new Date(maxBlockedUntil).toISOString();
    if (acctEval.retryAtMs >= instEval.retryAtMs) {
      const code = acctEval.code || 'ACCOUNT_VERIFICATION_RATE_LIMITED';
      return {
        allowed: false,
        statusCode: 429,
        code,
        cooldownCategory: 'account',
        retryAfterSeconds,
        retryAt,
        serverTime,
        message:
          code === 'RESEND_COOLDOWN_ACTIVE'
            ? `Please wait ${retryAfterSeconds}s before requesting another verification code.`
            : `Too many verification code requests for this account (${acctEval.label || 'account limit'}). Please try again in ${retryAfterSeconds}s.`,
        riskLevel: 'low',
        requiresChallenge: false,
      };
    }
    return {
      allowed: false,
      statusCode: 429,
      code: instEval.code || 'INSTALLATION_VERIFICATION_RATE_LIMITED',
      cooldownCategory: 'installation',
      retryAfterSeconds,
      retryAt,
      serverTime,
      message: `Too many verification code requests from this device (${instEval.label || 'device limit'}). Please try again in ${retryAfterSeconds}s.`,
      riskLevel: 'elevated',
      requiresChallenge: false,
    };
  }

  await insertRollingEvent('rl:email_verify:event:acct', acctTags[0]!, ROLLING_24H_MS, now, executor);
  if (params.installationId && instTags[0]) {
    await insertRollingEvent('rl:email_verify:event:inst', instTags[0], ROLLING_24H_MS, now, executor);
  }

  return { allowed: true, serverTime, riskLevel: 'low', requiresChallenge: false };
}

const ROLLING_7D_MS = 7 * 24 * 60 * 60 * 1000;
const REGISTER_ACCOUNT_WINDOWS = [
  { windowMs: 15 * 60 * 1000, max: 3, code: 'ACCOUNT_REGISTRATION_RATE_LIMITED', label: '15-minute registration limit' },
  { windowMs: 24 * 60 * 60 * 1000, max: 10, code: 'ACCOUNT_REGISTRATION_DAILY_LIMITED', label: 'daily registration limit' },
] as const;
const REGISTER_INSTALL_REQUEST_WINDOWS = [
  { windowMs: 15 * 60 * 1000, max: 10, code: 'INSTALLATION_REGISTRATION_RATE_LIMITED', label: '15-minute device registration limit' },
] as const;
const REGISTER_INSTALL_CREATED_WINDOWS = [
  { windowMs: 24 * 60 * 60 * 1000, max: 3, code: 'INSTALLATION_ACCOUNT_CREATION_DAILY_LIMITED', label: 'daily new-account limit' },
  { windowMs: 7 * 24 * 60 * 60 * 1000, max: 5, code: 'INSTALLATION_ACCOUNT_CREATION_WEEKLY_LIMITED', label: '7-day new-account limit' },
] as const;

export async function checkRegistrationCreatedQuota(
  installationId: string,
  executor: { execute: typeof db.execute } = db,
): Promise<{ allowed: boolean; code?: string; label?: string; retryAfterSeconds?: number; retryAt?: string }> {
  const now = getSecurityNowMs();
  const createdTags = getScopedHmacKeys('', 'register_inst_created', installationId);
  const createdEvents = await readRollingEventTimestamps(
    'rl:register:event:inst_created',
    createdTags,
    ROLLING_7D_MS,
    now,
    32,
    executor,
  );
  const createdEval = evaluateRollingWindows(createdEvents, REGISTER_INSTALL_CREATED_WINDOWS, now);
  if (createdEval.blocked) {
    const retryAfterSeconds = Math.max(1, Math.ceil((createdEval.retryAtMs - now) / 1000));
    return {
      allowed: false,
      code: createdEval.code,
      label: createdEval.label,
      retryAfterSeconds,
      retryAt: new Date(createdEval.retryAtMs).toISOString(),
    };
  }
  return { allowed: true };
}

export async function recordSuccessfulRegistrationAccount(
  installationId: string,
  executor: { execute: typeof db.execute } = db,
): Promise<void> {
  const now = getSecurityNowMs();
  const createdTags = getScopedHmacKeys('', 'register_inst_created', installationId);
  await insertRollingEvent('rl:register:event:inst_created', createdTags[0]!, ROLLING_7D_MS, now, executor);
}

export async function admitRegistrationRequest(params: {
  normalizedEmail: string;
  rawIp: string;
  installationId?: string;
  proofVerified?: boolean;
  txExecutor?: { execute: typeof db.execute };
}): Promise<RecoveryAdmissionResult> {
  const now = getSecurityNowMs();
  const serverTime = new Date(now).toISOString();
  const executor = params.txExecutor ?? db;

  const netRisk = await evaluateRegistrationNetworkRisk({
    rawIp: params.rawIp,
    recordTraffic: false,
    executor,
  });
  if (!netRisk.allowed) {
    return {
      allowed: false,
      statusCode: 429,
      code: 'NETWORK_EMERGENCY_RATE_LIMITED',
      cooldownCategory: 'network',
      retryAfterSeconds: netRisk.retryAfterSeconds,
      retryAt: netRisk.retryAt,
      serverTime,
      message: `Too many registration requests from your network. Please try again in ${netRisk.retryAfterSeconds}s.`,
      riskLevel: 'high',
      requiresChallenge: true,
    };
  }
  if (netRisk.requiresChallenge && !params.proofVerified) {
    return {
      allowed: false,
      code: 'CHALLENGE_REQUIRED',
      serverTime,
      riskLevel: netRisk.riskLevel,
      requiresChallenge: true,
    };
  }

  const acctTags = getScopedHmacKeys('', 'register_acct', params.normalizedEmail);
  const acctEvents = await readRollingEventTimestamps('rl:register:event:acct', acctTags, ROLLING_24H_MS, now, 32, executor);
  const acctEval = evaluateRollingWindows(acctEvents, REGISTER_ACCOUNT_WINDOWS, now);

  let instReqEval: { blocked: boolean; code?: string; label?: string; retryAtMs: number } = { blocked: false, retryAtMs: 0 };
  let instCreatedEval: { blocked: boolean; code?: string; label?: string; retryAtMs: number } = { blocked: false, retryAtMs: 0 };
  let instReqTags: string[] = [];
  if (params.installationId) {
    instReqTags = getScopedHmacKeys('', 'register_inst_req', params.installationId);
    const instReqEvents = await readRollingEventTimestamps('rl:register:event:inst_req', instReqTags, ROLLING_24H_MS, now, 32, executor);
    instReqEval = evaluateRollingWindows(instReqEvents, REGISTER_INSTALL_REQUEST_WINDOWS, now);

    const createdTags = getScopedHmacKeys('', 'register_inst_created', params.installationId);
    const createdEvents = await readRollingEventTimestamps('rl:register:event:inst_created', createdTags, ROLLING_7D_MS, now, 32, executor);
    instCreatedEval = evaluateRollingWindows(createdEvents, REGISTER_INSTALL_CREATED_WINDOWS, now);
  }

  const instBlockedUntil = Math.max(instReqEval.retryAtMs, instCreatedEval.retryAtMs);
  const maxBlockedUntil = Math.max(acctEval.retryAtMs, instBlockedUntil);
  if (maxBlockedUntil > now) {
    const retryAfterSeconds = Math.max(1, Math.ceil((maxBlockedUntil - now) / 1000));
    const retryAt = new Date(maxBlockedUntil).toISOString();
    if (acctEval.retryAtMs >= instBlockedUntil) {
      return {
        allowed: false,
        statusCode: 429,
        code: acctEval.code || 'ACCOUNT_REGISTRATION_RATE_LIMITED',
        cooldownCategory: 'account',
        retryAfterSeconds,
        retryAt,
        serverTime,
        message: `Too many registration requests for this email (${acctEval.label || 'account limit'}). Please try again in ${retryAfterSeconds}s.`,
        riskLevel: netRisk.riskLevel,
        requiresChallenge: false,
      };
    }
    const instCode = instCreatedEval.retryAtMs >= instReqEval.retryAtMs
      ? (instCreatedEval.code || 'INSTALLATION_ACCOUNT_CREATION_DAILY_LIMITED')
      : (instReqEval.code || 'INSTALLATION_REGISTRATION_RATE_LIMITED');
    const instLabel = instCreatedEval.retryAtMs >= instReqEval.retryAtMs ? instCreatedEval.label : instReqEval.label;
    return {
      allowed: false,
      statusCode: 429,
      code: instCode,
      cooldownCategory: 'installation',
      retryAfterSeconds,
      retryAt,
      serverTime,
      message: `Too many registration requests from this device (${instLabel || 'device limit'}). Please try again in ${retryAfterSeconds}s.`,
      riskLevel: 'elevated',
      requiresChallenge: false,
    };
  }

  await insertRollingEvent('rl:register:event:acct', acctTags[0]!, ROLLING_24H_MS, now, executor);
  if (params.installationId && instReqTags[0]) {
    await insertRollingEvent('rl:register:event:inst_req', instReqTags[0], ROLLING_24H_MS, now, executor);
  }

  return {
    allowed: true,
    serverTime,
    riskLevel: netRisk.riskLevel,
    requiresChallenge: netRisk.requiresChallenge,
  };
}

const memInFlightRegTokens = new Map<string, string>();

export async function reserveRegistrationInFlight(
  normalizedEmail: string,
  reservationToken: string,
  ttlMs = 30_000,
  executor: { execute: typeof db.execute } = db,
): Promise<boolean> {
  const now = getSecurityNowMs();
  const key = `rl:register:inflight:${hashRateLimitIdentifier('register_acct', normalizedEmail)}`;
  const expiresAt = now + ttlMs;
  if (hasUsableDb()) {
    const res = await executor.execute<{ binding_fingerprint: string | null }>(sql`
      INSERT INTO parent_rate_limits (
        "key", "count", "window_started_at", "expires_at", "blocked_until", "record_type", "binding_fingerprint"
      )
      VALUES (${key}, 1, ${now}::bigint, ${expiresAt}::bigint, 0::bigint, 'counter', ${reservationToken})
      ON CONFLICT ("key") DO UPDATE
      SET
        "window_started_at" = CASE WHEN parent_rate_limits.expires_at <= ${now}::bigint THEN ${now}::bigint ELSE parent_rate_limits.window_started_at END,
        "expires_at" = CASE WHEN parent_rate_limits.expires_at <= ${now}::bigint THEN ${expiresAt}::bigint ELSE parent_rate_limits.expires_at END,
        "binding_fingerprint" = CASE WHEN parent_rate_limits.expires_at <= ${now}::bigint THEN ${reservationToken} ELSE parent_rate_limits.binding_fingerprint END
      RETURNING "binding_fingerprint";
    `);
    const row = (res as any).rows ? (res as any).rows[0] : (res as any)[0];
    return row?.binding_fingerprint === reservationToken;
  }
  const existing = memWindowStore.get(key);
  if (existing && existing.expiresAt > now) {
    return false;
  }
  memWindowStore.set(key, { count: 1, windowStartedAt: now, expiresAt, blockedUntil: 0 });
  memInFlightRegTokens.set(key, reservationToken);
  return true;
}

export async function validateRegistrationInFlight(
  normalizedEmail: string,
  reservationToken: string,
  executor: { execute: typeof db.execute } = db,
): Promise<boolean> {
  const now = getSecurityNowMs();
  const key = `rl:register:inflight:${hashRateLimitIdentifier('register_acct', normalizedEmail)}`;
  if (hasUsableDb()) {
    const res = await executor.execute<{ binding_fingerprint: string | null }>(sql`
      SELECT "binding_fingerprint" FROM parent_rate_limits
      WHERE "key" = ${key} AND "expires_at" > ${now}::bigint
      LIMIT 1;
    `);
    const row = (res as any).rows ? (res as any).rows[0] : (res as any)[0];
    return row?.binding_fingerprint === reservationToken;
  }
  const existing = memWindowStore.get(key);
  return Boolean(existing && existing.expiresAt > now && memInFlightRegTokens.get(key) === reservationToken);
}

export async function releaseRegistrationInFlight(
  normalizedEmail: string,
  reservationToken: string,
  executor: { execute: typeof db.execute } = db,
): Promise<void> {
  const key = `rl:register:inflight:${hashRateLimitIdentifier('register_acct', normalizedEmail)}`;
  if (hasUsableDb()) {
    await executor.execute(sql`
      DELETE FROM parent_rate_limits
      WHERE "key" = ${key} AND "binding_fingerprint" = ${reservationToken};
    `).catch(() => {});
    return;
  }
  if (memInFlightRegTokens.get(key) === reservationToken) {
    memInFlightRegTokens.delete(key);
    memWindowStore.delete(key);
  }
}

async function checkOtpVerifyAdmissionInternal(
  ns: 'forgot' | 'email_verify',
  normalizedEmail: string,
  executor: { execute: typeof db.execute } = db,
): Promise<{
  allowed: boolean;
  statusCode?: 429;
  code?: string;
  cooldownCategory?: RecoveryCooldownCategory;
  retryAfterSeconds?: number;
  retryAt?: string;
  serverTime: string;
  message?: string;
}> {
  const now = getSecurityNowMs();
  const serverTime = new Date(now).toISOString();
  const scope = ns === 'forgot' ? 'forgot_otp_fail' : 'email_verify_otp_fail';
  const tags = getScopedHmacKeys('', scope, normalizedEmail);
  const blockKeys = getScopedHmacKeys(`rl:${ns}:otp_block:`, scope, normalizedEmail);
  const legacyKeys30m = ns === 'forgot' ? getScopedHmacKeys('rl:forgot:otp_fail:30m:', scope, normalizedEmail) : [];
  const legacyKeys24h = ns === 'forgot' ? getScopedHmacKeys('rl:forgot:otp_fail:24h:', scope, normalizedEmail) : [];

  const blockedUntil30m = Math.max(
    await readInstallationBlock(blockKeys, now, executor),
    ...(legacyKeys30m.length ? [await readInstallationBlock(legacyKeys30m, now, executor)] : [0]),
    ...(legacyKeys24h.length ? [await readInstallationBlock(legacyKeys24h, now, executor)] : [0]),
  );

  const failEvents = await readRollingEventTimestamps(`rl:${ns}:event:otp_fail`, tags, ROLLING_24H_MS, now, 48, executor);
  const dailyEval = evaluateRollingWindows(
    failEvents,
    [{ windowMs: ROLLING_24H_MS, max: 20, code: 'OTP_VERIFY_DAILY_LIMITED', label: 'daily OTP verification limit' }],
    now,
  );

  const effectiveBlockedUntil = Math.max(blockedUntil30m, dailyEval.retryAtMs);
  if (effectiveBlockedUntil > now) {
    const retryAfterSeconds = Math.max(1, Math.ceil((effectiveBlockedUntil - now) / 1000));
    const isDaily = dailyEval.retryAtMs > blockedUntil30m;
    return {
      allowed: false,
      statusCode: 429,
      code: isDaily ? 'OTP_VERIFY_DAILY_LIMITED' : 'OTP_VERIFY_COOLDOWN_ACTIVE',
      cooldownCategory: 'account',
      retryAfterSeconds,
      retryAt: new Date(effectiveBlockedUntil).toISOString(),
      serverTime,
      message: `Too many incorrect verification code attempts. Please try again in ${retryAfterSeconds}s.`,
    };
  }
  return { allowed: true, serverTime };
}

export async function checkResetOtpVerifyAdmission(
  normalizedEmail: string,
  executor: { execute: typeof db.execute } = db,
) {
  return checkOtpVerifyAdmissionInternal('forgot', normalizedEmail, executor);
}

export async function checkEmailVerifyOtpAdmission(
  normalizedEmail: string,
  executor: { execute: typeof db.execute } = db,
) {
  return checkOtpVerifyAdmissionInternal('email_verify', normalizedEmail, executor);
}

async function recordOtpFailureInternal(
  ns: 'forgot' | 'email_verify',
  normalizedEmail: string,
  executor: { execute: typeof db.execute } = db,
): Promise<{ blockedUntil: number; retryAfterSeconds: number; code?: string }> {
  const now = getSecurityNowMs();
  const scope = ns === 'forgot' ? 'forgot_otp_fail' : 'email_verify_otp_fail';
  const tags = getScopedHmacKeys('', scope, normalizedEmail);
  const primaryTag = tags[0]!;
  await insertRollingEvent(`rl:${ns}:event:otp_fail`, primaryTag, ROLLING_24H_MS, now, executor);

  const failEvents = await readRollingEventTimestamps(`rl:${ns}:event:otp_fail`, tags, ROLLING_24H_MS, now, 48, executor);
  const count30m = failEvents.filter((ts) => ts > now - 30 * 60 * 1000).length;
  const dailyEval = evaluateRollingWindows(
    failEvents,
    [{ windowMs: ROLLING_24H_MS, max: 20, code: 'OTP_VERIFY_DAILY_LIMITED', label: 'daily OTP verification limit' }],
    now,
  );

  let blockedUntil30m = 0;
  if (count30m >= 9) {
    const blockKey = `rl:${ns}:otp_block:${primaryTag}`;
    const nextBlock = now + 30 * 60 * 1000;
    if (hasUsableDb()) {
      const res = await executor.execute<{ blocked_until: string | number }>(sql`
        INSERT INTO parent_rate_limits ("key", "count", "window_started_at", "expires_at", "blocked_until", "record_type")
        VALUES (${blockKey}, ${count30m}, ${now}::bigint, ${nextBlock}::bigint, ${nextBlock}::bigint, 'counter')
        ON CONFLICT ("key") DO UPDATE
        SET
          "count" = ${count30m},
          "blocked_until" = GREATEST(parent_rate_limits.blocked_until, ${nextBlock}::bigint),
          "expires_at" = GREATEST(parent_rate_limits.expires_at, ${nextBlock}::bigint)
        RETURNING "blocked_until";
      `);
      const row = (res as any).rows ? (res as any).rows[0] : (res as any)[0];
      blockedUntil30m = Number(row?.blocked_until || nextBlock);
    } else {
      const existing = memWindowStore.get(blockKey);
      blockedUntil30m = Math.max(existing?.blockedUntil ?? 0, nextBlock);
      memWindowStore.set(blockKey, { count: count30m, windowStartedAt: now, expiresAt: blockedUntil30m, blockedUntil: blockedUntil30m });
    }
  }

  const effectiveBlockedUntil = Math.max(blockedUntil30m, dailyEval.retryAtMs);
  if (effectiveBlockedUntil > now) {
    const retryAfterSeconds = Math.max(1, Math.ceil((effectiveBlockedUntil - now) / 1000));
    return {
      blockedUntil: effectiveBlockedUntil,
      retryAfterSeconds,
      code: dailyEval.retryAtMs > blockedUntil30m ? 'OTP_VERIFY_DAILY_LIMITED' : 'OTP_VERIFY_COOLDOWN_ACTIVE',
    };
  }
  return { blockedUntil: 0, retryAfterSeconds: 0 };
}

export async function recordResetOtpFailure(
  normalizedEmail: string,
  executor: { execute: typeof db.execute } = db,
) {
  return recordOtpFailureInternal('forgot', normalizedEmail, executor);
}

export async function recordEmailVerifyOtpFailure(
  normalizedEmail: string,
  executor: { execute: typeof db.execute } = db,
) {
  return recordOtpFailureInternal('email_verify', normalizedEmail, executor);
}

export async function checkAndConsumeResetGrantQuota(
  grantId: string,
  executor: { execute: typeof db.execute } = db,
): Promise<{ allowed: boolean; retryAfterSeconds?: number; retryAt?: string; serverTime: string }> {
  const now = getSecurityNowMs();
  const serverTime = new Date(now).toISOString();
  const key = `rl:forgot:grant_quota:${grantId}`;
  const counter = await incrementWindowCounter(key, 5 * 60 * 1000, now, executor);
  if (counter.count > 5) {
    const retryAfterSeconds = Math.max(1, Math.ceil((counter.expiresAt - now) / 1000));
    return {
      allowed: false,
      retryAfterSeconds,
      retryAt: new Date(counter.expiresAt).toISOString(),
      serverTime,
    };
  }
  return { allowed: true, serverTime };
}

const memInFlightResetTokens = new Map<string, string>();

export async function reserveResetGrantInFlight(
  grantId: string,
  reservationToken: string,
  ttlMs = 30_000,
  executor: { execute: typeof db.execute } = db,
): Promise<boolean> {
  const now = getSecurityNowMs();
  const key = `rl:forgot:reset_inflight:${grantId}`;
  const expiresAt = now + ttlMs;
  if (hasUsableDb()) {
    const res = await executor.execute<{ binding_fingerprint: string | null }>(sql`
      INSERT INTO parent_rate_limits (
        "key", "count", "window_started_at", "expires_at", "blocked_until", "record_type", "binding_fingerprint"
      )
      VALUES (${key}, 1, ${now}::bigint, ${expiresAt}::bigint, 0::bigint, 'counter', ${reservationToken})
      ON CONFLICT ("key") DO UPDATE
      SET
        "window_started_at" = CASE WHEN parent_rate_limits.expires_at <= ${now}::bigint THEN ${now}::bigint ELSE parent_rate_limits.window_started_at END,
        "expires_at" = CASE WHEN parent_rate_limits.expires_at <= ${now}::bigint THEN ${expiresAt}::bigint ELSE parent_rate_limits.expires_at END,
        "binding_fingerprint" = CASE WHEN parent_rate_limits.expires_at <= ${now}::bigint THEN ${reservationToken} ELSE parent_rate_limits.binding_fingerprint END
      RETURNING "binding_fingerprint";
    `);
    const row = (res as any).rows ? (res as any).rows[0] : (res as any)[0];
    return row?.binding_fingerprint === reservationToken;
  }
  const existing = memWindowStore.get(key);
  if (existing && existing.expiresAt > now) {
    return false;
  }
  memWindowStore.set(key, { count: 1, windowStartedAt: now, expiresAt, blockedUntil: 0 });
  memInFlightResetTokens.set(key, reservationToken);
  return true;
}

export async function validateResetGrantInFlight(
  grantId: string,
  reservationToken: string,
  executor: { execute: typeof db.execute } = db,
): Promise<boolean> {
  const now = getSecurityNowMs();
  const key = `rl:forgot:reset_inflight:${grantId}`;
  if (hasUsableDb()) {
    const res = await executor.execute<{ binding_fingerprint: string | null }>(sql`
      SELECT "binding_fingerprint" FROM parent_rate_limits
      WHERE "key" = ${key} AND "expires_at" > ${now}::bigint
      LIMIT 1;
    `);
    const row = (res as any).rows ? (res as any).rows[0] : (res as any)[0];
    return row?.binding_fingerprint === reservationToken;
  }
  const existing = memWindowStore.get(key);
  return Boolean(existing && existing.expiresAt > now && memInFlightResetTokens.get(key) === reservationToken);
}

export async function releaseResetGrantInFlight(
  grantId: string,
  reservationToken: string,
  executor: { execute: typeof db.execute } = db,
): Promise<void> {
  const key = `rl:forgot:reset_inflight:${grantId}`;
  if (hasUsableDb()) {
    await executor.execute(sql`
      DELETE FROM parent_rate_limits
      WHERE "key" = ${key} AND "binding_fingerprint" = ${reservationToken};
    `).catch(() => {});
    return;
  }
  if (memInFlightResetTokens.get(key) === reservationToken) {
    memInFlightResetTokens.delete(key);
    memWindowStore.delete(key);
  }
}
