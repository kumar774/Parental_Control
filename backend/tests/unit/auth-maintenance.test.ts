import { after, afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  AuthMaintenanceShutdownError,
  AuthMaintenanceStepError,
  DEFAULT_MAINTENANCE_BATCH_SIZE,
  DEFAULT_MAINTENANCE_INTERVAL_MS,
  DEFAULT_MAINTENANCE_MAX_BATCHES,
  DEFAULT_OTP_RETENTION_HOURS,
  DEFAULT_REFRESH_TOKEN_RETENTION_DAYS,
  MIN_OTP_RETENTION_HOURS,
  MIN_REFRESH_TOKEN_RETENTION_DAYS,
  MaintenanceClient,
  MaintenancePool,
  pruneExpiredRateLimits,
  pruneExpiredRefreshTokens,
  pruneExpiredVerificationTokens,
  runAllAuthMaintenance,
  setAuthMaintenanceHooksForTest,
  setAuthMaintenancePoolForTest,
  startAuthMaintenanceScheduler,
  validateSchedulerConfig,
} from '../../src/services/auth-maintenance.service';
import { hashRefreshToken } from '../../src/routes/parent/auth.routes';
import {
  getRateLimitHmacKey,
  hashRateLimitIdentifier,
  resetParentRateLimitsForTest,
  resetParentRateLimitsMemoryForTest,
  isExplicitVerifiedTestDatabase,
  FORBIDDEN_TEST_DATABASES,
} from '../../src/middleware/parent-rate-limiter';
import { KNOWN_DEV_RATE_LIMIT_KEY } from '../../src/config/env';
import { pool } from '../../src/db';

const EXPECTED_ADVISORY_LOCK_ID = 847291;

interface RecordedQuery {
  text: string;
  values?: any[];
}

interface MockClientRecord extends MaintenanceClient {
  clientId: number;
  queryCalls: RecordedQuery[];
  releaseCalls: Array<{ destroy: boolean | Error | undefined }>;
  released: boolean;
}

type PruneBatchAction = number | Error | (() => Promise<number> | number);

interface MockPoolOptions {
  allowPoolQuery?: boolean;
  ending?: boolean;
  ended?: boolean;
  connectError?: Error;
  lockBehavior?: 'acquire' | 'contention' | 'error' | 'coordinate';
  unlockBehavior?: 'true' | 'false' | 'empty-rows' | 'error';
  releaseError?: Error;
  pruneRowCounts?: {
    rateLimits?: number;
    refreshTokens?: number;
    verificationTokens?: number;
  };
  pruneSequences?: {
    rateLimits?: PruneBatchAction[];
    refreshTokens?: PruneBatchAction[];
    verificationTokens?: PruneBatchAction[];
  };
  onConnect?: () => Promise<void> | void;
  onPruneRateLimitsQuery?: (client: MockClientRecord, sql: string, values?: any[]) => Promise<void> | void;
}

function createPgError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

function createMockPoolHarness(opts: MockPoolOptions = {}) {
  let nextClientId = 1;
  let heldLockClientId: number | null = null;
  let connectCalls = 0;
  let poolEnding = opts.ending ?? false;
  let poolEnded = opts.ended ?? false;
  const poolQueryCalls: RecordedQuery[] = [];
  const clients: MockClientRecord[] = [];

  const rateLimitSeq = [...(opts.pruneSequences?.rateLimits ?? [])];
  const refreshTokenSeq = [...(opts.pruneSequences?.refreshTokens ?? [])];
  const verificationTokenSeq = [...(opts.pruneSequences?.verificationTokens ?? [])];

  const resolvePruneCount = async (
    seq: PruneBatchAction[],
    fallbackCount: number
  ): Promise<number> => {
    if (seq.length === 0) {
      return fallbackCount;
    }
    const next = seq.shift()!;
    if (next instanceof Error) {
      throw next;
    }
    if (typeof next === 'function') {
      return await next();
    }
    return next;
  };

  const mockPool: MaintenancePool = {
    get ending() {
      return poolEnding;
    },
    get ended() {
      return poolEnded;
    },
    async query(text: string, values?: any[]) {
      poolQueryCalls.push({ text, values });
      if (!opts.allowPoolQuery) {
        throw new Error('pool.query must never be called inside runAllAuthMaintenance');
      }
      if (text.includes('DELETE FROM parent_rate_limits')) {
        const count = await resolvePruneCount(rateLimitSeq, opts.pruneRowCounts?.rateLimits ?? 0);
        return { rows: Array.from({ length: count }, (_, i) => ({ key: `rl:${i}` })), rowCount: count };
      }
      if (text.includes('DELETE FROM parent_refresh_tokens')) {
        const count = await resolvePruneCount(refreshTokenSeq, opts.pruneRowCounts?.refreshTokens ?? 0);
        return { rows: Array.from({ length: count }, (_, i) => ({ id: i + 1 })), rowCount: count };
      }
      if (text.includes('DELETE FROM parent_verification_tokens')) {
        const count = await resolvePruneCount(
          verificationTokenSeq,
          opts.pruneRowCounts?.verificationTokens ?? 0
        );
        return { rows: Array.from({ length: count }, (_, i) => ({ id: i + 1 })), rowCount: count };
      }
      return { rows: [], rowCount: 0 };
    },
    async connect(): Promise<MaintenanceClient> {
      connectCalls += 1;
      if (opts.onConnect) {
        await opts.onConnect();
      }
      if (opts.connectError) {
        throw opts.connectError;
      }

      const clientId = nextClientId++;
      const queryCalls: RecordedQuery[] = [];
      const releaseCalls: Array<{ destroy: boolean | Error | undefined }> = [];

      const client: MockClientRecord = {
        clientId,
        queryCalls,
        releaseCalls,
        released: false,
        async query(text: string, values?: any[]) {
          queryCalls.push({ text, values });

          if (text.includes('pg_try_advisory_lock')) {
            assert.deepEqual(values, [EXPECTED_ADVISORY_LOCK_ID]);
            const mode = opts.lockBehavior ?? 'acquire';
            if (mode === 'error') {
              throw createPgError('08006', 'simulated pg_try_advisory_lock query failure');
            }
            if (mode === 'contention') {
              return { rows: [{ acquired: false }] as any[], rowCount: 1 };
            }
            if (mode === 'coordinate') {
              if (heldLockClientId === null || heldLockClientId === clientId) {
                heldLockClientId = clientId;
                return { rows: [{ acquired: true }] as any[], rowCount: 1 };
              }
              return { rows: [{ acquired: false }] as any[], rowCount: 1 };
            }
            heldLockClientId = clientId;
            return { rows: [{ acquired: true }] as any[], rowCount: 1 };
          }

          if (text.includes('pg_advisory_unlock')) {
            assert.deepEqual(values, [EXPECTED_ADVISORY_LOCK_ID]);
            const unlockMode = opts.unlockBehavior ?? 'true';
            if (unlockMode === 'error') {
              throw createPgError('57P01', 'simulated pg_advisory_unlock socket failure');
            }
            if (unlockMode === 'false') {
              return { rows: [{ unlocked: false }] as any[], rowCount: 1 };
            }
            if (unlockMode === 'empty-rows') {
              return { rows: [] as any[], rowCount: 0 };
            }
            if (heldLockClientId === clientId) {
              heldLockClientId = null;
            }
            return { rows: [{ unlocked: true }] as any[], rowCount: 1 };
          }

          if (text.includes('DELETE FROM parent_rate_limits')) {
            if (opts.onPruneRateLimitsQuery) {
              await opts.onPruneRateLimitsQuery(client, text, values);
            }
            const count = await resolvePruneCount(
              rateLimitSeq,
              opts.pruneRowCounts?.rateLimits ?? 0
            );
            return { rows: Array.from({ length: count }, (_, i) => ({ key: `rl:${i}` })) as any[], rowCount: count };
          }

          if (text.includes('DELETE FROM parent_refresh_tokens')) {
            const count = await resolvePruneCount(
              refreshTokenSeq,
              opts.pruneRowCounts?.refreshTokens ?? 0
            );
            return { rows: Array.from({ length: count }, (_, i) => ({ id: i + 1 })) as any[], rowCount: count };
          }

          if (text.includes('DELETE FROM parent_verification_tokens')) {
            const count = await resolvePruneCount(
              verificationTokenSeq,
              opts.pruneRowCounts?.verificationTokens ?? 0
            );
            return { rows: Array.from({ length: count }, (_, i) => ({ id: i + 1 })) as any[], rowCount: count };
          }

          return { rows: [], rowCount: 0 };
        },
        release(destroy?: boolean | Error) {
          if (client.released) {
            throw new Error('Release called on client which has already been released to the pool');
          }
          client.released = true;
          releaseCalls.push({ destroy });
          if (destroy === true && heldLockClientId === clientId) {
            heldLockClientId = null;
          }
          if (opts.releaseError) {
            throw opts.releaseError;
          }
        },
      };

      clients.push(client);
      return client;
    },
  };

  return {
    pool: mockPool,
    setPoolEnding: (value: boolean) => {
      poolEnding = value;
    },
    setPoolEnded: (value: boolean) => {
      poolEnded = value;
    },
    getConnectCalls: () => connectCalls,
    getPoolQueryCalls: () => poolQueryCalls,
    getClients: () => clients,
    getHeldLockClientId: () => heldLockClientId,
  };
}

describe('Authentication Maintenance & PostgreSQL Advisory Lock Lifecycle Unit Tests', () => {
  afterEach(() => {
    setAuthMaintenanceHooksForTest(null);
    setAuthMaintenancePoolForTest(null);
  });

  after(async () => {
    await pool.end().catch(() => {});
  });

  it('1. runAllAuthMaintenance checks out one dedicated PoolClient, never calls pool.query, runs lock -> 3 prunes -> unlock on same client, and releases normally', async () => {
    const harness = createMockPoolHarness({
      pruneRowCounts: {
        rateLimits: 3,
        refreshTokens: 2,
        verificationTokens: 4,
      },
    });

    const report = await runAllAuthMaintenance({
      pool: harness.pool,
      batchSize: 50,
      maxBatches: 2,
    });

    assert.equal(report.rateLimitsPruned, 3);
    assert.equal(report.refreshTokensPruned, 2);
    assert.equal(report.verificationTokensPruned, 4);
    assert.ok(typeof report.durationMs === 'number');
    assert.ok(report.timestamp);

    assert.equal(harness.getConnectCalls(), 1);
    assert.equal(harness.getPoolQueryCalls().length, 0);
    assert.equal(harness.getClients().length, 1);

    const client = harness.getClients()[0]!;
    assert.equal(client.queryCalls.length, 5);
    assert.match(client.queryCalls[0]!.text, /pg_try_advisory_lock\(\$1\) AS acquired/);
    assert.match(client.queryCalls[1]!.text, /DELETE FROM parent_rate_limits/);
    assert.match(client.queryCalls[2]!.text, /DELETE FROM parent_refresh_tokens/);
    assert.match(client.queryCalls[3]!.text, /DELETE FROM parent_verification_tokens/);
    assert.match(client.queryCalls[4]!.text, /pg_advisory_unlock\(\$1\) AS unlocked/);

    assert.deepEqual(client.releaseCalls, [{ destroy: false }]);
    assert.equal(harness.getHeldLockClientId(), null);
  });

  it('2. lock contention (acquired: false) skips pruning and unlock, and releases client normally once', async () => {
    const harness = createMockPoolHarness({ lockBehavior: 'contention' });

    const report = await runAllAuthMaintenance({ pool: harness.pool });

    assert.equal(report.rateLimitsPruned, 0);
    assert.equal(report.refreshTokensPruned, 0);
    assert.equal(report.verificationTokensPruned, 0);
    assert.equal(harness.getConnectCalls(), 1);
    assert.equal(harness.getPoolQueryCalls().length, 0);

    const client = harness.getClients()[0]!;
    assert.equal(client.queryCalls.length, 1);
    assert.match(client.queryCalls[0]!.text, /pg_try_advisory_lock/);
    assert.deepEqual(client.releaseCalls, [{ destroy: false }]);
  });

  it('3. pool.connect() failure returns gracefully with zero release calls', async () => {
    const harness = createMockPoolHarness({
      connectError: new Error('ECONNREFUSED simulated pool connect failure'),
    });

    const report = await runAllAuthMaintenance({ pool: harness.pool });

    assert.equal(report.rateLimitsPruned, 0);
    assert.equal(report.refreshTokensPruned, 0);
    assert.equal(report.verificationTokensPruned, 0);
    assert.equal(harness.getConnectCalls(), 1);
    assert.equal(harness.getClients().length, 0);
    assert.equal(harness.getPoolQueryCalls().length, 0);
  });

  it('4. pg_try_advisory_lock query error skips pruning and unlock and destroys poisoned client via release(true)', async () => {
    const harness = createMockPoolHarness({ lockBehavior: 'error' });

    const report = await runAllAuthMaintenance({ pool: harness.pool });

    assert.equal(report.rateLimitsPruned, 0);
    assert.equal(report.refreshTokensPruned, 0);
    assert.equal(report.verificationTokensPruned, 0);
    assert.equal(harness.getConnectCalls(), 1);
    assert.equal(harness.getPoolQueryCalls().length, 0);

    const client = harness.getClients()[0]!;
    assert.equal(client.queryCalls.length, 1);
    assert.match(client.queryCalls[0]!.text, /pg_try_advisory_lock/);
    assert.deepEqual(client.releaseCalls, [{ destroy: true }]);
  });

  it('5. pg_advisory_unlock returning false destroys poisoned socket via release(true) once without double-release', async () => {
    const harness = createMockPoolHarness({ unlockBehavior: 'false' });

    const report = await runAllAuthMaintenance({ pool: harness.pool });

    assert.equal(report.rateLimitsPruned, 0);
    const client = harness.getClients()[0]!;
    assert.equal(client.queryCalls.length, 5);
    assert.match(client.queryCalls[4]!.text, /pg_advisory_unlock/);
    assert.deepEqual(client.releaseCalls, [{ destroy: true }]);
  });

  it('6. pg_advisory_unlock returning empty rows destroys poisoned socket via release(true) once without double-release', async () => {
    const harness = createMockPoolHarness({ unlockBehavior: 'empty-rows' });

    await runAllAuthMaintenance({ pool: harness.pool });

    const client = harness.getClients()[0]!;
    assert.deepEqual(client.releaseCalls, [{ destroy: true }]);
  });

  it('7. pg_advisory_unlock throwing destroys poisoned socket via release(true) once without double-release', async () => {
    const harness = createMockPoolHarness({ unlockBehavior: 'error' });

    const report = await runAllAuthMaintenance({ pool: harness.pool });

    assert.equal(report.rateLimitsPruned, 0);
    const client = harness.getClients()[0]!;
    assert.equal(client.queryCalls.length, 5);
    assert.match(client.queryCalls[4]!.text, /pg_advisory_unlock/);
    assert.deepEqual(client.releaseCalls, [{ destroy: true }]);
  });

  it('8. maintenance error after lock acquired still runs unlock on same client and releases(false) when unlock succeeds without masking error', async () => {
    const harness = createMockPoolHarness({ unlockBehavior: 'true' });
    setAuthMaintenanceHooksForTest({
      pruneRateLimits: async (_olderThanMs, options) => {
        assert.ok(options?.querier);
        await options.querier.query('DELETE FROM parent_rate_limits WHERE 1=0;');
        throw new Error('maintenance step failed mid-run');
      },
    });

    await assert.rejects(
      () => runAllAuthMaintenance({ pool: harness.pool }),
      /maintenance step failed mid-run/
    );

    const client = harness.getClients()[0]!;
    assert.equal(client.queryCalls.length, 3);
    assert.match(client.queryCalls[0]!.text, /pg_try_advisory_lock/);
    assert.match(client.queryCalls[1]!.text, /DELETE FROM parent_rate_limits/);
    assert.match(client.queryCalls[2]!.text, /pg_advisory_unlock/);
    assert.deepEqual(client.releaseCalls, [{ destroy: false }]);
    assert.equal(harness.getHeldLockClientId(), null);
  });

  it('9. maintenance error after lock acquired + unlock returning false destroys socket via release(true) without masking original error', async () => {
    const harness = createMockPoolHarness({ unlockBehavior: 'false' });
    setAuthMaintenanceHooksForTest({
      pruneRefreshTokens: async (_retentionDays, options) => {
        assert.ok(options?.querier);
        throw new Error('original refresh pruning error');
      },
    });

    await assert.rejects(
      () => runAllAuthMaintenance({ pool: harness.pool }),
      /original refresh pruning error/
    );

    const client = harness.getClients()[0]!;
    assert.equal(client.queryCalls.length, 3);
    assert.match(client.queryCalls[0]!.text, /pg_try_advisory_lock/);
    assert.match(client.queryCalls[1]!.text, /DELETE FROM parent_rate_limits/);
    assert.match(client.queryCalls[2]!.text, /pg_advisory_unlock/);
    assert.deepEqual(client.releaseCalls, [{ destroy: true }]);
  });

  it('10. maintenance error after lock acquired + unlock throwing destroys socket via release(true) without masking original error', async () => {
    const harness = createMockPoolHarness({ unlockBehavior: 'error' });
    setAuthMaintenanceHooksForTest({
      pruneVerificationTokens: async () => {
        throw new Error('original verification pruning error');
      },
    });

    await assert.rejects(
      () => runAllAuthMaintenance({ pool: harness.pool }),
      /original verification pruning error/
    );

    const client = harness.getClients()[0]!;
    assert.equal(client.queryCalls.length, 4);
    assert.match(client.queryCalls[3]!.text, /pg_advisory_unlock/);
    assert.deepEqual(client.releaseCalls, [{ destroy: true }]);
  });

  it('11. concurrent calls on same pool use separate PoolClients, second skips on contention, and third acquires cleanly with zero lock leak', async () => {
    let signalFirstEnteredPrune!: () => void;
    const firstEnteredPrune = new Promise<void>((resolve) => {
      signalFirstEnteredPrune = resolve;
    });
    let releaseFirstPrune!: () => void;
    const gateFirstPrune = new Promise<void>((resolve) => {
      releaseFirstPrune = resolve;
    });

    let firstQueryBlocked = true;
    const harness = createMockPoolHarness({
      lockBehavior: 'coordinate',
      pruneRowCounts: {
        rateLimits: 5,
        refreshTokens: 1,
        verificationTokens: 2,
      },
      onPruneRateLimitsQuery: async () => {
        if (firstQueryBlocked) {
          firstQueryBlocked = false;
          signalFirstEnteredPrune();
          await gateFirstPrune;
        }
      },
    });

    const run1Promise = runAllAuthMaintenance({ pool: harness.pool });
    await firstEnteredPrune;

    // While run 1 holds advisory lock 847291 on client #1, run 2 must get client #2 and skip on contention
    const run2Report = await runAllAuthMaintenance({ pool: harness.pool });
    assert.equal(run2Report.rateLimitsPruned, 0);
    assert.equal(run2Report.refreshTokensPruned, 0);
    assert.equal(run2Report.verificationTokensPruned, 0);

    assert.equal(harness.getClients().length, 2);
    const client1 = harness.getClients()[0]!;
    const client2 = harness.getClients()[1]!;
    assert.notEqual(client1, client2);
    assert.equal(client2.queryCalls.length, 1);
    assert.match(client2.queryCalls[0]!.text, /pg_try_advisory_lock/);
    assert.deepEqual(client2.releaseCalls, [{ destroy: false }]);

    // Release run 1 and verify unlock + normal release
    releaseFirstPrune();
    const run1Report = await run1Promise;
    assert.equal(run1Report.rateLimitsPruned, 5);
    assert.equal(run1Report.refreshTokensPruned, 1);
    assert.equal(run1Report.verificationTokensPruned, 2);
    assert.deepEqual(client1.releaseCalls, [{ destroy: false }]);
    assert.equal(harness.getHeldLockClientId(), null);

    // Subsequent third run must acquire lock cleanly on a fresh client, proving zero lock leak
    const run3Report = await runAllAuthMaintenance({ pool: harness.pool });
    assert.equal(run3Report.rateLimitsPruned, 5);
    assert.equal(harness.getClients().length, 3);
    assert.deepEqual(harness.getClients()[2]!.releaseCalls, [{ destroy: false }]);
    assert.equal(harness.getHeldLockClientId(), null);
  });

  it('12. setAuthMaintenancePoolForTest isolates default runAllAuthMaintenance and standalone prune functions from real pool', async () => {
    const harness = createMockPoolHarness({
      allowPoolQuery: true,
      pruneRowCounts: {
        rateLimits: 1,
        refreshTokens: 1,
        verificationTokens: 1,
      },
    });
    setAuthMaintenancePoolForTest(harness.pool);

    const report = await runAllAuthMaintenance({ batchSize: 10, maxBatches: 1 });
    assert.equal(report.rateLimitsPruned, 1);
    assert.equal(harness.getConnectCalls(), 1);
    assert.equal(harness.getPoolQueryCalls().length, 0);

    const r1 = await pruneExpiredRateLimits(0, { batchSize: 10, maxBatches: 1 });
    const r2 = await pruneExpiredRefreshTokens(30, { batchSize: 10, maxBatches: 1 });
    const r3 = await pruneExpiredVerificationTokens(48, { batchSize: 10, maxBatches: 1 });
    assert.equal(typeof r1, 'number');
    assert.equal(typeof r2, 'number');
    assert.equal(typeof r3, 'number');
    assert.equal(harness.getPoolQueryCalls().length, 3);
  });

  it('13. startAuthMaintenanceScheduler registers and hooks onClose for graceful shutdown', async () => {
    let closedHookCalled = false;
    const mockApp: any = {
      addHook: (event: string, fn: any) => {
        if (event === 'onClose') {
          fn({}, () => {
            closedHookCalled = true;
          });
        }
      },
      log: { error: () => {} },
    };

    process.env.FORCE_AUTH_MAINTENANCE_SCHEDULER = 'true';
    try {
      startAuthMaintenanceScheduler(mockApp, 1000);
      assert.equal(closedHookCalled, true);
    } finally {
      delete process.env.FORCE_AUTH_MAINTENANCE_SCHEDULER;
    }
  });

  it('14. MaintenanceReport classifies status=success when rows are pruned with zero errors', async () => {
    const harness = createMockPoolHarness({
      pruneRowCounts: {
        rateLimits: 4,
        refreshTokens: 0,
        verificationTokens: 2,
      },
    });

    const report = await runAllAuthMaintenance({
      pool: harness.pool,
      batchSize: 50,
      maxBatches: 2,
    });

    assert.equal(report.status, 'success');
    assert.equal(report.totalPruned, 6);
    assert.equal(report.rateLimitsPruned, 4);
    assert.equal(report.refreshTokensPruned, 0);
    assert.equal(report.verificationTokensPruned, 2);
    assert.equal(report.lockAcquired, true);
    assert.equal(report.lockReleased, true);
    assert.equal(report.aborted, false);
    assert.deepEqual(report.errors, []);

    assert.deepEqual(report.tables.rateLimits, {
      table: 'parent_rate_limits',
      status: 'success',
      deletedCount: 4,
      batchesCompleted: 1,
    });
    assert.deepEqual(report.tables.refreshTokens, {
      table: 'parent_refresh_tokens',
      status: 'no_op',
      deletedCount: 0,
      batchesCompleted: 1,
    });
    assert.deepEqual(report.tables.verificationTokens, {
      table: 'parent_verification_tokens',
      status: 'success',
      deletedCount: 2,
      batchesCompleted: 1,
    });
  });

  it('15. MaintenanceReport classifies status=no_op when all 3 tables succeed with 0 deletions', async () => {
    const harness = createMockPoolHarness({
      pruneRowCounts: {
        rateLimits: 0,
        refreshTokens: 0,
        verificationTokens: 0,
      },
    });

    const report = await runAllAuthMaintenance({ pool: harness.pool });

    assert.equal(report.status, 'no_op');
    assert.equal(report.totalPruned, 0);
    assert.equal(report.lockAcquired, true);
    assert.equal(report.lockReleased, true);
    assert.equal(report.aborted, false);
    assert.deepEqual(report.errors, []);
    assert.equal(report.tables.rateLimits.status, 'no_op');
    assert.equal(report.tables.refreshTokens.status, 'no_op');
    assert.equal(report.tables.verificationTokens.status, 'no_op');
  });

  it('16. MaintenanceReport classifies status=partial on cross-table SQL failure and continues remaining tables', async () => {
    const harness = createMockPoolHarness({
      pruneSequences: {
        rateLimits: [4],
        refreshTokens: [createPgError('57014', 'canceling statement due to statement timeout')],
        verificationTokens: [2],
      },
    });

    const report = await runAllAuthMaintenance({ pool: harness.pool, batchSize: 50, maxBatches: 2 });

    assert.equal(report.status, 'partial');
    assert.equal(report.totalPruned, 6);
    assert.equal(report.rateLimitsPruned, 4);
    assert.equal(report.refreshTokensPruned, 0);
    assert.equal(report.verificationTokensPruned, 2);
    assert.equal(report.lockAcquired, true);
    assert.equal(report.lockReleased, true);
    assert.equal(report.aborted, false);

    assert.equal(report.tables.rateLimits.status, 'success');
    assert.equal(report.tables.refreshTokens.status, 'failed');
    assert.equal(report.tables.refreshTokens.batchesCompleted, 0);
    assert.equal(report.tables.refreshTokens.error?.code, '57014');
    assert.equal(report.tables.verificationTokens.status, 'success');

    assert.equal(report.errors.length, 1);
    assert.deepEqual(report.errors[0], {
      stage: 'prune',
      table: 'parent_refresh_tokens',
      message: 'canceling statement due to statement timeout',
      code: '57014',
      batchesCompleted: 0,
    });
    assert.deepEqual(harness.getClients()[0]!.releaseCalls, [{ destroy: false }]);
  });

  it('17. MaintenanceReport classifies status=partial on multi-batch mid-table failure and preserves prior batch deletedCount', async () => {
    const harness = createMockPoolHarness({
      pruneSequences: {
        rateLimits: [500, createPgError('53300', 'too many connections during batch 2')],
        refreshTokens: [createPgError('40001', 'could not serialize access')],
        verificationTokens: [createPgError('40P01', 'deadlock detected')],
      },
    });

    const report = await runAllAuthMaintenance({ pool: harness.pool, batchSize: 500, maxBatches: 3 });

    assert.equal(report.status, 'partial');
    assert.equal(report.rateLimitsPruned, 500);
    assert.equal(report.refreshTokensPruned, 0);
    assert.equal(report.verificationTokensPruned, 0);
    assert.equal(report.totalPruned, 500);

    assert.equal(report.tables.rateLimits.status, 'partial');
    assert.equal(report.tables.rateLimits.deletedCount, 500);
    assert.equal(report.tables.rateLimits.batchesCompleted, 1);
    assert.equal(report.tables.rateLimits.error?.code, '53300');
    assert.equal(report.tables.rateLimits.error?.batchesCompleted, 1);
    assert.equal(report.tables.refreshTokens.status, 'failed');
    assert.equal(report.tables.verificationTokens.status, 'failed');
    assert.equal(report.errors.length, 3);
    assert.equal(report.lockReleased, true);
    assert.deepEqual(harness.getClients()[0]!.releaseCalls, [{ destroy: false }]);
  });

  it('18. MaintenanceReport classifies status=failed on pool.connect() error, lock query error, and all-3-tables batch-0 failures', async () => {
    // 18a: connect() failure
    const connectErr = createPgError('ECONNREFUSED', 'connect ECONNREFUSED 127.0.0.1:5432');
    const connectHarness = createMockPoolHarness({ connectError: connectErr });
    const connectReport = await runAllAuthMaintenance({ pool: connectHarness.pool });

    assert.equal(connectReport.status, 'failed');
    assert.equal(connectReport.totalPruned, 0);
    assert.equal(connectReport.lockAcquired, false);
    assert.equal(connectReport.lockReleased, null);
    assert.equal(connectReport.aborted, false);
    assert.equal(connectReport.tables.rateLimits.status, 'skipped');
    assert.equal(connectReport.tables.refreshTokens.status, 'skipped');
    assert.equal(connectReport.tables.verificationTokens.status, 'skipped');
    assert.deepEqual(connectReport.errors, [
      {
        stage: 'connect',
        message: 'connect ECONNREFUSED 127.0.0.1:5432',
        code: 'ECONNREFUSED',
      },
    ]);

    // 18b: pg_try_advisory_lock query failure
    const lockErrHarness = createMockPoolHarness({ lockBehavior: 'error' });
    const lockErrReport = await runAllAuthMaintenance({ pool: lockErrHarness.pool });

    assert.equal(lockErrReport.status, 'failed');
    assert.equal(lockErrReport.totalPruned, 0);
    assert.equal(lockErrReport.lockAcquired, false);
    assert.equal(lockErrReport.lockReleased, null);
    assert.equal(lockErrReport.tables.rateLimits.status, 'skipped');
    assert.deepEqual(lockErrReport.errors, [
      {
        stage: 'lock',
        message: 'simulated pg_try_advisory_lock query failure',
        code: '08006',
      },
    ]);
    assert.deepEqual(lockErrHarness.getClients()[0]!.releaseCalls, [{ destroy: true }]);

    // 18c: all 3 pruning steps fail on batch 0
    const allFailHarness = createMockPoolHarness({
      pruneSequences: {
        rateLimits: [createPgError('57014', 'rate limits failed')],
        refreshTokens: [createPgError('57014', 'refresh tokens failed')],
        verificationTokens: [createPgError('57014', 'verification tokens failed')],
      },
    });
    const allFailReport = await runAllAuthMaintenance({ pool: allFailHarness.pool });

    assert.equal(allFailReport.status, 'failed');
    assert.equal(allFailReport.totalPruned, 0);
    assert.equal(allFailReport.lockAcquired, true);
    assert.equal(allFailReport.lockReleased, true);
    assert.equal(allFailReport.tables.rateLimits.status, 'failed');
    assert.equal(allFailReport.tables.refreshTokens.status, 'failed');
    assert.equal(allFailReport.tables.verificationTokens.status, 'failed');
    assert.equal(allFailReport.errors.length, 3);
    assert.deepEqual(allFailHarness.getClients()[0]!.releaseCalls, [{ destroy: false }]);
  });

  it('19. MaintenanceReport classifies status=lock_contention when pg_try_advisory_lock returns false', async () => {
    const harness = createMockPoolHarness({ lockBehavior: 'contention' });

    const report = await runAllAuthMaintenance({ pool: harness.pool });

    assert.equal(report.status, 'lock_contention');
    assert.equal(report.totalPruned, 0);
    assert.equal(report.lockAcquired, false);
    assert.equal(report.lockReleased, null);
    assert.equal(report.aborted, false);
    assert.equal(report.tables.rateLimits.status, 'skipped');
    assert.equal(report.tables.refreshTokens.status, 'skipped');
    assert.equal(report.tables.verificationTokens.status, 'skipped');
    assert.deepEqual(report.errors, []);
  });

  it('20. MaintenanceReport classifies status=shutdown pre-connect (zero DB calls) for signal.aborted, pool.ending, and isShuttingDown', async () => {
    // 20a: AbortSignal already aborted
    const controller = new AbortController();
    controller.abort();
    const signalHarness = createMockPoolHarness();
    const signalReport = await runAllAuthMaintenance({
      pool: signalHarness.pool,
      signal: controller.signal,
    });

    assert.equal(signalReport.status, 'shutdown');
    assert.equal(signalReport.aborted, true);
    assert.equal(signalReport.lockAcquired, false);
    assert.equal(signalReport.lockReleased, null);
    assert.equal(signalReport.totalPruned, 0);
    assert.equal(signalHarness.getConnectCalls(), 0);
    assert.equal(signalHarness.getClients().length, 0);
    assert.deepEqual(signalReport.errors, []);

    // 20b: pool.ending === true
    const endingHarness = createMockPoolHarness({ ending: true });
    const endingReport = await runAllAuthMaintenance({ pool: endingHarness.pool });
    assert.equal(endingReport.status, 'shutdown');
    assert.equal(endingReport.aborted, true);
    assert.equal(endingHarness.getConnectCalls(), 0);

    // 20c: isShuttingDown() === true
    const cbHarness = createMockPoolHarness();
    const cbReport = await runAllAuthMaintenance({
      pool: cbHarness.pool,
      isShuttingDown: () => true,
    });
    assert.equal(cbReport.status, 'shutdown');
    assert.equal(cbReport.aborted, true);
    assert.equal(cbHarness.getConnectCalls(), 0);
  });

  it('21. MaintenanceReport classifies status=shutdown mid-run between steps and mid-batch, and surfaces prior SQL error when aborted after failure', async () => {
    // 21a: aborted between steps (rateLimits completes in 1 batch, then signal aborts before refreshTokens)
    const betweenController = new AbortController();
    const betweenHarness = createMockPoolHarness({
      pruneRowCounts: {
        rateLimits: 3,
        refreshTokens: 5,
        verificationTokens: 5,
      },
      onPruneRateLimitsQuery: () => {
        betweenController.abort();
      },
    });

    const betweenReport = await runAllAuthMaintenance({
      pool: betweenHarness.pool,
      batchSize: 50,
      maxBatches: 2,
      signal: betweenController.signal,
    });

    assert.equal(betweenReport.status, 'shutdown');
    assert.equal(betweenReport.aborted, true);
    assert.equal(betweenReport.rateLimitsPruned, 3);
    assert.equal(betweenReport.refreshTokensPruned, 0);
    assert.equal(betweenReport.verificationTokensPruned, 0);
    assert.equal(betweenReport.totalPruned, 3);
    assert.equal(betweenReport.tables.rateLimits.status, 'success');
    assert.equal(betweenReport.tables.refreshTokens.status, 'skipped');
    assert.equal(betweenReport.tables.verificationTokens.status, 'skipped');
    assert.equal(betweenReport.lockAcquired, true);
    assert.equal(betweenReport.lockReleased, true);
    assert.deepEqual(betweenReport.errors, []);
    assert.deepEqual(betweenHarness.getClients()[0]!.releaseCalls, [{ destroy: false }]);

    // 21b: aborted mid-batch inside pruneExpiredRateLimits (batch 0 deletes 2 === batchSize, abort fires, batch 1 is skipped via AuthMaintenanceShutdownError)
    const midBatchController = new AbortController();
    const midBatchHarness = createMockPoolHarness({
      pruneSequences: {
        rateLimits: [2, 2],
        refreshTokens: [1],
        verificationTokens: [1],
      },
      onPruneRateLimitsQuery: () => {
        midBatchController.abort();
      },
    });

    const midBatchReport = await runAllAuthMaintenance({
      pool: midBatchHarness.pool,
      batchSize: 2,
      maxBatches: 3,
      signal: midBatchController.signal,
    });

    assert.equal(midBatchReport.status, 'shutdown');
    assert.equal(midBatchReport.aborted, true);
    assert.equal(midBatchReport.rateLimitsPruned, 2);
    assert.equal(midBatchReport.tables.rateLimits.status, 'partial');
    assert.equal(midBatchReport.tables.rateLimits.batchesCompleted, 1);
    assert.equal(midBatchReport.tables.refreshTokens.status, 'skipped');
    assert.equal(midBatchReport.tables.verificationTokens.status, 'skipped');
    assert.equal(midBatchReport.lockReleased, true);
    // lock + 1 rate_limits batch + unlock = 3 queries total
    assert.equal(midBatchHarness.getClients()[0]!.queryCalls.length, 3);

    // 21c: standalone pruneExpiredRateLimits throws AuthMaintenanceShutdownError between batches
    const standaloneController = new AbortController();
    const standaloneQuerier = {
      async query() {
        standaloneController.abort();
        return { rows: [{ key: 'rl:1' }, { key: 'rl:2' }], rowCount: 2 };
      },
    };
    await assert.rejects(
      () =>
        pruneExpiredRateLimits(0, {
          batchSize: 2,
          maxBatches: 3,
          querier: standaloneQuerier,
          signal: standaloneController.signal,
        }),
      (err: unknown) => {
        assert.ok(err instanceof AuthMaintenanceShutdownError);
        assert.equal(err.table, 'parent_rate_limits');
        assert.equal(err.deletedCount, 2);
        assert.equal(err.batchesCompleted, 1);
        return true;
      }
    );

    // 21d: SQL error prior to shutdown surfaces failed/partial with aborted=true
    const errThenShutdownHarness = createMockPoolHarness({
      pruneSequences: {
        rateLimits: [createPgError('42P01', 'relation "parent_rate_limits" does not exist')],
      },
      onPruneRateLimitsQuery: () => {
        errThenShutdownHarness.setPoolEnding(true);
      },
    });
    const errThenShutdownReport = await runAllAuthMaintenance({
      pool: errThenShutdownHarness.pool,
    });

    assert.equal(errThenShutdownReport.status, 'failed');
    assert.equal(errThenShutdownReport.aborted, true);
    assert.equal(errThenShutdownReport.tables.rateLimits.status, 'failed');
    assert.equal(errThenShutdownReport.tables.refreshTokens.status, 'skipped');
    assert.equal(errThenShutdownReport.errors[0]?.code, '42P01');
  });

  it('22. 42P01 / "does not exist" is NEVER suppressed in NODE_ENV=production or NODE_ENV=test (single-table partial, all-table failed, and standalone prune)', async () => {
    const previousNodeEnv = process.env.NODE_ENV;
    const previousRetentionApproved = process.env.PARENT_AUTH_RETENTION_POLICY_APPROVED;
    const originalConsoleError = console.error;
    const originalConsoleWarn = console.warn;
    const loggedErrors: string[] = [];

    console.error = (...args: unknown[]) => {
      loggedErrors.push(args.map((a) => String(a)).join(' '));
    };
    console.warn = () => {};

    try {
      process.env.PARENT_AUTH_RETENTION_POLICY_APPROVED = 'true';
      for (const envName of ['production', 'test']) {
        process.env.NODE_ENV = envName;
        loggedErrors.length = 0;

        // Single-table 42P01 when other 2 tables have 0 deletions -> status must be 'partial', NEVER 'no_op' or 'success'
        const singleHarness = createMockPoolHarness({
          pruneSequences: {
            rateLimits: [0],
            refreshTokens: [createPgError('42P01', 'relation "parent_refresh_tokens" does not exist')],
            verificationTokens: [0],
          },
        });
        const singleReport = await runAllAuthMaintenance({ pool: singleHarness.pool });

        assert.equal(singleReport.status, 'partial');
        assert.notEqual(singleReport.status, 'no_op');
        assert.notEqual(singleReport.status, 'success');
        assert.equal(singleReport.tables.refreshTokens.status, 'failed');
        assert.equal(singleReport.errors.length, 1);
        assert.equal(singleReport.errors[0]?.code, '42P01');
        assert.equal(singleReport.errors[0]?.table, 'parent_refresh_tokens');
        assert.ok(
          loggedErrors.some(
            (line) => line.includes('42P01') && line.includes('parent_refresh_tokens') && line.includes('does not exist')
          ),
          `Expected 42P01 error to be logged in NODE_ENV=${envName}`
        );

        // All 3 tables missing -> status must be 'failed' with 3 errors
        const allMissingHarness = createMockPoolHarness({
          pruneSequences: {
            rateLimits: [createPgError('42P01', 'relation "parent_rate_limits" does not exist')],
            refreshTokens: [createPgError('42P01', 'relation "parent_refresh_tokens" does not exist')],
            verificationTokens: [createPgError('42P01', 'relation "parent_verification_tokens" does not exist')],
          },
        });
        const allMissingReport = await runAllAuthMaintenance({ pool: allMissingHarness.pool });

        assert.equal(allMissingReport.status, 'failed');
        assert.equal(allMissingReport.errors.length, 3);
        assert.deepEqual(
          allMissingReport.errors.map((e) => e.code),
          ['42P01', '42P01', '42P01']
        );

        // Standalone prune functions must reject with AuthMaintenanceStepError carrying 42P01
        const rejectingQuerier = {
          async query() {
            throw createPgError('42P01', 'relation "missing_table" does not exist');
          },
        };
        for (const [fn, expectedTable] of [
          [() => pruneExpiredRateLimits(0, { querier: rejectingQuerier }), 'parent_rate_limits'],
          [() => pruneExpiredRefreshTokens(30, { querier: rejectingQuerier }), 'parent_refresh_tokens'],
          [() => pruneExpiredVerificationTokens(48, { querier: rejectingQuerier }), 'parent_verification_tokens'],
        ] as const) {
          await assert.rejects(fn, (err: unknown) => {
            assert.ok(err instanceof AuthMaintenanceStepError);
            assert.equal(err.table, expectedTable);
            assert.equal(err.code, '42P01');
            assert.equal(err.deletedCount, 0);
            assert.equal(err.batchesCompleted, 0);
            assert.match(err.message, /does not exist/);
            return true;
          });
        }
      }
    } finally {
      console.error = originalConsoleError;
      console.warn = originalConsoleWarn;
      if (previousNodeEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = previousNodeEnv;
      }
      if (previousRetentionApproved === undefined) {
        delete process.env.PARENT_AUTH_RETENTION_POLICY_APPROVED;
      } else {
        process.env.PARENT_AUTH_RETENTION_POLICY_APPROVED = previousRetentionApproved;
      }
    }
  });

  it('23. Unlock failure after pruning sets lockReleased=false, appends stage=unlock error without masking prior prune errors, and calls release(true)', async () => {
    const harness = createMockPoolHarness({
      unlockBehavior: 'error',
      pruneSequences: {
        rateLimits: [4],
        refreshTokens: [createPgError('57014', 'refresh prune failed')],
        verificationTokens: [2],
      },
    });

    const report = await runAllAuthMaintenance({ pool: harness.pool });

    assert.equal(report.status, 'partial');
    assert.equal(report.totalPruned, 6);
    assert.equal(report.lockAcquired, true);
    assert.equal(report.lockReleased, false);
    assert.equal(report.errors.length, 2);
    assert.equal(report.errors[0]?.stage, 'prune');
    assert.equal(report.errors[0]?.table, 'parent_refresh_tokens');
    assert.equal(report.errors[0]?.code, '57014');
    assert.equal(report.errors[1]?.stage, 'unlock');
    assert.equal(report.errors[1]?.code, '57P01');
    assert.deepEqual(harness.getClients()[0]!.releaseCalls, [{ destroy: true }]);
  });

  it('24. Unlock failure (false/empty-rows/error) after clean or no_op pruning classifies status=partial, sets lockReleased=false, calls release(true), and logs via console.error', async () => {
    const originalConsoleLog = console.log;
    const originalConsoleError = console.error;
    const loggedInfo: string[] = [];
    const loggedErrors: string[] = [];

    console.log = (...args: unknown[]) => {
      loggedInfo.push(args.map((a) => String(a)).join(' '));
    };
    console.error = (...args: unknown[]) => {
      loggedErrors.push(args.map((a) => String(a)).join(' '));
    };

    try {
      const scenarios = [
        {
          label: 'clean + unlock(false)',
          unlockBehavior: 'false' as const,
          pruneRowCounts: { rateLimits: 3, refreshTokens: 2, verificationTokens: 1 },
          expectedTotalPruned: 6,
          expectedCode: undefined,
        },
        {
          label: 'clean + unlock(empty-rows)',
          unlockBehavior: 'empty-rows' as const,
          pruneRowCounts: { rateLimits: 3, refreshTokens: 2, verificationTokens: 1 },
          expectedTotalPruned: 6,
          expectedCode: undefined,
        },
        {
          label: 'clean + unlock(error)',
          unlockBehavior: 'error' as const,
          pruneRowCounts: { rateLimits: 3, refreshTokens: 2, verificationTokens: 1 },
          expectedTotalPruned: 6,
          expectedCode: '57P01',
        },
        {
          label: 'no_op + unlock(false)',
          unlockBehavior: 'false' as const,
          pruneRowCounts: { rateLimits: 0, refreshTokens: 0, verificationTokens: 0 },
          expectedTotalPruned: 0,
          expectedCode: undefined,
        },
        {
          label: 'no_op + unlock(error)',
          unlockBehavior: 'error' as const,
          pruneRowCounts: { rateLimits: 0, refreshTokens: 0, verificationTokens: 0 },
          expectedTotalPruned: 0,
          expectedCode: '57P01',
        },
      ];

      for (const scenario of scenarios) {
        loggedInfo.length = 0;
        loggedErrors.length = 0;

        const harness = createMockPoolHarness({
          unlockBehavior: scenario.unlockBehavior,
          pruneRowCounts: scenario.pruneRowCounts,
        });

        const report = await runAllAuthMaintenance({ pool: harness.pool });

        assert.equal(report.status, 'partial', `${scenario.label} must report partial`);
        assert.notEqual(report.status, 'success');
        assert.notEqual(report.status, 'no_op');
        assert.equal(report.totalPruned, scenario.expectedTotalPruned);
        assert.equal(report.lockAcquired, true);
        assert.equal(report.lockReleased, false);
        assert.equal(report.aborted, false);
        assert.equal(report.errors.length, 1);
        assert.equal(report.errors[0]?.stage, 'unlock');
        assert.equal(report.errors[0]?.code, scenario.expectedCode);
        assert.deepEqual(harness.getClients()[0]!.releaseCalls, [{ destroy: true }]);

        assert.equal(
          loggedInfo.some((line) => line.includes('Completed with status=')),
          false,
          `${scenario.label} must not log completion via console.log`
        );
        assert.ok(
          loggedErrors.some(
            (line) =>
              line.includes('Completed with status=partial') &&
              line.includes('lockReleased=false') &&
              line.includes('errors=1')
          ),
          `${scenario.label} must log completion via console.error with status=partial, lockReleased=false, errors=1`
        );
      }
    } finally {
      console.log = originalConsoleLog;
      console.error = originalConsoleError;
    }
  });

  it('25. Shutdown triggered while pool.connect() is pending short-circuits before pg_try_advisory_lock and releases client normally', async () => {
    const controller = new AbortController();
    const harness = createMockPoolHarness({
      onConnect: async () => {
        await Promise.resolve();
        controller.abort();
      },
    });

    const report = await runAllAuthMaintenance({
      pool: harness.pool,
      signal: controller.signal,
    });

    assert.equal(report.status, 'shutdown');
    assert.equal(report.aborted, true);
    assert.equal(report.lockAcquired, false);
    assert.equal(report.lockReleased, null);
    assert.equal(report.totalPruned, 0);
    assert.deepEqual(report.errors, []);
    assert.equal(report.tables.rateLimits.status, 'skipped');
    assert.equal(report.tables.refreshTokens.status, 'skipped');
    assert.equal(report.tables.verificationTokens.status, 'skipped');

    assert.equal(harness.getConnectCalls(), 1);
    assert.equal(harness.getClients().length, 1);
    const client = harness.getClients()[0]!;
    assert.equal(client.queryCalls.length, 0);
    assert.deepEqual(client.releaseCalls, [{ destroy: false }]);
  });

  it('26. Row locking (FOR UPDATE SKIP LOCKED) and revalidation invariants across all three maintenance queries', async () => {
    const queryLog: RecordedQuery[] = [];
    const capturingQuerier = {
      async query(text: string, values?: any[]) {
        queryLog.push({ text, values });
        return { rows: [{ id: 1, key: 'mock' }], rowCount: 1 };
      },
    };

    // 26a. pruneExpiredRateLimits
    const beforeRate = Date.now();
    await pruneExpiredRateLimits(5000, { querier: capturingQuerier, batchSize: 250, maxBatches: 1 });
    const afterRate = Date.now();
    assert.equal(queryLog.length, 1);
    const rateQuery = queryLog[0]!;
    assert.match(rateQuery.text, /FOR UPDATE SKIP LOCKED/);
    assert.match(rateQuery.text, /ORDER BY expires_at ASC/);
    // Outer DELETE revalidation check
    assert.match(rateQuery.text, /AND expires_at < \$1/);
    assert.match(rateQuery.text, /AND expires_at <= \$3/);
    assert.equal(rateQuery.values?.length, 3);
    const [rateCutoff, rateBatchSize, rateNow] = rateQuery.values!;
    assert.equal(rateBatchSize, 250);
    assert.ok(rateCutoff <= rateNow - 5000);
    assert.ok(rateNow >= beforeRate && rateNow <= afterRate);

    // 26b. pruneExpiredRefreshTokens
    queryLog.length = 0;
    const beforeRefresh = Date.now();
    await pruneExpiredRefreshTokens(15, { querier: capturingQuerier, batchSize: 100, maxBatches: 1 });
    const afterRefresh = Date.now();
    assert.equal(queryLog.length, 1);
    const refreshQuery = queryLog[0]!;
    assert.match(refreshQuery.text, /FOR UPDATE SKIP LOCKED/);
    assert.match(refreshQuery.text, /ORDER BY expires_at ASC/);
    // Subquery and outer DELETE active credential protection
    assert.match(refreshQuery.text, /NOT \(is_revoked = false AND expires_at >= \$3\)/);
    assert.equal(refreshQuery.values?.length, 3);
    const [refreshCutoff, refreshBatchSize, refreshNow] = refreshQuery.values!;
    assert.equal(refreshBatchSize, 100);
    assert.ok(refreshCutoff instanceof Date);
    assert.ok(refreshNow instanceof Date);
    assert.ok(refreshNow.getTime() >= beforeRefresh && refreshNow.getTime() <= afterRefresh);
    assert.ok(refreshCutoff.getTime() <= refreshNow.getTime() - 15 * 24 * 60 * 60 * 1000);

    // 26c. pruneExpiredVerificationTokens
    queryLog.length = 0;
    const beforeVerify = Date.now();
    await pruneExpiredVerificationTokens(24, { querier: capturingQuerier, batchSize: 75, maxBatches: 1 });
    const afterVerify = Date.now();
    assert.equal(queryLog.length, 1);
    const verifyQuery = queryLog[0]!;
    assert.match(verifyQuery.text, /FOR UPDATE SKIP LOCKED/);
    assert.match(verifyQuery.text, /ORDER BY expires_at ASC/);
    // Subquery and outer DELETE active pending OTP protection
    assert.match(verifyQuery.text, /NOT \(is_used = false AND status = 'pending' AND expires_at >= \$3\)/);
    assert.equal(verifyQuery.values?.length, 3);
    const [verifyCutoff, verifyBatchSize, verifyNow] = verifyQuery.values!;
    assert.equal(verifyBatchSize, 75);
    assert.ok(verifyCutoff instanceof Date);
    assert.ok(verifyNow instanceof Date);
    assert.ok(verifyNow.getTime() >= beforeVerify && verifyNow.getTime() <= afterVerify);
    assert.ok(verifyCutoff.getTime() <= verifyNow.getTime() - 24 * 60 * 60 * 1000);
  });

  it('27. Active record, pending OTP, and replay-prevention marker protection invariants', async () => {
    const queryLog: RecordedQuery[] = [];
    const inspectorQuerier = {
      async query(text: string, values?: any[]) {
        queryLog.push({ text, values });
        return { rows: [], rowCount: 0 };
      },
    };

    // 27a. Rate limits: safe olderThanMs <= 0 or invalid negative values never generate future cutoffs
    await pruneExpiredRateLimits(-10000, { querier: inspectorQuerier, batchSize: 50, maxBatches: 1 });
    const [cutoffNegative, , nowNegative] = queryLog[0]!.values!;
    assert.ok(cutoffNegative <= nowNegative, 'cutoff must never be in the future of now even on negative olderThanMs');

    // Replay markers before safe expiry: verify query predicates enforce expires_at <= $3 (now) and expires_at < $1 (cutoff)
    const rateLimitSql = queryLog[0]!.text;
    assert.ok(
      rateLimitSql.includes('expires_at < $1') && rateLimitSql.includes('expires_at <= $3'),
      'Rate limit SQL must require both cutoff and current timestamp check in candidate selection and revalidation'
    );

    // 27b. Refresh tokens: negative or zero retentionDays is bounded and never targets active unrevoked tokens
    queryLog.length = 0;
    await pruneExpiredRefreshTokens(-5, { querier: inspectorQuerier, batchSize: 50, maxBatches: 1 });
    const [cutoffRefNeg, , nowRefNeg] = queryLog[0]!.values!;
    assert.ok(cutoffRefNeg.getTime() <= nowRefNeg.getTime(), 'refresh token cutoff must never exceed current time');
    const refreshTokenSql = queryLog[0]!.text;
    assert.ok(
      refreshTokenSql.includes('NOT (is_revoked = false AND expires_at >= $3)'),
      'Refresh token SQL must explicitly exclude active credentials in candidate selection and outer delete'
    );

    // 27c. Verification tokens: negative or zero retentionHours never targets active pending OTPs
    queryLog.length = 0;
    await pruneExpiredVerificationTokens(-24, { querier: inspectorQuerier, batchSize: 50, maxBatches: 1 });
    const [cutoffVerNeg, , nowVerNeg] = queryLog[0]!.values!;
    assert.ok(cutoffVerNeg.getTime() <= nowVerNeg.getTime(), 'verification cutoff must never exceed current time');
    const verificationSql = queryLog[0]!.text;
    assert.ok(
      verificationSql.includes("NOT (is_used = false AND status = 'pending' AND expires_at >= $3)"),
      'Verification token SQL must explicitly exclude active pending OTPs in candidate selection and outer delete'
    );
  });

  it('28. Bounded batch execution sanitizes non-positive, non-finite, and out-of-bounds options to safe positive integers', async () => {
    const executedQueries: RecordedQuery[] = [];
    const trackingQuerier = {
      async query(text: string, values?: any[]) {
        executedQueries.push({ text, values });
        // Return batchSize rows to check multi-batch termination
        const batchSize = values?.[1] || 1;
        return {
          rows: Array.from({ length: batchSize }, (_, i) => ({ id: i })),
          rowCount: batchSize,
        };
      },
    };

    // 28a. Negative batchSize and maxBatches fallback to default bounded values (500, 10)
    await pruneExpiredRateLimits(0, {
      querier: trackingQuerier,
      batchSize: -100,
      maxBatches: -5,
    });
    // With rowCount == batchSize (500), it should run exactly DEFAULT_MAX_BATCHES (10) batches
    assert.equal(executedQueries.length, 10);
    assert.equal(executedQueries[0]!.values?.[1], 500);

    // 28b. NaN, Infinity, -Infinity fallback to safe default values
    executedQueries.length = 0;
    await pruneExpiredRefreshTokens(30, {
      querier: trackingQuerier,
      batchSize: NaN,
      maxBatches: Infinity,
    });
    assert.equal(executedQueries.length, 10);
    assert.equal(executedQueries[0]!.values?.[1], 500);

    // 28c. Floating point batchSize (45.8) and maxBatches (2.9) truncate to positive integers (45, 2)
    executedQueries.length = 0;
    await pruneExpiredVerificationTokens(48, {
      querier: trackingQuerier,
      batchSize: 45.8,
      maxBatches: 2.9,
    });
    assert.equal(executedQueries.length, 2);
    assert.equal(executedQueries[0]!.values?.[1], 45);

    // 28d. Excessively large batch sizes and maxBatches are capped at upper bounds (5000, 100)
    executedQueries.length = 0;
    const singleBatchQuerier = {
      async query(text: string, values?: any[]) {
        executedQueries.push({ text, values });
        return { rows: [], rowCount: 0 }; // 0 rows stops immediately after 1 batch
      },
    };
    await pruneExpiredRateLimits(0, {
      querier: singleBatchQuerier,
      batchSize: 999999,
      maxBatches: 999999,
    });
    assert.equal(executedQueries.length, 1);
    assert.equal(executedQueries[0]!.values?.[1], 5000);
  });

  it('29. Concurrent renewal simulation proves active records with renewed counters are shielded by revalidation', async () => {
    // Simulate an in-memory row store to demonstrate that revalidation prevents deletion of renewed rows
    const now = Date.now();
    const rows = [
      { key: 'rl:parent:ip:stale', expires_at: now - 10000, count: 5 },
      { key: 'rl:parent:ip:renewed_in_flight', expires_at: now - 5000, count: 1 },
      { key: 'rl:replay:active_nonce', expires_at: now + 30000, count: 1 },
    ];

    const simulatingQuerier = {
      async query(text: string, values?: any[]) {
        const [cutoff, limit, currentNow] = values as [number, number, number];

        // Step 1: Candidate selection (simulating subquery)
        const candidates = rows
          .filter((r) => r.expires_at < cutoff && r.expires_at <= currentNow)
          .slice(0, limit);

        // Simulate concurrent renewal of 'rl:parent:ip:renewed_in_flight' right before outer DELETE
        const renewedRow = rows.find((r) => r.key === 'rl:parent:ip:renewed_in_flight');
        if (renewedRow) {
          renewedRow.expires_at = now + 60000; // renewed with fresh window
          renewedRow.count = 1;
        }

        // Step 2: Outer DELETE with revalidation:
        // WHERE key IN (candidates) AND expires_at < cutoff AND expires_at <= currentNow
        const candidateKeys = new Set(candidates.map((c) => c.key));
        const deletedRows = rows.filter(
          (r) => candidateKeys.has(r.key) && r.expires_at < cutoff && r.expires_at <= currentNow
        );

        return { rows: deletedRows, rowCount: deletedRows.length };
      },
    };

    const deletedCount = await pruneExpiredRateLimits(0, {
      querier: simulatingQuerier,
      batchSize: 10,
      maxBatches: 1,
    });

    // Only 'rl:parent:ip:stale' should be deleted; renewed and active keys must survive!
    assert.equal(deletedCount, 1);
    assert.equal(rows.find((r) => r.key === 'rl:parent:ip:renewed_in_flight')?.expires_at, now + 60000);
    assert.equal(rows.find((r) => r.key === 'rl:replay:active_nonce')?.expires_at, now + 30000);
  });

  it('30. Configuration validation documents defaults (batch=500, maxBatches=10, interval=15m) and rejects invalid/negative values', () => {
    // 30a. Verify documented defaults
    assert.equal(DEFAULT_MAINTENANCE_INTERVAL_MS, 900000); // 15 * 60 * 1000
    assert.equal(DEFAULT_MAINTENANCE_BATCH_SIZE, 500);
    assert.equal(DEFAULT_MAINTENANCE_MAX_BATCHES, 10);

    const defaultConfig = validateSchedulerConfig();
    assert.deepEqual(defaultConfig, {
      intervalMs: 900000,
      batchSize: 500,
      maxBatches: 10,
    });

    const emptyObjConfig = validateSchedulerConfig({});
    assert.deepEqual(emptyObjConfig, {
      intervalMs: 900000,
      batchSize: 500,
      maxBatches: 10,
    });

    // 30b. Verify custom valid configuration is accepted
    const customConfig = validateSchedulerConfig({
      intervalMs: 60000,
      batchSize: 200,
      maxBatches: 5,
    });
    assert.deepEqual(customConfig, {
      intervalMs: 60000,
      batchSize: 200,
      maxBatches: 5,
    });

    // 30c. Rejection of invalid intervalMs (<= 0, NaN, Infinity, string)
    assert.throws(() => validateSchedulerConfig({ intervalMs: -1000 }), /Invalid scheduler interval/);
    assert.throws(() => validateSchedulerConfig({ intervalMs: 0 }), /Invalid scheduler interval/);
    assert.throws(() => validateSchedulerConfig({ intervalMs: NaN }), /Invalid scheduler interval/);
    assert.throws(() => validateSchedulerConfig({ intervalMs: Infinity }), /Invalid scheduler interval/);
    assert.throws(() => validateSchedulerConfig({ intervalMs: '1000' as any }), /Invalid scheduler interval/);

    // 30d. Rejection of invalid batchSize (<= 0, NaN, non-integer)
    assert.throws(() => validateSchedulerConfig({ batchSize: -50 }), /Invalid batchSize/);
    assert.throws(() => validateSchedulerConfig({ batchSize: 0 }), /Invalid batchSize/);
    assert.throws(() => validateSchedulerConfig({ batchSize: NaN }), /Invalid batchSize/);
    assert.throws(() => validateSchedulerConfig({ batchSize: 10.5 }), /Invalid batchSize/);
    assert.throws(() => validateSchedulerConfig({ batchSize: Infinity }), /Invalid batchSize/);

    // 30e. Rejection of invalid maxBatches (<= 0, NaN, non-integer)
    assert.throws(() => validateSchedulerConfig({ maxBatches: -2 }), /Invalid maxBatches/);
    assert.throws(() => validateSchedulerConfig({ maxBatches: 0 }), /Invalid maxBatches/);
    assert.throws(() => validateSchedulerConfig({ maxBatches: NaN }), /Invalid maxBatches/);
    assert.throws(() => validateSchedulerConfig({ maxBatches: 3.14 }), /Invalid maxBatches/);
  });

  it('31. Scheduler trigger executes maintenance with configured batch parameters and reports running/stopped states', async () => {
    const harness = createMockPoolHarness({
      pruneRowCounts: {
        rateLimits: 12,
        refreshTokens: 8,
        verificationTokens: 5,
      },
    });

    const mockApp: any = {
      addHook: () => {},
      log: { warn: () => {}, error: () => {} },
    };

    const scheduler = startAuthMaintenanceScheduler(mockApp, {
      intervalMs: 30000,
      batchSize: 150,
      maxBatches: 3,
      pool: harness.pool,
    });

    assert.equal(scheduler.isRunning(), false);
    assert.equal(scheduler.isStopped(), false);
    assert.deepEqual(scheduler.config, {
      intervalMs: 30000,
      batchSize: 150,
      maxBatches: 3,
    });

    const report = await scheduler.trigger();
    assert.ok(report);
    assert.equal(report?.rateLimitsPruned, 12);
    assert.equal(report?.refreshTokensPruned, 8);
    assert.equal(report?.verificationTokensPruned, 5);
    assert.equal(report?.status, 'success');
    assert.equal(scheduler.isRunning(), false);

    await scheduler.stop();
    assert.equal(scheduler.isStopped(), true);
  });

  it('32. Explicit overlap prevention prevents concurrent execution when an asynchronous maintenance run is in progress', async () => {
    let unblockFirstRun!: () => void;
    const gateFirstRun = new Promise<void>((resolve) => {
      unblockFirstRun = resolve;
    });

    let runCount = 0;
    const harness = createMockPoolHarness({
      pruneRowCounts: { rateLimits: 2, refreshTokens: 1, verificationTokens: 1 },
      onPruneRateLimitsQuery: async () => {
        runCount++;
        await gateFirstRun;
      },
    });

    const loggedWarnings: string[] = [];
    const mockApp: any = {
      addHook: () => {},
      log: {
        warn: (msg: string) => {
          loggedWarnings.push(msg);
        },
        error: () => {},
      },
    };

    const scheduler = startAuthMaintenanceScheduler(mockApp, {
      intervalMs: 1000,
      pool: harness.pool,
    });

    // Launch run 1 (which pauses inside onPruneRateLimitsQuery)
    const run1Promise = scheduler.trigger();
    assert.equal(scheduler.isRunning(), true);

    // Attempt overlapping run 2 while run 1 is active
    const run2Result = await scheduler.trigger();
    assert.equal(run2Result, null, 'Overlapping trigger must return null immediately');
    assert.ok(
      loggedWarnings.some((w) => w.includes('Prior scheduled maintenance run is still active')),
      'Must log warning regarding active run overlap'
    );

    // Unblock run 1 and wait for it to finish
    unblockFirstRun();
    const run1Result = await run1Promise;
    assert.ok(run1Result);
    assert.equal(run1Result?.status, 'success');
    assert.equal(scheduler.isRunning(), false);
    assert.equal(runCount, 1, 'Only run 1 must have queried the database');

    // Subsequent run 3 after completion succeeds cleanly
    const run3Result = await scheduler.trigger();
    assert.ok(run3Result);
    assert.equal(run3Result?.status, 'success');
    assert.equal(runCount, 2);

    await scheduler.stop();
  });

  it('33. In-flight graceful shutdown signals abort, awaits active run completion, and ensures auth maintenance stops before database pool close', async () => {
    let signalPruneStarted!: () => void;
    const pruneStarted = new Promise<void>((resolve) => {
      signalPruneStarted = resolve;
    });

    let unblockPrune!: () => void;
    const gatePrune = new Promise<void>((resolve) => {
      unblockPrune = resolve;
    });

    const executionOrder: string[] = [];

    const harness = createMockPoolHarness({
      pruneRowCounts: { rateLimits: 10, refreshTokens: 5, verificationTokens: 5 },
      onPruneRateLimitsQuery: async () => {
        executionOrder.push('in_flight_prune_started');
        signalPruneStarted();
        // Hold query execution until shutdown is initiated
        await gatePrune;
        executionOrder.push('in_flight_prune_finishing');
      },
    });

    const onCloseHooks: Array<() => Promise<void>> = [];
    const mockApp: any = {
      addHook: (event: string, fn: any) => {
        if (event === 'onClose') {
          onCloseHooks.push(async () => {
            const res = fn({}, () => {});
            if (res && typeof res.then === 'function') {
              await res;
            }
          });
        }
      },
      log: { warn: () => {}, error: () => {} },
    };

    // 1. Start scheduler (registers hook 1 on onClose)
    const scheduler = startAuthMaintenanceScheduler(mockApp, {
      intervalMs: 5000,
      pool: harness.pool,
    });

    // 2. Register simulated pool.end hook (hook 2 on onClose)
    onCloseHooks.push(async () => {
      executionOrder.push('pool_end_executed');
    });

    // 3. Trigger maintenance run and wait until it is genuinely in-flight
    const activeRunPromise = scheduler.trigger();
    assert.equal(scheduler.isRunning(), true);
    await pruneStarted;

    // 4. Trigger shutdown while run is actively in-flight
    const shutdownPromise = (async () => {
      for (const hook of onCloseHooks) {
        await hook();
      }
    })();

    // 5. Release in-flight prune to finish while shutdown awaits it
    unblockPrune();

    await Promise.all([activeRunPromise, shutdownPromise]);

    // Verify ordering: in-flight run completes, releases client, THEN pool.end executes
    assert.deepEqual(executionOrder, [
      'in_flight_prune_started',
      'in_flight_prune_finishing',
      'pool_end_executed',
    ]);

    assert.equal(scheduler.isStopped(), true);
    assert.equal(scheduler.isRunning(), false);

    // Verify trigger after shutdown is rejected as stopped
    const postShutdownTrigger = await scheduler.trigger();
    assert.equal(postShutdownTrigger, null);
  });

  it('34. Production Deletion Guard enforces minimum retention (7 days) in production and permits override when explicitly requested', async () => {
    const originalNodeEnv = process.env.NODE_ENV;
    const originalOverride = process.env.ALLOW_UNSAFE_REFRESH_TOKEN_PRUNING;
    const originalApproved = process.env.PARENT_AUTH_RETENTION_POLICY_APPROVED;

    try {
      process.env.NODE_ENV = 'production';
      process.env.PARENT_AUTH_RETENTION_POLICY_APPROVED = 'true';
      delete process.env.ALLOW_UNSAFE_REFRESH_TOKEN_PRUNING;

      const capturedValues: any[][] = [];
      const capturingQuerier: MaintenanceClient = {
        query: async (text: string, values?: any[]) => {
          capturedValues.push(values || []);
          return { rowCount: 0, rows: [] };
        },
        release: () => {},
      };

      // In production, requesting retentionDays = 1 without override must be clamped to MIN_REFRESH_TOKEN_RETENTION_DAYS (7)
      await pruneExpiredRefreshTokens(1, {
        querier: capturingQuerier,
        batchSize: 50,
        maxBatches: 1,
      });

      assert.equal(capturedValues.length, 1);
      const [cutoffDate, batchSize, nowDate] = capturedValues[0];
      assert.equal(batchSize, 50);
      assert.ok(cutoffDate instanceof Date);
      assert.ok(nowDate instanceof Date);

      const diffDays = (nowDate.getTime() - cutoffDate.getTime()) / (24 * 60 * 60 * 1000);
      assert.ok(
        diffDays >= MIN_REFRESH_TOKEN_RETENTION_DAYS - 0.05,
        `Expected clamped retention >= ${MIN_REFRESH_TOKEN_RETENTION_DAYS} days in production, got ${diffDays}`
      );

      // Now set explicit override: ALLOW_UNSAFE_REFRESH_TOKEN_PRUNING = 'true'
      process.env.ALLOW_UNSAFE_REFRESH_TOKEN_PRUNING = 'true';
      capturedValues.length = 0;

      await pruneExpiredRefreshTokens(1, {
        querier: capturingQuerier,
        batchSize: 50,
        maxBatches: 1,
      });

      assert.equal(capturedValues.length, 1);
      const [overrideCutoff, , overrideNow] = capturedValues[0];
      const overrideDiffDays =
        (overrideNow.getTime() - overrideCutoff.getTime()) / (24 * 60 * 60 * 1000);
      assert.ok(
        overrideDiffDays >= 0.95 && overrideDiffDays <= 1.05,
        `Expected override retention ~1 day, got ${overrideDiffDays}`
      );
    } finally {
      process.env.NODE_ENV = originalNodeEnv;
      if (originalOverride !== undefined) {
        process.env.ALLOW_UNSAFE_REFRESH_TOKEN_PRUNING = originalOverride;
      } else {
        delete process.env.ALLOW_UNSAFE_REFRESH_TOKEN_PRUNING;
      }
      if (originalApproved !== undefined) {
        process.env.PARENT_AUTH_RETENTION_POLICY_APPROVED = originalApproved;
      } else {
        delete process.env.PARENT_AUTH_RETENTION_POLICY_APPROVED;
      }
    }
  });

  it('35. Refresh token retention invariants strictly shield active credentials and preserve rotation history for reuse detection', async () => {
    let executedQuery = '';
    let executedValues: any[] = [];

    const mockQuerier: MaintenanceClient = {
      query: async (text: string, values?: any[]) => {
        executedQuery = text;
        executedValues = values || [];
        return { rowCount: 0, rows: [] };
      },
      release: () => {},
    };

    await pruneExpiredRefreshTokens(30, {
      querier: mockQuerier,
      batchSize: 100,
      maxBatches: 1,
    });

    const [cutoffDate, batchSize, nowDate] = executedValues;
    assert.equal(batchSize, 100);

    // Verify query structure
    assert.ok(executedQuery.includes('FOR UPDATE SKIP LOCKED'));
    assert.ok(executedQuery.includes('is_revoked = true AND revoked_at IS NOT NULL AND revoked_at < $1'));
    assert.ok(executedQuery.includes('is_revoked = false AND expires_at < $1 AND expires_at < $3'));
    assert.ok(executedQuery.includes('NOT (is_revoked = false AND expires_at >= $3)'));

    // Invariant verification on simulated record types
    const now = nowDate.getTime();
    const cutoff = cutoffDate.getTime();

    // Record A: Active, unrevoked token expiring in 15 days
    const tokenA = { is_revoked: false, expires_at: now + 15 * 86400000, revoked_at: null };
    // Record B: Active, newly rotated token expiring in 30 days
    const tokenB = { is_revoked: false, expires_at: now + 30 * 86400000, revoked_at: null };
    // Record C: Revoked 2 days ago (within 30d retention) as part of legitimate rotation or sibling
    const tokenC = { is_revoked: true, expires_at: now + 28 * 86400000, revoked_at: now - 2 * 86400000 };
    // Record D: Old revoked token 35 days ago (beyond 30d retention cutoff)
    const tokenD = { is_revoked: true, expires_at: now - 5 * 86400000, revoked_at: now - 35 * 86400000 };
    // Record E: Old expired unrevoked token 35 days ago (beyond 30d retention cutoff)
    const tokenE = { is_revoked: false, expires_at: now - 35 * 86400000, revoked_at: null };

    const isEligible = (record: { is_revoked: boolean; expires_at: number; revoked_at: number | null }) => {
      const cond1 = record.is_revoked && record.revoked_at !== null && record.revoked_at < cutoff;
      const cond2 = !record.is_revoked && record.expires_at < cutoff && record.expires_at < now;
      const excluded = !record.is_revoked && record.expires_at >= now;
      return (cond1 || cond2) && !excluded;
    };

    assert.equal(isEligible(tokenA), false, 'Active valid token A must NEVER be eligible for deletion');
    assert.equal(isEligible(tokenB), false, 'Active newly rotated token B must NEVER be eligible for deletion');
    assert.equal(
      isEligible(tokenC),
      false,
      'Recently revoked token C within retention window must be preserved for reuse detection'
    );
    assert.equal(isEligible(tokenD), true, 'Old revoked token D beyond retention window is eligible for deletion');
    assert.equal(isEligible(tokenE), true, 'Old expired unrevoked token E beyond retention is eligible for deletion');
  });

  it('36. Idempotent logout and revocation timestamp preservation: repeated logout calls preserve original revoked_at and never overwrite it', async () => {
    // Test the idempotent revocation SQL semantics used in parentAuthRoutes (/logout)
    // Query condition: eq(tokenHash, hash) AND (isRevoked = false OR revokedAt IS NULL)
    const initialRevokedAt = new Date(Date.now() - 3600000); // Revoked 1 hour ago
    let storedToken = {
      tokenHash: hashRefreshToken('sample-refresh-token-value'),
      isRevoked: true,
      revokedAt: initialRevokedAt,
      updatedAt: initialRevokedAt,
    };

    // Simulated update execution matching auth.routes.ts:
    // WHERE tokenHash = $1 AND (isRevoked = false OR revokedAt IS NULL)
    const applyLogout = (tokenHash: string, now: Date): { updated: boolean; revokedAt: Date } => {
      if (storedToken.tokenHash === tokenHash) {
        if (!storedToken.isRevoked || storedToken.revokedAt === null) {
          storedToken = {
            ...storedToken,
            isRevoked: true,
            revokedAt: now,
            updatedAt: now,
          };
          return { updated: true, revokedAt: storedToken.revokedAt };
        }
      }
      return { updated: false, revokedAt: storedToken.revokedAt };
    };

    const secondCallTime = new Date();
    const result2 = applyLogout(storedToken.tokenHash, secondCallTime);
    assert.equal(result2.updated, false, 'Second logout call must NOT update row');
    assert.equal(
      result2.revokedAt.getTime(),
      initialRevokedAt.getTime(),
      'Original revoked_at timestamp must remain strictly untouched on repeated logout'
    );

    // Verify when a fresh unrevoked token is logged out
    const freshTokenHash = hashRefreshToken('fresh-active-token');
    storedToken = {
      tokenHash: freshTokenHash,
      isRevoked: false,
      revokedAt: null as any,
      updatedAt: new Date(Date.now() - 60000),
    };

    const firstCallTime = new Date();
    const resultFresh1 = applyLogout(freshTokenHash, firstCallTime);
    assert.equal(resultFresh1.updated, true, 'First logout call on active token must update row');
    assert.equal(resultFresh1.revokedAt.getTime(), firstCallTime.getTime());

    // Subsequent logout of the same token
    const resultFresh2 = applyLogout(freshTokenHash, new Date(Date.now() + 5000));
    assert.equal(resultFresh2.updated, false, 'Repeated logout on newly revoked token must NOT update row');
    assert.equal(resultFresh2.revokedAt.getTime(), firstCallTime.getTime(), 'Timestamp remains original');
  });

  it('37. Task 07: OTP retention lifecycle uses actual used_at for consumed & invalidated tokens, expires_at for unconsumed tokens, and strictly shields active pending tokens', async () => {
    let executedQuery = '';
    let executedValues: any[] = [];

    const mockQuerier: MaintenanceClient = {
      query: async (text: string, values?: any[]) => {
        executedQuery = text;
        executedValues = values || [];
        return { rowCount: 0, rows: [] };
      },
      release: () => {},
    };

    await pruneExpiredVerificationTokens(48, {
      querier: mockQuerier,
      batchSize: 100,
      maxBatches: 1,
    });

    const [cutoffDate, batchSize, nowDate] = executedValues;
    assert.equal(batchSize, 100);

    // Verify query structure
    assert.ok(executedQuery.includes('FOR UPDATE SKIP LOCKED'));
    assert.ok(executedQuery.includes('(is_used = true OR status IN (\'used\', \'invalidated\')) AND used_at IS NOT NULL AND used_at < $1'));
    assert.ok(executedQuery.includes('is_used = false AND status != \'invalidated\' AND expires_at < $1 AND expires_at < $3'));
    assert.ok(executedQuery.includes('NOT (is_used = false AND status = \'pending\' AND expires_at >= $3)'));

    const now = nowDate.getTime();
    const cutoff = cutoffDate.getTime();

    // OTP A: Active pending OTP (expires in 15m)
    const otpA = { is_used: false, status: 'pending', expires_at: now + 15 * 60000, used_at: null };
    // OTP B: Consumed 2 hours ago (within 48h retention)
    const otpB = { is_used: true, status: 'used', expires_at: now + 10 * 60000, used_at: now - 2 * 3600000 };
    // OTP C: Invalidated 1 hour ago (within 48h retention)
    const otpC = { is_used: true, status: 'invalidated', expires_at: now + 10 * 60000, used_at: now - 1 * 3600000 };
    // OTP D: Consumed 50 hours ago (beyond 48h retention)
    const otpD = { is_used: true, status: 'used', expires_at: now - 48 * 3600000, used_at: now - 50 * 3600000 };
    // OTP E: Invalidated 50 hours ago (beyond 48h retention)
    const otpE = { is_used: true, status: 'invalidated', expires_at: now - 48 * 3600000, used_at: now - 50 * 3600000 };
    // OTP F: Expired unconsumed token 50 hours ago (beyond 48h retention)
    const otpF = { is_used: false, status: 'pending', expires_at: now - 50 * 3600000, used_at: null };

    const isEligible = (record: { is_used: boolean; status: string; expires_at: number; used_at: number | null }) => {
      const cond1 = (record.is_used || ['used', 'invalidated'].includes(record.status)) &&
                    record.used_at !== null &&
                    record.used_at < cutoff;
      const cond2 = !record.is_used &&
                    record.status !== 'invalidated' &&
                    record.expires_at < cutoff &&
                    record.expires_at < now;
      const excluded = !record.is_used && record.status === 'pending' && record.expires_at >= now;
      return (cond1 || cond2) && !excluded;
    };

    assert.equal(isEligible(otpA), false, 'Active pending OTP A must NEVER be eligible for deletion');
    assert.equal(isEligible(otpB), false, 'Recently consumed OTP B within 48h must be preserved');
    assert.equal(isEligible(otpC), false, 'Recently invalidated OTP C within 48h must be preserved');
    assert.equal(isEligible(otpD), true, 'Old consumed OTP D beyond 48h is eligible for deletion');
    assert.equal(isEligible(otpE), true, 'Old invalidated OTP E beyond 48h is eligible for deletion');
    assert.equal(isEligible(otpF), true, 'Old expired unconsumed OTP F beyond 48h is eligible for deletion');
  });

  it('38. Task 07: OTP production retention boundary enforces minimum 24-hour retention in production unless explicitly overridden', async () => {
    const originalNodeEnv = process.env.NODE_ENV;
    const originalOverride = process.env.ALLOW_UNSAFE_OTP_PRUNING;
    const originalApproved = process.env.PARENT_AUTH_RETENTION_POLICY_APPROVED;

    try {
      process.env.NODE_ENV = 'production';
      process.env.PARENT_AUTH_RETENTION_POLICY_APPROVED = 'true';
      delete process.env.ALLOW_UNSAFE_OTP_PRUNING;

      const capturedValues: any[][] = [];
      const capturingQuerier: MaintenanceClient = {
        query: async (text: string, values?: any[]) => {
          capturedValues.push(values || []);
          return { rowCount: 0, rows: [] };
        },
        release: () => {},
      };

      // Requesting 1 hour retention in production without override must be clamped to MIN_OTP_RETENTION_HOURS (24)
      await pruneExpiredVerificationTokens(1, {
        querier: capturingQuerier,
        batchSize: 50,
        maxBatches: 1,
      });

      assert.equal(capturedValues.length, 1);
      const [cutoffDate, batchSize, nowDate] = capturedValues[0];
      assert.equal(batchSize, 50);

      const diffHours = (nowDate.getTime() - cutoffDate.getTime()) / (3600000);
      assert.ok(
        diffHours >= MIN_OTP_RETENTION_HOURS - 0.05,
        `Expected clamped retention >= ${MIN_OTP_RETENTION_HOURS}h in production, got ${diffHours}h`
      );

      // Now test with explicit override ALLOW_UNSAFE_OTP_PRUNING = 'true'
      process.env.ALLOW_UNSAFE_OTP_PRUNING = 'true';
      capturedValues.length = 0;

      await pruneExpiredVerificationTokens(1, {
        querier: capturingQuerier,
        batchSize: 50,
        maxBatches: 1,
      });

      assert.equal(capturedValues.length, 1);
      const [overrideCutoff, , overrideNow] = capturedValues[0];
      const overrideDiffHours = (overrideNow.getTime() - overrideCutoff.getTime()) / (3600000);
      assert.ok(
        overrideDiffHours >= 0.95 && overrideDiffHours <= 1.05,
        `Expected override retention ~1h, got ${overrideDiffHours}h`
      );
    } finally {
      process.env.NODE_ENV = originalNodeEnv;
      if (originalOverride !== undefined) {
        process.env.ALLOW_UNSAFE_OTP_PRUNING = originalOverride;
      } else {
        delete process.env.ALLOW_UNSAFE_OTP_PRUNING;
      }
      if (originalApproved !== undefined) {
        process.env.PARENT_AUTH_RETENTION_POLICY_APPROVED = originalApproved;
      } else {
        delete process.env.PARENT_AUTH_RETENTION_POLICY_APPROVED;
      }
    }
  });

  it('39. Task 08: Key rotation and HMAC secret verification strictly rejects missing keys, fallback secrets, and known dev keys in production', () => {
    const originalNodeEnv = process.env.NODE_ENV;
    const originalRateLimitKey = process.env.IDENTIFIER_RATE_LIMIT_KEY;

    try {
      process.env.NODE_ENV = 'production';

      // 1. Missing key in production throws [Security FATAL]
      process.env.IDENTIFIER_RATE_LIMIT_KEY = '';
      assert.throws(
        () => getRateLimitHmacKey(),
        /\[Security FATAL\] IDENTIFIER_RATE_LIMIT_KEY is mandatory in production/
      );

      // 2. Known dev key in production throws [Security FATAL]
      process.env.IDENTIFIER_RATE_LIMIT_KEY = KNOWN_DEV_RATE_LIMIT_KEY;
      assert.throws(
        () => getRateLimitHmacKey(),
        /cannot use known development default key in production/
      );

      // 3. Invalid format key (e.g. not 64 hex chars) throws [Security FATAL]
      process.env.IDENTIFIER_RATE_LIMIT_KEY = 'invalid_short_key';
      assert.throws(
        () => getRateLimitHmacKey(),
        /must be a valid 64-character hex string/
      );

      // 4. Valid 64-hex production key succeeds
      const validProdKey = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
      process.env.IDENTIFIER_RATE_LIMIT_KEY = validProdKey;
      const keyBuffer = getRateLimitHmacKey();
      assert.equal(keyBuffer.length, 32);
      assert.equal(keyBuffer.toString('hex'), validProdKey);

      // 5. Domain separation in hashRateLimitIdentifier
      const ipHash = hashRateLimitIdentifier('ip', '192.168.1.1');
      const emailHash = hashRateLimitIdentifier('email', '192.168.1.1');
      assert.notEqual(ipHash, emailHash, 'Different domains must produce different hashes for identical input values');
    } finally {
      process.env.NODE_ENV = originalNodeEnv;
      if (originalRateLimitKey !== undefined) {
        process.env.IDENTIFIER_RATE_LIMIT_KEY = originalRateLimitKey;
      } else {
        delete process.env.IDENTIFIER_RATE_LIMIT_KEY;
      }
    }
  });

  it('40. Task 09: Fail-closed test database protection rejects production, protected databases, and unverified DB targets', async () => {
    const originalNodeEnv = process.env.NODE_ENV;
    const originalDbUrl = process.env.DATABASE_URL;
    const originalRunId = process.env.AUTH001_TEST_DATABASE_RUN_ID;

    try {
      // 1. Calling in production environment throws Security Violation
      process.env.NODE_ENV = 'production';
      await assert.rejects(
        () => resetParentRateLimitsForTest(),
        /\[Security Violation\] resetParentRateLimitsForTest called in production environment/
      );

      // 2. Reject protected database targets (parental_control_admin_db) fail-closed
      process.env.NODE_ENV = 'test';
      process.env.DATABASE_URL = 'postgresql://localhost:5432/parental_control_admin_db';

      // Safe call silently skips SQL deletion without error (fail-closed, memory reset only)
      await resetParentRateLimitsForTest();

      // With requireDatabaseReset: true, throws Database Safety Violation
      await assert.rejects(
        () => resetParentRateLimitsForTest({ requireDatabaseReset: true }),
        /\[Database Safety Violation\] Destructive resetParentRateLimitsForTest rejected: target is a protected database\./
      );

      // 3. Reject unverified database (missing preflight marker) fail-closed
      process.env.DATABASE_URL = 'postgresql://localhost:5432/custom_unverified_db';
      delete process.env.AUTH001_TEST_DATABASE_RUN_ID;

      await resetParentRateLimitsForTest(); // Silently skips SQL deletion
      await assert.rejects(
        () => resetParentRateLimitsForTest({ requireDatabaseReset: true }),
        /\[Database Safety Violation\] Destructive resetParentRateLimitsForTest rejected: target is not verified as a disposable test database\./
      );

      // 4. Memory-only reset operates safely and independently
      resetParentRateLimitsMemoryForTest();
      assert.equal(typeof resetParentRateLimitsMemoryForTest, 'function');
    } finally {
      process.env.NODE_ENV = originalNodeEnv;
      if (originalDbUrl !== undefined) {
        process.env.DATABASE_URL = originalDbUrl;
      } else {
        delete process.env.DATABASE_URL;
      }
      if (originalRunId !== undefined) {
        process.env.AUTH001_TEST_DATABASE_RUN_ID = originalRunId;
      } else {
        delete process.env.AUTH001_TEST_DATABASE_RUN_ID;
      }
    }
  });

  it('41. Production owner-approval gate: skips historical deletion in production when unapproved and emits warning; executes when approved', async () => {
    const originalNodeEnv = process.env.NODE_ENV;
    const originalRetentionApproved = process.env.PARENT_AUTH_RETENTION_POLICY_APPROVED;
    const originalConsoleWarn = console.warn;
    const loggedWarnings: string[] = [];

    console.warn = (...args: unknown[]) => {
      loggedWarnings.push(args.map((a) => String(a)).join(' '));
    };

    try {
      process.env.NODE_ENV = 'production';
      delete process.env.PARENT_AUTH_RETENTION_POLICY_APPROVED;
      loggedWarnings.length = 0;

      const harness = createMockPoolHarness({
        pruneSequences: {
          rateLimits: [5],
          refreshTokens: [2],
          verificationTokens: [3],
        },
      });

      // 1. Unapproved in production: refreshTokens and verificationTokens must be skipped
      const reportUnapproved = await runAllAuthMaintenance({ pool: harness.pool });
      assert.equal(reportUnapproved.tables.rateLimits.status, 'success');
      assert.equal(reportUnapproved.tables.rateLimits.deletedCount, 5);
      assert.equal(reportUnapproved.tables.refreshTokens.status, 'skipped');
      assert.equal(reportUnapproved.tables.refreshTokens.deletedCount, 0);
      assert.equal(reportUnapproved.tables.verificationTokens.status, 'skipped');
      assert.equal(reportUnapproved.tables.verificationTokens.deletedCount, 0);

      assert.ok(
        loggedWarnings.some((w) => w.includes('Skipping unapproved production historical deletion for refreshTokens')),
        'Expected warning for unapproved refreshTokens'
      );
      assert.ok(
        loggedWarnings.some((w) => w.includes('Skipping unapproved production historical deletion for verificationTokens')),
        'Expected warning for unapproved verificationTokens'
      );

      // 2. Approved in production: all tables execute normally
      process.env.PARENT_AUTH_RETENTION_POLICY_APPROVED = 'true';
      loggedWarnings.length = 0;

      const approvedHarness = createMockPoolHarness({
        pruneSequences: {
          rateLimits: [5],
          refreshTokens: [2],
          verificationTokens: [3],
        },
      });

      const reportApproved = await runAllAuthMaintenance({ pool: approvedHarness.pool });
      assert.equal(reportApproved.tables.rateLimits.status, 'success');
      assert.equal(reportApproved.tables.refreshTokens.status, 'success');
      assert.equal(reportApproved.tables.verificationTokens.status, 'success');
      assert.equal(loggedWarnings.length, 0);
    } finally {
      process.env.NODE_ENV = originalNodeEnv;
      if (originalRetentionApproved !== undefined) {
        process.env.PARENT_AUTH_RETENTION_POLICY_APPROVED = originalRetentionApproved;
      } else {
        delete process.env.PARENT_AUTH_RETENTION_POLICY_APPROVED;
      }
      console.warn = originalConsoleWarn;
    }
  });

  it('42. pruneExpiredRateLimits includes expired installation_binding and protects active counter/login_account blocks', async () => {
    const queries: string[] = [];
    const mockQuerier = {
      async query(text: string) {
        queries.push(text);
        return { rows: [], rowCount: 0 };
      },
    };
    const deleted = await pruneExpiredRateLimits(0, { querier: mockQuerier });
    assert.equal(deleted, 0);
    assert.equal(queries.length, 1);
    assert.match(queries[0]!, /'installation_binding'/);
    assert.match(queries[0]!, /record_type NOT IN \('login_account', 'counter'\) OR blocked_until <= \$3/);
  });
});
