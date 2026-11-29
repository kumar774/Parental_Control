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

export interface MaintenanceReport {
  rateLimitsPruned: number;
  refreshTokensPruned: number;
  verificationTokensPruned: number;
  durationMs: number;
  timestamp: string;
}

export interface BoundedMaintenanceOptions {
  batchSize?: number;
  maxBatches?: number;
}

const DEFAULT_BATCH_SIZE = 500;
const DEFAULT_MAX_BATCHES = 10;
const AUTH_MAINTENANCE_ADVISORY_LOCK_ID = 847291;

/**
 * Prunes expired windows from parent_rate_limits in bounded batches.
 * Preserves active replay-prevention markers and unexpired rate limit windows.
 */
export async function pruneExpiredRateLimits(
  olderThanMs = 0,
  options?: BoundedMaintenanceOptions
): Promise<number> {
  const batchSize = Math.max(1, Math.min(options?.batchSize || DEFAULT_BATCH_SIZE, 5000));
  const maxBatches = Math.max(1, Math.min(options?.maxBatches || DEFAULT_MAX_BATCHES, 100));
  const cutoff = Date.now() - olderThanMs;

  let totalDeleted = 0;
  for (let b = 0; b < maxBatches; b++) {
    try {
      const res = await pool.query(
        `DELETE FROM parent_rate_limits
         WHERE "key" IN (
           SELECT "key" FROM parent_rate_limits
           WHERE expires_at < $1
             AND "key" NOT LIKE 'rl:replay:%'
           LIMIT $2
         )
         RETURNING "key";`,
        [cutoff, batchSize]
      );
      const count = res.rowCount || 0;
      totalDeleted += count;
      if (count < batchSize) {
        break; // All eligible expired records in this window have been processed
      }
    } catch (err: any) {
      if (err.code !== '42P01' && !err.message?.includes('does not exist')) {
        console.error('[AuthMaintenance] Error pruning rate limits batch:', err.message);
      }
      break;
    }
  }

  return totalDeleted;
}

/**
 * Prunes expired and long-revoked tokens from parent_refresh_tokens in bounded batches.
 * 
 * Retention Safety Rules:
 * - NEVER deletes an active, valid refresh token (is_revoked = false AND expires_at >= now).
 * - Preserves revoked tokens for the full retention window (default 30 days) to allow
 *   reuse and token rotation replay attack detection.
 * - Does NOT overwrite historical timestamps.
 */
export async function pruneExpiredRefreshTokens(
  retentionDays = 30,
  options?: BoundedMaintenanceOptions
): Promise<number> {
  const batchSize = Math.max(1, Math.min(options?.batchSize || DEFAULT_BATCH_SIZE, 5000));
  const maxBatches = Math.max(1, Math.min(options?.maxBatches || DEFAULT_MAX_BATCHES, 100));
  const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);

  let totalDeleted = 0;
  for (let b = 0; b < maxBatches; b++) {
    try {
      const res = await pool.query(
        `DELETE FROM parent_refresh_tokens
         WHERE id IN (
           SELECT id FROM parent_refresh_tokens
           WHERE (
             -- 1. Tokens revoked prior to the retention cutoff (safe to delete after reuse-detection window)
             (is_revoked = true AND revoked_at IS NOT NULL AND revoked_at < $1)
             OR
             -- 2. Unrevoked expired tokens that passed the retention cutoff past expiration
             (is_revoked = false AND expires_at < $1)
           )
           LIMIT $2
         )
         RETURNING id;`,
        [cutoff, batchSize]
      );
      const count = res.rowCount || 0;
      totalDeleted += count;
      if (count < batchSize) {
        break;
      }
    } catch (err: any) {
      if (err.code !== '42P01' && !err.message?.includes('does not exist')) {
        console.error('[AuthMaintenance] Error pruning refresh tokens batch:', err.message);
      }
      break;
    }
  }

  return totalDeleted;
}

/**
 * Prunes expired, used, or invalidated tokens from parent_verification_tokens in bounded batches.
 * 
 * Retention Safety Rules:
 * - NEVER deletes active, pending verification tokens (is_used = false AND status = 'pending' AND expires_at >= now).
 * - Used tokens are retained for the retention window after used_at (default 48 hours).
 * - Invalidated tokens are retained for the retention window after created_at (default 48 hours).
 * - Expired unused tokens are cleaned up after the retention window past expiration.
 */
export async function pruneExpiredVerificationTokens(
  retentionHours = 48,
  options?: BoundedMaintenanceOptions
): Promise<number> {
  const batchSize = Math.max(1, Math.min(options?.batchSize || DEFAULT_BATCH_SIZE, 5000));
  const maxBatches = Math.max(1, Math.min(options?.maxBatches || DEFAULT_MAX_BATCHES, 100));
  const cutoff = new Date(Date.now() - retentionHours * 60 * 60 * 1000);

  let totalDeleted = 0;
  for (let b = 0; b < maxBatches; b++) {
    try {
      const res = await pool.query(
        `DELETE FROM parent_verification_tokens
         WHERE id IN (
           SELECT id FROM parent_verification_tokens
           WHERE (
             -- 1. Used tokens past the audit retention window
             (is_used = true AND used_at IS NOT NULL AND used_at < $1)
             OR
             -- 2. Explicitly invalidated tokens past the audit retention window
             (status = 'invalidated' AND created_at < $1)
             OR
             -- 3. Expired unconsumed tokens past the retention window
             (is_used = false AND expires_at < $1)
           )
           LIMIT $2
         )
         RETURNING id;`,
        [cutoff, batchSize]
      );
      const count = res.rowCount || 0;
      totalDeleted += count;
      if (count < batchSize) {
        break;
      }
    } catch (err: any) {
      if (err.code !== '42P01' && !err.message?.includes('does not exist')) {
        console.error('[AuthMaintenance] Error pruning verification tokens batch:', err.message);
      }
      break;
    }
  }

  return totalDeleted;
}

/**
 * Runs all scheduled authentication database maintenance routines with
 * PostgreSQL advisory lock coordination to prevent overlapping execution
 * across multi-instance backend clusters.
 */
export async function runAllAuthMaintenance(
  options?: BoundedMaintenanceOptions
): Promise<MaintenanceReport> {
  const startTime = Date.now();
  let lockAcquired = false;

  // Try PostgreSQL session-level advisory lock
  try {
    const lockRes = await pool.query(
      `SELECT pg_try_advisory_lock($1) AS acquired;`,
      [AUTH_MAINTENANCE_ADVISORY_LOCK_ID]
    );
    lockAcquired = Boolean(lockRes.rows[0]?.acquired);
  } catch (err: any) {
    // If pool or DB is not accessible, log and return empty report
    console.error('[AuthMaintenance] Unable to query advisory lock:', err.message);
    return {
      rateLimitsPruned: 0,
      refreshTokensPruned: 0,
      verificationTokensPruned: 0,
      durationMs: Date.now() - startTime,
      timestamp: new Date().toISOString(),
    };
  }

  if (!lockAcquired) {
    console.log('[AuthMaintenance] Another instance is currently executing maintenance; skipping.');
    return {
      rateLimitsPruned: 0,
      refreshTokensPruned: 0,
      verificationTokensPruned: 0,
      durationMs: Date.now() - startTime,
      timestamp: new Date().toISOString(),
    };
  }

  try {
    const rateLimitsPruned = await pruneExpiredRateLimits(0, options);
    const refreshTokensPruned = await pruneExpiredRefreshTokens(30, options);
    const verificationTokensPruned = await pruneExpiredVerificationTokens(48, options);

    const report: MaintenanceReport = {
      rateLimitsPruned,
      refreshTokensPruned,
      verificationTokensPruned,
      durationMs: Date.now() - startTime,
      timestamp: new Date().toISOString(),
    };

    console.log(
      `[AuthMaintenance] Completed: rateLimits=${rateLimitsPruned}, refreshTokens=${refreshTokensPruned}, verificationTokens=${verificationTokensPruned} in ${report.durationMs}ms`
    );
    return report;
  } finally {
    try {
      await pool.query(
        `SELECT pg_advisory_unlock($1);`,
        [AUTH_MAINTENANCE_ADVISORY_LOCK_ID]
      );
    } catch (err: any) {
      console.error('[AuthMaintenance] Error releasing advisory lock:', err.message);
    }
  }
}

/**
 * Starts automatic scheduled maintenance on the Fastify application lifecycle.
 * Automatically cleans up timer on app shutdown.
 */
export function startAuthMaintenanceScheduler(
  app: FastifyInstance,
  intervalMs = 15 * 60 * 1000 // default 15 minutes
): void {
  // Do not run background intervals in test runs unless explicitly requested
  if (process.env.NODE_ENV === 'test' && !process.env.FORCE_AUTH_MAINTENANCE_SCHEDULER) {
    return;
  }

  const timer = setInterval(async () => {
    try {
      await runAllAuthMaintenance();
    } catch (err: any) {
      app.log.error({ err }, '[AuthMaintenance] Scheduled execution encountered an unexpected error');
    }
  }, intervalMs);

  if (timer.unref) {
    timer.unref();
  }

  app.addHook('onClose', (_instance, done) => {
    clearInterval(timer);
    done();
  });
}
