import { db } from '../db';
import { parentRateLimits, parentRefreshTokens, parentVerificationTokens } from '../db/schema/parental-control';
import { lt, and, eq, or } from 'drizzle-orm';

/**
 * Maintenance service for parent authentication database tables:
 * - parent_rate_limits
 * - parent_refresh_tokens
 * - parent_verification_tokens
 * 
 * Provides safe, bounded cleanup and retention enforcement.
 */

export interface MaintenanceReport {
  rateLimitsPruned: number;
  refreshTokensPruned: number;
  verificationTokensPruned: number;
  timestamp: string;
}

/**
 * Prunes expired windows from parent_rate_limits.
 * @param olderThanMs Additional buffer in milliseconds (default 0).
 */
export async function pruneExpiredRateLimits(olderThanMs = 0): Promise<number> {
  const cutoff = Date.now() - olderThanMs;
  try {
    const res = await db.delete(parentRateLimits)
      .where(lt(parentRateLimits.expiresAt, cutoff))
      .returning({ key: parentRateLimits.key });
    return res.length;
  } catch (err: any) {
    console.error('[AuthMaintenance] Failed to prune expired rate limits:', err.message);
    return 0;
  }
}

/**
 * Prunes expired and long-revoked tokens from parent_refresh_tokens.
 * Tokens revoked within the retention window (default 30 days) are strictly preserved for reuse detection.
 * @param retentionDays Days to retain revoked tokens for security reuse detection (default 30 days).
 */
export async function pruneExpiredRefreshTokens(retentionDays = 30): Promise<number> {
  const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);
  try {
    const res = await db.delete(parentRefreshTokens)
      .where(
        or(
          and(
            eq(parentRefreshTokens.isRevoked, true),
            lt(parentRefreshTokens.revokedAt, cutoff)
          ),
          lt(parentRefreshTokens.expiresAt, cutoff)
        )
      )
      .returning({ id: parentRefreshTokens.id });
    return res.length;
  } catch (err: any) {
    console.error('[AuthMaintenance] Failed to prune refresh tokens:', err.message);
    return 0;
  }
}

/**
 * Prunes expired or consumed tokens from parent_verification_tokens.
 * @param retentionHours Hours to retain used or expired tokens (default 48 hours).
 */
export async function pruneExpiredVerificationTokens(retentionHours = 48): Promise<number> {
  const cutoff = new Date(Date.now() - retentionHours * 60 * 60 * 1000);
  try {
    const res = await db.delete(parentVerificationTokens)
      .where(
        or(
          and(
            eq(parentVerificationTokens.isUsed, true),
            lt(parentVerificationTokens.createdAt, cutoff)
          ),
          and(
            eq(parentVerificationTokens.status, 'invalidated'),
            lt(parentVerificationTokens.createdAt, cutoff)
          ),
          lt(parentVerificationTokens.expiresAt, cutoff)
        )
      )
      .returning({ id: parentVerificationTokens.id });
    return res.length;
  } catch (err: any) {
    console.error('[AuthMaintenance] Failed to prune verification tokens:', err.message);
    return 0;
  }
}

/**
 * Runs all scheduled authentication database maintenance routines.
 */
export async function runAllAuthMaintenance(): Promise<MaintenanceReport> {
  const [rateLimitsPruned, refreshTokensPruned, verificationTokensPruned] = await Promise.all([
    pruneExpiredRateLimits(),
    pruneExpiredRefreshTokens(),
    pruneExpiredVerificationTokens(),
  ]);

  return {
    rateLimitsPruned,
    refreshTokensPruned,
    verificationTokensPruned,
    timestamp: new Date().toISOString(),
  };
}
