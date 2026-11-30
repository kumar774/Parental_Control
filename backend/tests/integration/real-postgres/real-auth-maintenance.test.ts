import crypto from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  getVerifiedRealPostgresConnection,
  VerifiedDbConnection,
} from './real-postgres-harness';
import {
  AUTH_MAINTENANCE_ADVISORY_LOCK_ID,
  pruneExpiredRateLimits,
  pruneExpiredRefreshTokens,
  pruneExpiredVerificationTokens,
  runAllAuthMaintenance,
} from '../../../src/services/auth-maintenance.service';

describe('Real PostgreSQL Authentication Maintenance Integration Tests', () => {
  let conn: VerifiedDbConnection;
  let parentId: string;
  const rateKeys: string[] = [];

  const registerRateKey = (tag: string) => {
    const key = `real-maint:${crypto.randomUUID()}:${tag}`;
    rateKeys.push(key);
    return key;
  };

  const addRateLimit = async (key: string, expiresAt: number) => {
    await conn.pool.query(
      'INSERT INTO parent_rate_limits ("key", count, window_started_at, expires_at) VALUES ($1, 1, $2, $3)',
      [key, Date.now() - 60000, expiresAt],
    );
  };

  before(async () => {
    conn = await getVerifiedRealPostgresConnection();
    const email = `real-maint-${crypto.randomUUID()}@example.invalid`;
    const bindingCode = crypto.randomInt(100000000, 1000000000).toString();
    const inserted = await conn.pool.query<{ id: string }>(
      `INSERT INTO users (email, binding_code, full_name, email_verified, status)
       VALUES ($1, $2, 'Maintenance RealPG Fixture', true, 'active') RETURNING id`,
      [email, bindingCode],
    );
    parentId = inserted.rows[0]!.id;
  });

  after(async () => {
    if (rateKeys.length) {
      await conn.pool.query('DELETE FROM parent_rate_limits WHERE "key" = ANY($1::text[])', [rateKeys]);
    }
    if (parentId) {
      await conn.pool.query('DELETE FROM parent_verification_tokens WHERE parent_id = $1', [parentId]);
      await conn.pool.query('DELETE FROM parent_refresh_tokens WHERE parent_id = $1', [parentId]);
      await conn.pool.query('DELETE FROM users WHERE id = $1', [parentId]);
    }
  });

  it('1. Prunes expired limits and expired replay markers while preserving active rows', async () => {
    const expiredKey = registerRateKey('expired-limit');
    const activeKey = registerRateKey('active-limit');
    const oldReplayKey = `replay:completion_token:${crypto.randomUUID()}`;
    const activeReplayKey = `used_completion_token:${crypto.randomUUID()}`;
    rateKeys.push(oldReplayKey, activeReplayKey);
    const now = Date.now();
    await addRateLimit(expiredKey, now - 300000);
    await addRateLimit(activeKey, now + 3600000);
    await addRateLimit(oldReplayKey, now - 300000);
    await addRateLimit(activeReplayKey, now + 3600000);

    const deleted = await pruneExpiredRateLimits(0, { querier: conn.pool, batchSize: 20, maxBatches: 2 });
    assert.ok(deleted >= 2);
    const remaining = await conn.pool.query<{ key: string }>(
      'SELECT "key" FROM parent_rate_limits WHERE "key" = ANY($1::text[]) ORDER BY "key"',
      [[activeKey, activeReplayKey]],
    );
    assert.deepEqual(remaining.rows.map((row) => row.key).sort(), [activeKey, activeReplayKey].sort());
    const deletedReplay = await conn.pool.query('SELECT 1 FROM parent_rate_limits WHERE "key" = $1', [oldReplayKey]);
    assert.equal(deletedReplay.rowCount, 0, 'expired replay marker is removed only after its safe expiry');
  });

  it('2. Preserves active refresh credentials and recent rotation history while pruning eligible history and OTP rows', async () => {
    const now = Date.now();
    const refreshRows = [
      { label: 'old-revoked', revoked: true, revokedAt: new Date(now - 40 * 86400000), expiresAt: new Date(now - 10 * 86400000) },
      { label: 'recent-revoked', revoked: true, revokedAt: new Date(now - 5 * 86400000), expiresAt: new Date(now - 1 * 86400000) },
      { label: 'expired', revoked: false, revokedAt: null, expiresAt: new Date(now - 40 * 86400000) },
      { label: 'active', revoked: false, revokedAt: null, expiresAt: new Date(now + 86400000) },
    ];
    const refreshIds: Record<string, string> = {};
    for (const row of refreshRows) {
      const tokenHash = crypto.createHash('sha256').update(`${parentId}:${row.label}`).digest('hex');
      const result = await conn.pool.query<{ id: string }>(
        `INSERT INTO parent_refresh_tokens (parent_id, token_hash, is_revoked, revoked_at, expires_at)
         VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [parentId, tokenHash, row.revoked, row.revokedAt, row.expiresAt],
      );
      refreshIds[row.label] = result.rows[0]!.id;
    }

    const oldConsumed = await conn.pool.query<{ id: string }>(
      `INSERT INTO parent_verification_tokens (parent_id, email, token_hash, type, is_used, status, used_at, expires_at)
       VALUES ($1, 'maintenance@example.invalid', $2, 'password_reset', true, 'used', $3, $4) RETURNING id`,
      [parentId, crypto.randomBytes(32).toString('hex'), new Date(now - 60 * 3600000), new Date(now - 59 * 3600000)],
    );
    const expiredOtp = await conn.pool.query<{ id: string }>(
      `INSERT INTO parent_verification_tokens (parent_id, email, token_hash, type, is_used, status, expires_at)
       VALUES ($1, 'maintenance@example.invalid', $2, 'email_verification', false, 'pending', $3) RETURNING id`,
      [parentId, crypto.randomBytes(32).toString('hex'), new Date(now - 60 * 3600000)],
    );
    const activeOtp = await conn.pool.query<{ id: string }>(
      `INSERT INTO parent_verification_tokens (parent_id, email, token_hash, type, is_used, status, expires_at)
       VALUES ($1, 'maintenance@example.invalid', $2, 'password_reset', false, 'pending', $3) RETURNING id`,
      [parentId, crypto.randomBytes(32).toString('hex'), new Date(now + 3600000)],
    );

    assert.equal(await pruneExpiredRefreshTokens(30, { querier: conn.pool, batchSize: 20, maxBatches: 2 }), 2);
    assert.equal(await pruneExpiredVerificationTokens(48, { querier: conn.pool, batchSize: 20, maxBatches: 2 }), 2);

    const refreshAfter = await conn.pool.query<{ id: string; revoked_at: Date | null }>(
      'SELECT id, revoked_at FROM parent_refresh_tokens WHERE parent_id = $1', [parentId],
    );
    assert.equal(refreshAfter.rows.length, 2);
    assert.ok(refreshAfter.rows.some((row) => row.id === refreshIds.active));
    const recentHistory = refreshAfter.rows.find((row) => row.id === refreshIds['recent-revoked']);
    assert.ok(recentHistory);
    assert.equal(recentHistory.revoked_at?.getTime(), refreshRows[1]!.revokedAt!.getTime());

    const otpAfter = await conn.pool.query<{ id: string }>(
      'SELECT id FROM parent_verification_tokens WHERE parent_id = $1', [parentId],
    );
    assert.equal(otpAfter.rows.length, 1);
    assert.equal(otpAfter.rows[0]!.id, activeOtp.rows[0]!.id);
    assert.ok(!otpAfter.rows.some((row) => row.id === oldConsumed.rows[0]!.id || row.id === expiredOtp.rows[0]!.id));
  });

  it('3. Enforces a real one-batch deletion limit in PostgreSQL', async () => {
    const keys = [registerRateKey('batch-1'), registerRateKey('batch-2'), registerRateKey('batch-3')];
    for (const key of keys) await addRateLimit(key, Date.now() - 60000);
    const deleted = await pruneExpiredRateLimits(0, { querier: conn.pool, batchSize: 1, maxBatches: 1 });
    assert.equal(deleted, 1);
    const remaining = await conn.pool.query<{ key: string }>(
      'SELECT "key" FROM parent_rate_limits WHERE "key" = ANY($1::text[])', [keys],
    );
    assert.equal(remaining.rows.length, 2);
    await conn.pool.query('DELETE FROM parent_rate_limits WHERE "key" = ANY($1::text[])', [keys]);
  });

  it('4. Concurrently renewed row is shielded by revalidation and advisory lock serializes instances', async () => {
    const key = registerRateKey('concurrent-renewal');
    await addRateLimit(key, Date.now() - 60000);
    const renewer = await conn.pool.connect();
    try {
      await renewer.query('BEGIN');
      await renewer.query('UPDATE parent_rate_limits SET expires_at = $2 WHERE "key" = $1', [key, Date.now() + 3600000]);
      const deleted = await pruneExpiredRateLimits(0, { querier: conn.pool, batchSize: 10, maxBatches: 1 });
      assert.equal(deleted, 0);
      await renewer.query('COMMIT');
    } catch (error) {
      await renewer.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      renewer.release();
    }
    const renewed = await conn.pool.query<{ expires_at: string }>('SELECT expires_at FROM parent_rate_limits WHERE "key" = $1', [key]);
    assert.equal(renewed.rowCount, 1);
    assert.ok(Number(renewed.rows[0]!.expires_at) > Date.now());

    // Advisory lock contention across real PostgreSQL connections
    const locker = await conn.pool.connect();
    try {
      await locker.query('SELECT pg_advisory_lock($1)', [AUTH_MAINTENANCE_ADVISORY_LOCK_ID]);
      const report = await runAllAuthMaintenance({ pool: conn.pool as any, batchSize: 5, maxBatches: 1 });
      assert.equal(report.status, 'lock_contention');
      assert.equal(report.lockAcquired, false);
    } finally {
      await locker.query('SELECT pg_advisory_unlock($1)', [AUTH_MAINTENANCE_ADVISORY_LOCK_ID]).catch(() => {});
      locker.release();
    }
  });
});
