import type { QueryResult, QueryResultRow } from 'pg';
import { pool } from '../db';
import { FastifyInstance } from 'fastify';

/**
 * Maintenance service for parent authentication database tables:
 * - parent_rate_limits
 * - parent_refresh_tokens
 * - parent_verification_tokens
 *
 * Provides safe, bounded batch cleanup, advisory lock coordination,
 * and retention policy enforcement.
 */

export interface MaintenanceQuerier {
  query<T extends QueryResultRow = any>(
    text: string,
    values?: any[]
  ): Promise<Pick<QueryResult<T>, 'rows' | 'rowCount'>>;
}

export interface MaintenanceClient extends MaintenanceQuerier {
  release(destroy?: boolean | Error): void;
}

export interface MaintenancePool extends MaintenanceQuerier {
  connect(): Promise<MaintenanceClient>;
  ending?: boolean;
  ended?: boolean;
}

export type MaintenanceStatus =
  | 'success'
  | 'no_op'
  | 'partial'
  | 'failed'
  | 'lock_contention'
  | 'shutdown';

export type MaintenanceTableName =
  | 'parent_rate_limits'
  | 'parent_refresh_tokens'
  | 'parent_verification_tokens';

export type MaintenanceStepStatus = 'success' | 'no_op' | 'partial' | 'failed' | 'skipped';

export type MaintenanceErrorStage = 'connect' | 'lock' | 'prune' | 'unlock' | 'shutdown';

export interface MaintenanceErrorDetail {
  stage: MaintenanceErrorStage;
  table?: MaintenanceTableName;
  message: string;
  code?: string;
  batchesCompleted?: number;
}

export interface MaintenanceTableReport {
  table: MaintenanceTableName;
  status: MaintenanceStepStatus;
  deletedCount: number;
  batchesCompleted: number;
  error?: MaintenanceErrorDetail;
}

export interface MaintenanceReport {
  rateLimitsPruned: number;
  refreshTokensPruned: number;
  verificationTokensPruned: number;
  durationMs: number;
  timestamp: string;
  status: MaintenanceStatus;
  totalPruned: number;
  lockAcquired: boolean;
  lockReleased: boolean | null;
  aborted: boolean;
  tables: {
    rateLimits: MaintenanceTableReport;
    refreshTokens: MaintenanceTableReport;
    verificationTokens: MaintenanceTableReport;
  };
  errors: MaintenanceErrorDetail[];
}

export type AuthMaintenanceReport = MaintenanceReport;

export interface BoundedMaintenanceOptions {
  batchSize?: number;
  maxBatches?: number;
  querier?: MaintenanceQuerier;
  signal?: AbortSignal;
  isShuttingDown?: () => boolean;
}

export interface AuthMaintenanceRunOptions extends BoundedMaintenanceOptions {
  pool?: MaintenancePool;
}

export class AuthMaintenanceStepError extends Error {
  readonly table: MaintenanceTableName;
  readonly deletedCount: number;
  readonly batchesCompleted: number;
  readonly code?: string;
  override readonly cause?: unknown;

  constructor(params: {
    table: MaintenanceTableName;
    deletedCount: number;
    batchesCompleted: number;
    code?: string;
    message: string;
    cause?: unknown;
  }) {
    super(params.message, { cause: params.cause });
    this.name = 'AuthMaintenanceStepError';
    this.table = params.table;
    this.deletedCount = params.deletedCount;
    this.batchesCompleted = params.batchesCompleted;
    this.code = params.code;
    this.cause = params.cause;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class AuthMaintenanceShutdownError extends Error {
  readonly table: MaintenanceTableName;
  readonly deletedCount: number;
  readonly batchesCompleted: number;

  constructor(params: {
    table: MaintenanceTableName;
    deletedCount: number;
    batchesCompleted: number;
    message?: string;
  }) {
    super(params.message ?? `Auth maintenance aborted due to shutdown during ${params.table}`);
    this.name = 'AuthMaintenanceShutdownError';
    this.table = params.table;
    this.deletedCount = params.deletedCount;
    this.batchesCompleted = params.batchesCompleted;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export interface AuthMaintenanceTestHooks {
  pool?: MaintenancePool | null;
  pruneRateLimits?: typeof pruneExpiredRateLimits;
  pruneRefreshTokens?: typeof pruneExpiredRefreshTokens;
  pruneVerificationTokens?: typeof pruneExpiredVerificationTokens;
}

let testPoolOverride: MaintenancePool | null = null;
let testStepOverrides: Omit<AuthMaintenanceTestHooks, 'pool'> | null = null;

export function setAuthMaintenancePoolForTest(mockPool: MaintenancePool | null): void {
  testPoolOverride = mockPool;
}

export function setAuthMaintenanceHooksForTest(hooks: AuthMaintenanceTestHooks | null): void {
  testPoolOverride = hooks?.pool ?? null;
  testStepOverrides = hooks
    ? {
        pruneRateLimits: hooks.pruneRateLimits,
        pruneRefreshTokens: hooks.pruneRefreshTokens,
        pruneVerificationTokens: hooks.pruneVerificationTokens,
      }
    : null;
}

export const DEFAULT_MAINTENANCE_INTERVAL_MS = 15 * 60 * 1000; // 15 minutes = 900,000 ms
export const DEFAULT_MAINTENANCE_BATCH_SIZE = 500;
export const DEFAULT_MAINTENANCE_MAX_BATCHES = 10;

const DEFAULT_BATCH_SIZE = DEFAULT_MAINTENANCE_BATCH_SIZE;
const DEFAULT_MAX_BATCHES = DEFAULT_MAINTENANCE_MAX_BATCHES;
export const AUTH_MAINTENANCE_ADVISORY_LOCK_ID = 847291;

export interface AuthMaintenanceSchedulerOptions {
  intervalMs?: number;
  batchSize?: number;
  maxBatches?: number;
  pool?: MaintenancePool;
  signal?: AbortSignal;
}

export interface AuthMaintenanceSchedulerConfig {
  readonly intervalMs: number;
  readonly batchSize: number;
  readonly maxBatches: number;
}

export interface AuthMaintenanceSchedulerHandle {
  readonly config: AuthMaintenanceSchedulerConfig;
  readonly isRunning: () => boolean;
  readonly isStopped: () => boolean;
  trigger: () => Promise<MaintenanceReport | null>;
  stop: (timeoutMs?: number) => Promise<void> | void;
}

/**
 * Validates and normalizes authentication maintenance scheduler configuration.
 *
 * Defaults:
 * - intervalMs: 15 minutes (900,000 ms)
 * - batchSize: 500
 * - maxBatches: 10
 *
 * Rejects negative, zero, NaN, non-finite, and non-integer inputs.
 */
export function validateSchedulerConfig(
  config?: Partial<AuthMaintenanceSchedulerOptions>
): AuthMaintenanceSchedulerConfig {
  if (!config) {
    return {
      intervalMs: DEFAULT_MAINTENANCE_INTERVAL_MS,
      batchSize: DEFAULT_MAINTENANCE_BATCH_SIZE,
      maxBatches: DEFAULT_MAINTENANCE_MAX_BATCHES,
    };
  }

  const { intervalMs, batchSize, maxBatches } = config;

  if (intervalMs !== undefined) {
    if (
      typeof intervalMs !== 'number' ||
      !Number.isFinite(intervalMs) ||
      Number.isNaN(intervalMs) ||
      intervalMs <= 0
    ) {
      throw new Error(
        `[AuthMaintenance] Invalid scheduler interval: must be a positive finite number, received ${intervalMs}`
      );
    }
  }

  if (batchSize !== undefined) {
    if (
      typeof batchSize !== 'number' ||
      !Number.isFinite(batchSize) ||
      Number.isNaN(batchSize) ||
      batchSize <= 0 ||
      !Number.isInteger(batchSize)
    ) {
      throw new Error(
        `[AuthMaintenance] Invalid batchSize: must be a positive finite integer, received ${batchSize}`
      );
    }
  }

  if (maxBatches !== undefined) {
    if (
      typeof maxBatches !== 'number' ||
      !Number.isFinite(maxBatches) ||
      Number.isNaN(maxBatches) ||
      maxBatches <= 0 ||
      !Number.isInteger(maxBatches)
    ) {
      throw new Error(
        `[AuthMaintenance] Invalid maxBatches: must be a positive finite integer, received ${maxBatches}`
      );
    }
  }

  return {
    intervalMs: intervalMs !== undefined ? intervalMs : DEFAULT_MAINTENANCE_INTERVAL_MS,
    batchSize: batchSize !== undefined ? batchSize : DEFAULT_MAINTENANCE_BATCH_SIZE,
    maxBatches: maxBatches !== undefined ? maxBatches : DEFAULT_MAINTENANCE_MAX_BATCHES,
  };
}

function sanitizeBoundedInteger(
  val: unknown,
  defaultValue: number,
  minVal = 1,
  maxVal = 5000
): number {
  if (typeof val !== 'number' || !Number.isFinite(val) || Number.isNaN(val) || val < 1) {
    return defaultValue;
  }
  return Math.max(minVal, Math.min(Math.floor(val), maxVal));
}

const batchCountByOptions = new WeakMap<BoundedMaintenanceOptions, number>();

function extractErrorInfo(err: unknown): { message: string; code?: string } {
  if (err && typeof err === 'object') {
    const maybeErr = err as { message?: unknown; code?: unknown };
    const message =
      typeof maybeErr.message === 'string' && maybeErr.message.length > 0
        ? maybeErr.message
        : String(err);
    const code =
      typeof maybeErr.code === 'string' && maybeErr.code.length > 0
        ? maybeErr.code
        : undefined;
    return code !== undefined ? { message, code } : { message };
  }
  return { message: String(err) };
}

function isShutdownRequested(
  options?: BoundedMaintenanceOptions,
  targetPoolOrQuerier?: MaintenancePool | MaintenanceQuerier
): boolean {
  if (options?.signal?.aborted === true) {
    return true;
  }
  if (options?.isShuttingDown?.() === true) {
    return true;
  }
  const poolState = targetPoolOrQuerier as Partial<MaintenancePool> | undefined;
  return poolState?.ending === true || poolState?.ended === true;
}

async function runBoundedPruneBatches(params: {
  table: MaintenanceTableName;
  sql: string;
  buildValues: (batchSize: number) => any[];
  options?: BoundedMaintenanceOptions;
}): Promise<number> {
  const { table, sql, buildValues, options } = params;
  const batchSize = sanitizeBoundedInteger(options?.batchSize, DEFAULT_BATCH_SIZE, 1, 5000);
  const maxBatches = sanitizeBoundedInteger(options?.maxBatches, DEFAULT_MAX_BATCHES, 1, 100);
  const querier: MaintenanceQuerier = options?.querier ?? testPoolOverride ?? pool;

  let totalDeleted = 0;
  let batchesCompleted = 0;

  for (let b = 0; b < maxBatches; b++) {
    if (isShutdownRequested(options, querier)) {
      throw new AuthMaintenanceShutdownError({
        table,
        deletedCount: totalDeleted,
        batchesCompleted,
      });
    }

    try {
      const res = await querier.query(sql, buildValues(batchSize));
      const count = res.rowCount || 0;
      totalDeleted += count;
      batchesCompleted += 1;
      if (count < batchSize) {
        break;
      }
    } catch (err: unknown) {
      const info = extractErrorInfo(err);
      console.error(
        `[AuthMaintenance] Error pruning ${table} batch ${b + 1} (code=${info.code ?? 'UNKNOWN'}): ${info.message}`
      );
      throw new AuthMaintenanceStepError({
        table,
        deletedCount: totalDeleted,
        batchesCompleted,
        ...(info.code !== undefined ? { code: info.code } : {}),
        message: info.message,
        cause: err,
      });
    }
  }

  if (options) {
    batchCountByOptions.set(options, batchesCompleted);
  }

  return totalDeleted;
}

/**
 * Prunes expired windows from parent_rate_limits in bounded batches.
 *
 * Retention & Safety Rules:
 * - NEVER deletes renewed or currently active rate-limit windows (revalidates current timestamp
 *   and window bounds against updated counter at deletion point).
 * - NEVER deletes active replay-prevention markers before safe expiry.
 * - Uses row-level locking (FOR UPDATE SKIP LOCKED) to avoid blocking concurrent auth requests.
 * - Enforces bounded batch execution (batch size 500, max 10 batches as positive integers).
 */
export async function pruneExpiredRateLimits(
  olderThanMs = 0,
  options?: BoundedMaintenanceOptions
): Promise<number> {
  const safeOlderThan =
    typeof olderThanMs === 'number' && Number.isFinite(olderThanMs) && olderThanMs > 0
      ? Math.floor(olderThanMs)
      : 0;
  const now = Date.now();
  const cutoff = now - safeOlderThan;
  return runBoundedPruneBatches({
    table: 'parent_rate_limits',
    sql: `WITH batch AS MATERIALIZED (
           SELECT "key" FROM parent_rate_limits
           WHERE expires_at < $1
             AND expires_at <= $3
           ORDER BY expires_at ASC
           LIMIT $2
           FOR UPDATE SKIP LOCKED
         )
         DELETE FROM parent_rate_limits
         USING batch
         WHERE parent_rate_limits."key" = batch."key"
           AND expires_at < $1
           AND expires_at <= $3
         RETURNING parent_rate_limits."key";`,
    buildValues: (batchSize) => [cutoff, batchSize, now],
    options,
  });
}

export async function pruneExpiredLoginReservations(
  options?: BoundedMaintenanceOptions
): Promise<number> {
  const now = Date.now();
  return runBoundedPruneBatches({
    table: 'parent_rate_limits',
    sql: `WITH batch AS MATERIALIZED (
           SELECT id FROM parent_login_reservations
           WHERE expires_at <= $1
           ORDER BY expires_at ASC
           LIMIT $2
           FOR UPDATE SKIP LOCKED
         )
         DELETE FROM parent_login_reservations
         USING batch
         WHERE parent_login_reservations.id = batch.id
           AND expires_at <= $1
         RETURNING parent_login_reservations.id;`,
    buildValues: (batchSize) => [now, batchSize],
    options,
  });
}

export async function pruneExpiredLoginSecurityStates(
  options?: BoundedMaintenanceOptions
): Promise<number> {
  const now = Date.now();
  return runBoundedPruneBatches({
    table: 'parent_rate_limits',
    sql: `WITH batch AS MATERIALIZED (
           SELECT email_hmac FROM parent_login_security_states
           WHERE terminal_locked_at IS NULL
             AND retention_expires_at > 0
             AND retention_expires_at <= $1
           ORDER BY retention_expires_at ASC
           LIMIT $2
           FOR UPDATE SKIP LOCKED
         )
         DELETE FROM parent_login_security_states
         USING batch
         WHERE parent_login_security_states.email_hmac = batch.email_hmac
           AND terminal_locked_at IS NULL
           AND retention_expires_at > 0
           AND retention_expires_at <= $1
         RETURNING parent_login_security_states.email_hmac;`,
    buildValues: (batchSize) => [now, batchSize],
    options,
  });
}

export const MIN_REFRESH_TOKEN_RETENTION_DAYS = 7;
export const DEFAULT_REFRESH_TOKEN_RETENTION_DAYS = 30;

/**
 * Prunes expired and long-revoked tokens from parent_refresh_tokens in bounded batches.
 *
 * Retention Safety Rules:
 * - NEVER deletes an active, valid refresh credential (is_revoked = false AND expires_at >= now).
 * - Revalidates deletion eligibility at the deletion point to protect concurrently refreshed tokens.
 * - Preserves revoked tokens for the full retention window (default 30 days) to allow
 *   reuse and token rotation replay attack detection.
 * - Production Deletion Guard: In production environments, enforces minimum retention (7 days)
 *   unless explicitly permitted via ALLOW_UNSAFE_REFRESH_TOKEN_PRUNING='true', preventing
 *   accidental or unapproved irreversible wiping of token rotation / reuse-detection history.
 * - Uses row-level locking (FOR UPDATE SKIP LOCKED) to avoid lock contention with active sessions.
 * - Does NOT overwrite historical timestamps.
 */
export async function pruneExpiredRefreshTokens(
  retentionDays = DEFAULT_REFRESH_TOKEN_RETENTION_DAYS,
  options?: BoundedMaintenanceOptions
): Promise<number> {
  if (
    process.env.NODE_ENV === 'production' &&
    process.env.PARENT_AUTH_RETENTION_POLICY_APPROVED !== 'true'
  ) {
    console.warn(
      '[AuthMaintenance] Skipping unapproved direct production refresh-token pruning. Set PARENT_AUTH_RETENTION_POLICY_APPROVED=true to enable.'
    );
    return 0;
  }

  let safeRetentionDays =
    typeof retentionDays === 'number' && Number.isFinite(retentionDays) && retentionDays > 0
      ? Math.floor(retentionDays)
      : DEFAULT_REFRESH_TOKEN_RETENTION_DAYS;

  // Production Deletion Guard: In production environments, guard against unapproved irreversible
  // deletion of historical refresh-token rotation records needed for reuse detection.
  if (
    process.env.NODE_ENV === 'production' &&
    safeRetentionDays < MIN_REFRESH_TOKEN_RETENTION_DAYS &&
    process.env.ALLOW_UNSAFE_REFRESH_TOKEN_PRUNING !== 'true'
  ) {
    safeRetentionDays = MIN_REFRESH_TOKEN_RETENTION_DAYS;
  }

  const now = new Date();
  const cutoff = new Date(now.getTime() - safeRetentionDays * 24 * 60 * 60 * 1000);
  return runBoundedPruneBatches({
    table: 'parent_refresh_tokens',
    sql: `DELETE FROM parent_refresh_tokens
         WHERE id IN (
           SELECT id FROM parent_refresh_tokens
           WHERE (
             -- 1. Tokens revoked prior to the retention cutoff (safe to delete after reuse-detection window)
             (is_revoked = true AND revoked_at IS NOT NULL AND revoked_at < $1)
             OR
             -- 2. Unrevoked expired tokens that passed the retention cutoff past expiration
             (is_revoked = false AND expires_at < $1 AND expires_at < $3)
           )
           AND NOT (is_revoked = false AND expires_at >= $3)
           ORDER BY expires_at ASC
           LIMIT $2
           FOR UPDATE SKIP LOCKED
         )
         AND (
           (is_revoked = true AND revoked_at IS NOT NULL AND revoked_at < $1)
           OR
           (is_revoked = false AND expires_at < $1 AND expires_at < $3)
         )
         AND NOT (is_revoked = false AND expires_at >= $3)
         RETURNING id;`,
    buildValues: (batchSize) => [cutoff, batchSize, now],
    options,
  });
}

export const DEFAULT_OTP_RETENTION_HOURS = 48;
export const MIN_OTP_RETENTION_HOURS = 24;

/**
 * Prunes expired, consumed, or invalidated tokens from parent_verification_tokens in bounded batches.
 *
 * Retention Safety Rules & 48-Hour Rationale:
 * - 48-Hour Retention Rationale: Verification tokens (email verification & password reset) have a
 *   short active lifecycle (15m to 24h). Retaining consumed and invalidated records for 48 hours
 *   preserves necessary forensics, rate-limit correlation, and auditability for brute-force attack
 *   investigations without unbounded table growth.
 * - Production Safe Retention Boundary: In production environments, enforces a minimum retention
 *   boundary (24 hours) unless explicitly overridden via ALLOW_UNSAFE_OTP_PRUNING='true', preventing
 *   premature loss of audit logs.
 * - Actual Lifecycle Timestamps:
 *   - Consumed tokens (is_used = true or status = 'used') and invalidated tokens (status = 'invalidated')
 *     use their actual completion/invalidation lifecycle timestamp (used_at).
 *   - Expired unconsumed tokens use expires_at past the retention cutoff.
 * - Pending Active Token Shielding: Active pending OTPs (is_used = false AND status = 'pending'
 *   AND expires_at >= now) are strictly shielded in both selection and revalidation queries.
 * - Uses row-level locking (FOR UPDATE SKIP LOCKED) to avoid blocking concurrent OTP verifications.
 */
export async function pruneExpiredVerificationTokens(
  retentionHours = DEFAULT_OTP_RETENTION_HOURS,
  options?: BoundedMaintenanceOptions
): Promise<number> {
  if (
    process.env.NODE_ENV === 'production' &&
    process.env.PARENT_AUTH_RETENTION_POLICY_APPROVED !== 'true'
  ) {
    console.warn(
      '[AuthMaintenance] Skipping unapproved direct production verification-token pruning. Set PARENT_AUTH_RETENTION_POLICY_APPROVED=true to enable.'
    );
    return 0;
  }

  let safeRetentionHours =
    typeof retentionHours === 'number' && Number.isFinite(retentionHours) && retentionHours > 0
      ? Math.floor(retentionHours)
      : DEFAULT_OTP_RETENTION_HOURS;

  // Production Boundary Guard: In production, enforce minimum 24-hour retention
  if (
    process.env.NODE_ENV === 'production' &&
    safeRetentionHours < MIN_OTP_RETENTION_HOURS &&
    process.env.ALLOW_UNSAFE_OTP_PRUNING !== 'true'
  ) {
    safeRetentionHours = MIN_OTP_RETENTION_HOURS;
  }

  const now = new Date();
  const cutoff = new Date(now.getTime() - safeRetentionHours * 60 * 60 * 1000);
  return runBoundedPruneBatches({
    table: 'parent_verification_tokens',
    sql: `DELETE FROM parent_verification_tokens
         WHERE id IN (
           SELECT id FROM parent_verification_tokens
           WHERE (
             -- 1. Consumed and invalidated tokens use actual lifecycle timestamp (used_at)
             ((is_used = true OR status IN ('used', 'invalidated')) AND used_at IS NOT NULL AND used_at < $1)
             OR
             -- 2. Expired unconsumed tokens use expires_at past retention window
             (is_used = false AND status != 'invalidated' AND expires_at < $1 AND expires_at < $3)
           )
           AND NOT (is_used = false AND status = 'pending' AND expires_at >= $3)
           ORDER BY expires_at ASC
           LIMIT $2
           FOR UPDATE SKIP LOCKED
         )
         AND (
           ((is_used = true OR status IN ('used', 'invalidated')) AND used_at IS NOT NULL AND used_at < $1)
           OR
           (is_used = false AND status != 'invalidated' AND expires_at < $1 AND expires_at < $3)
         )
         AND NOT (is_used = false AND status = 'pending' AND expires_at >= $3)
         RETURNING id;`,
    buildValues: (batchSize) => [cutoff, batchSize, now],
    options,
  });
}

/**
 * Runs all scheduled authentication database maintenance routines with
 * PostgreSQL advisory lock coordination to prevent overlapping execution
 * across multi-instance backend clusters.
 */
export async function runAllAuthMaintenance(
  options?: AuthMaintenanceRunOptions
): Promise<MaintenanceReport> {
  const startTime = Date.now();
  const targetPool: MaintenancePool = options?.pool ?? testPoolOverride ?? pool;
  let client: MaintenanceClient | null = null;
  let released = false;
  let lockAcquired = false;
  let lockReleased: boolean | null = null;
  let destroyClient = false;
  let aborted = false;
  let earlyReturnStatus: MaintenanceStatus | null = null;

  const errors: MaintenanceErrorDetail[] = [];
  const tables: MaintenanceReport['tables'] = {
    rateLimits: {
      table: 'parent_rate_limits',
      status: 'skipped',
      deletedCount: 0,
      batchesCompleted: 0,
    },
    refreshTokens: {
      table: 'parent_refresh_tokens',
      status: 'skipped',
      deletedCount: 0,
      batchesCompleted: 0,
    },
    verificationTokens: {
      table: 'parent_verification_tokens',
      status: 'skipped',
      deletedCount: 0,
      batchesCompleted: 0,
    },
  };

  const isRunShuttingDown = (): boolean => isShutdownRequested(options, targetPool);

  const releaseClient = (destroy: boolean): void => {
    if (!client || released) {
      return;
    }
    released = true;
    const activeClient = client;
    client = null;
    try {
      activeClient.release(destroy);
    } catch (releaseErr: unknown) {
      const info = extractErrorInfo(releaseErr);
      console.error(
        '[AuthMaintenance] Error releasing advisory lock client:',
        info.message
      );
    }
  };

  try {
    if (isRunShuttingDown()) {
      aborted = true;
      earlyReturnStatus = 'shutdown';
    } else {
      try {
        client = await targetPool.connect();
      } catch (err: unknown) {
        const info = extractErrorInfo(err);
        if (isRunShuttingDown()) {
          aborted = true;
          errors.push({ stage: 'shutdown', ...info });
          earlyReturnStatus = 'shutdown';
        } else {
          errors.push({ stage: 'connect', ...info });
          console.error(
            `[AuthMaintenance] Unable to connect to database for advisory lock (code=${info.code ?? 'UNKNOWN'}): ${info.message}`
          );
          earlyReturnStatus = 'failed';
        }
      }
    }

    if (earlyReturnStatus === null && client && isRunShuttingDown()) {
      aborted = true;
      earlyReturnStatus = 'shutdown';
    }

    if (earlyReturnStatus === null && client) {
      try {
        const lockRes = await client.query<{ acquired: boolean }>(
          `SELECT pg_try_advisory_lock($1) AS acquired;`,
          [AUTH_MAINTENANCE_ADVISORY_LOCK_ID]
        );
        lockAcquired = lockRes?.rows?.[0]?.acquired === true;
      } catch (err: unknown) {
        destroyClient = true;
        const info = extractErrorInfo(err);
        if (isRunShuttingDown()) {
          aborted = true;
          errors.push({ stage: 'shutdown', ...info });
          earlyReturnStatus = 'shutdown';
        } else {
          errors.push({ stage: 'lock', ...info });
          console.error(
            `[AuthMaintenance] Unable to query advisory lock (code=${info.code ?? 'UNKNOWN'}): ${info.message}`
          );
          earlyReturnStatus = 'failed';
        }
      }
    }

    if (earlyReturnStatus === null && !lockAcquired) {
      console.log(
        '[AuthMaintenance] Another instance is currently executing maintenance; skipping.'
      );
      earlyReturnStatus = 'lock_contention';
    }

    if (earlyReturnStatus === null && client) {
      const effectiveBatchSize = sanitizeBoundedInteger(
        options?.batchSize,
        DEFAULT_BATCH_SIZE,
        1,
        5000
      );
      const effectiveMaxBatches = sanitizeBoundedInteger(
        options?.maxBatches,
        DEFAULT_MAX_BATCHES,
        1,
        100
      );
      const scopedOptions: BoundedMaintenanceOptions = {
        batchSize: effectiveBatchSize,
        maxBatches: effectiveMaxBatches,
        ...(options?.signal !== undefined ? { signal: options.signal } : {}),
        isShuttingDown: isRunShuttingDown,
        querier: client,
      };

      const runPruneRateLimits = testStepOverrides?.pruneRateLimits ?? pruneExpiredRateLimits;
      const runPruneRefreshTokens = testStepOverrides?.pruneRefreshTokens ?? pruneExpiredRefreshTokens;
      const runPruneVerificationTokens =
        testStepOverrides?.pruneVerificationTokens ?? pruneExpiredVerificationTokens;

      const isRetentionApprovedInProd =
        process.env.NODE_ENV !== 'production' ||
        process.env.PARENT_AUTH_RETENTION_POLICY_APPROVED === 'true';

      const steps: Array<{
        key: keyof MaintenanceReport['tables'];
        execute: () => Promise<number>;
        requiresApproval?: boolean;
      }> = [
        {
          key: 'rateLimits',
          execute: () => runPruneRateLimits(0, scopedOptions),
        },
        {
          key: 'refreshTokens',
          execute: () => runPruneRefreshTokens(DEFAULT_REFRESH_TOKEN_RETENTION_DAYS, scopedOptions),
          requiresApproval: true,
        },
        {
          key: 'verificationTokens',
          execute: () => runPruneVerificationTokens(DEFAULT_OTP_RETENTION_HOURS, scopedOptions),
          requiresApproval: true,
        },
      ];

      for (const step of steps) {
        if (isRunShuttingDown()) {
          aborted = true;
          break;
        }

        const tableReport = tables[step.key];
        if (step.requiresApproval && !isRetentionApprovedInProd) {
          console.warn(
            `[AuthMaintenance] Skipping unapproved production historical deletion for ${step.key}. Set PARENT_AUTH_RETENTION_POLICY_APPROVED=true to enable.`
          );
          tableReport.status = 'skipped';
          tableReport.deletedCount = 0;
          tableReport.batchesCompleted = 0;
          continue;
        }
        try {
          batchCountByOptions.delete(scopedOptions);
          const deletedCount = await step.execute();
          const recordedBatches = batchCountByOptions.get(scopedOptions);
          const batchesCompleted =
            recordedBatches !== undefined
              ? recordedBatches
              : deletedCount > 0
                ? Math.max(1, Math.ceil(deletedCount / effectiveBatchSize))
                : 1;

          tableReport.deletedCount = deletedCount;
          tableReport.batchesCompleted = batchesCompleted;
          tableReport.status = deletedCount > 0 ? 'success' : 'no_op';
        } catch (err: unknown) {
          if (err instanceof AuthMaintenanceShutdownError) {
            aborted = true;
            tableReport.deletedCount = err.deletedCount;
            tableReport.batchesCompleted = err.batchesCompleted;
            tableReport.status =
              err.batchesCompleted > 0 || err.deletedCount > 0 ? 'partial' : 'skipped';
            break;
          }

          if (err instanceof AuthMaintenanceStepError) {
            const errorDetail: MaintenanceErrorDetail = {
              stage: 'prune',
              table: err.table,
              message: err.message,
              batchesCompleted: err.batchesCompleted,
              ...(err.code !== undefined ? { code: err.code } : {}),
            };
            tableReport.deletedCount = err.deletedCount;
            tableReport.batchesCompleted = err.batchesCompleted;
            tableReport.status =
              err.batchesCompleted > 0 || err.deletedCount > 0 ? 'partial' : 'failed';
            tableReport.error = errorDetail;
            errors.push(errorDetail);
            continue;
          }

          // Preserve unmasked propagation for unexpected/non-step exceptions (e.g., Task 01 hook tests)
          throw err;
        }
      }

      // Bounded cleanup of expired login reservations and decayed non-terminal login states (never touches terminal locks)
      if (!aborted && !isRunShuttingDown()) {
        await pruneExpiredLoginReservations(scopedOptions).catch((err) => {
          if (err?.code !== '42P01') {
            console.warn('[AuthMaintenance] Login reservation cleanup skipped/failed:', err?.message || err);
          }
        });
        await pruneExpiredLoginSecurityStates(scopedOptions).catch((err) => {
          if (err?.code !== '42P01') {
            console.warn('[AuthMaintenance] Login security state cleanup skipped/failed:', err?.message || err);
          }
        });
      }
    }
  } finally {
    if (client && lockAcquired) {
      try {
        const unlockRes = await client.query<{ unlocked: boolean }>(
          `SELECT pg_advisory_unlock($1) AS unlocked;`,
          [AUTH_MAINTENANCE_ADVISORY_LOCK_ID]
        );
        if (unlockRes?.rows?.[0]?.unlocked !== true) {
          destroyClient = true;
          lockReleased = false;
          const message =
            'pg_advisory_unlock did not return true; destroying client socket to release session lock.';
          errors.push({ stage: 'unlock', message });
          console.error(`[AuthMaintenance] ${message}`);
        } else {
          lockReleased = true;
        }
      } catch (err: unknown) {
        destroyClient = true;
        lockReleased = false;
        const info = extractErrorInfo(err);
        errors.push({ stage: 'unlock', ...info });
        console.error(
          `[AuthMaintenance] Error releasing advisory lock; destroying client socket (code=${info.code ?? 'UNKNOWN'}): ${info.message}`
        );
      }
    }
    releaseClient(destroyClient);
  }

  const rateLimitsPruned = tables.rateLimits.deletedCount;
  const refreshTokensPruned = tables.refreshTokens.deletedCount;
  const verificationTokensPruned = tables.verificationTokens.deletedCount;
  const totalPruned = rateLimitsPruned + refreshTokensPruned + verificationTokensPruned;

  let status: MaintenanceStatus;
  if (earlyReturnStatus !== null) {
    status = earlyReturnStatus;
  } else {
    const pruneErrors = errors.filter((e) => e.stage === 'prune');
    const tableList = [tables.rateLimits, tables.refreshTokens, tables.verificationTokens];
    const anyStepCompleted = tableList.some(
      (t) =>
        t.status === 'success' ||
        t.status === 'no_op' ||
        t.status === 'partial' ||
        t.batchesCompleted > 0
    );

    if (pruneErrors.length === 0) {
      if (aborted) {
        status = 'shutdown';
      } else if (errors.length > 0) {
        status = 'partial';
      } else {
        status = totalPruned > 0 ? 'success' : 'no_op';
      }
    } else {
      status = anyStepCompleted ? 'partial' : 'failed';
    }
  }

  const report: MaintenanceReport = {
    rateLimitsPruned,
    refreshTokensPruned,
    verificationTokensPruned,
    durationMs: Date.now() - startTime,
    timestamp: new Date().toISOString(),
    status,
    totalPruned,
    lockAcquired,
    lockReleased,
    aborted,
    tables,
    errors,
  };

  if (status === 'failed' || status === 'partial' || errors.length > 0) {
    const errorStages = errors
      .map((e) => `${e.stage}${e.table ? `(${e.table})` : ''}:${e.code ?? 'UNKNOWN'}`)
      .join(',');
    const logFn = status === 'failed' || status === 'partial' ? console.error : console.warn;
    logFn(
      `[AuthMaintenance] Completed with status=${status}: rateLimits=${rateLimitsPruned}, refreshTokens=${refreshTokensPruned}, verificationTokens=${verificationTokensPruned}, lockReleased=${lockReleased}, errors=${errors.length}${errorStages ? ` [${errorStages}]` : ''} in ${report.durationMs}ms`
    );
  } else {
    console.log(
      `[AuthMaintenance] Completed with status=${status}: rateLimits=${rateLimitsPruned}, refreshTokens=${refreshTokensPruned}, verificationTokens=${verificationTokensPruned} in ${report.durationMs}ms`
    );
  }

  return report;
}

/**
 * Starts automatic scheduled maintenance on the Fastify application lifecycle.
 *
 * Lifecycle & Concurrency Guarantees:
 * - Overlap Prevention: Skips tick if a previous maintenance run is still active.
 * - Graceful Shutdown: Clears timer, signals abort to in-flight runs, and awaits
 *   active run completion with bounded timeout before database pool shutdown.
 * - Fastify Lifecycle Integration: Hooks onClose so maintenance stops cleanly.
 */
export function startAuthMaintenanceScheduler(
  app: FastifyInstance,
  optionsOrIntervalMs?: number | AuthMaintenanceSchedulerOptions
): AuthMaintenanceSchedulerHandle {
  const options: AuthMaintenanceSchedulerOptions =
    typeof optionsOrIntervalMs === 'number'
      ? { intervalMs: optionsOrIntervalMs }
      : optionsOrIntervalMs ?? {};

  const config = validateSchedulerConfig(options);

  let isRunning = false;
  let isStopped = false;
  let activeRunPromise: Promise<MaintenanceReport | null> | null = null;
  const shutdownController = new AbortController();

  const trigger = async (): Promise<MaintenanceReport | null> => {
    if (isStopped) {
      app.log?.warn?.('[AuthMaintenance] Maintenance scheduler is stopped; skipping trigger.');
      return null;
    }

    if (isRunning) {
      app.log?.warn?.(
        '[AuthMaintenance] Prior scheduled maintenance run is still active; skipping execution to prevent overlap.'
      );
      return null;
    }

    isRunning = true;
    const runPromise = (async () => {
      try {
        return await runAllAuthMaintenance({
          batchSize: config.batchSize,
          maxBatches: config.maxBatches,
          pool: options.pool,
          signal: shutdownController.signal,
          isShuttingDown: () => isStopped,
        });
      } catch (err: unknown) {
        app.log?.error?.(
          { err },
          '[AuthMaintenance] Scheduled execution encountered an unexpected error'
        );
        return null;
      } finally {
        isRunning = false;
        activeRunPromise = null;
      }
    })();

    activeRunPromise = runPromise;
    return runPromise;
  };

  let timer: NodeJS.Timeout | null = null;
  const shouldStartTimer =
    process.env.NODE_ENV !== 'test' || Boolean(process.env.FORCE_AUTH_MAINTENANCE_SCHEDULER);

  if (shouldStartTimer) {
    timer = setInterval(() => {
      trigger().catch((err: unknown) => {
        app.log?.error?.({ err }, '[AuthMaintenance] Unhandled error during scheduled maintenance tick');
      });
    }, config.intervalMs);

    if (timer.unref) {
      timer.unref();
    }
  }

  const stop = (timeoutMs = 10000): Promise<void> | void => {
    if (isStopped) {
      return;
    }
    isStopped = true;

    if (timer) {
      clearInterval(timer);
      timer = null;
    }

    shutdownController.abort();

    if (!activeRunPromise) {
      return;
    }

    return (async () => {
      try {
        let timeoutTimer: NodeJS.Timeout | null = null;
        const timeoutPromise = new Promise<void>((_, reject) => {
          timeoutTimer = setTimeout(() => {
            reject(
              new Error(
                `[AuthMaintenance] Graceful shutdown timed out after ${timeoutMs}ms awaiting in-flight maintenance run`
              )
            );
          }, timeoutMs);
          if (timeoutTimer.unref) {
            timeoutTimer.unref();
          }
        });

        await Promise.race([activeRunPromise, timeoutPromise]);
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
        }
      } catch (err: unknown) {
        app.log?.warn?.(
          { err },
          '[AuthMaintenance] Timed out or encountered error awaiting in-flight maintenance run during shutdown'
        );
      } finally {
        isRunning = false;
        activeRunPromise = null;
      }
    })();
  };

  app.addHook('onClose', (_instance: any, done?: (err?: Error) => void) => {
    const res = stop();
    if (typeof done === 'function') {
      if (res && typeof (res as Promise<void>).then === 'function') {
        (res as Promise<void>).then(() => done(), (err) => done(err));
      } else {
        done();
      }
    }
    return res;
  });

  return {
    config,
    isRunning: () => isRunning,
    isStopped: () => isStopped,
    trigger,
    stop,
  };
}
