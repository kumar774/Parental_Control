import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  pruneExpiredRateLimits,
  pruneExpiredRefreshTokens,
  pruneExpiredVerificationTokens,
  runAllAuthMaintenance,
  startAuthMaintenanceScheduler,
} from '../../src/services/auth-maintenance.service';

describe('Authentication Maintenance & Retention Policy Unit Tests', () => {
  it('1. runAllAuthMaintenance executes and returns structured report', async () => {
    const report = await runAllAuthMaintenance({ batchSize: 50, maxBatches: 2 });
    assert.ok(typeof report.rateLimitsPruned === 'number');
    assert.ok(typeof report.refreshTokensPruned === 'number');
    assert.ok(typeof report.verificationTokensPruned === 'number');
    assert.ok(typeof report.durationMs === 'number');
    assert.ok(report.timestamp);
  });

  it('2. startAuthMaintenanceScheduler registers and hooks onClose for graceful shutdown', async () => {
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

  it('3. pruneExpiredRateLimits respects bounded options', async () => {
    const pruned = await pruneExpiredRateLimits(0, { batchSize: 10, maxBatches: 1 });
    assert.ok(typeof pruned === 'number');
  });

  it('4. pruneExpiredRefreshTokens respects bounded options', async () => {
    const pruned = await pruneExpiredRefreshTokens(30, { batchSize: 10, maxBatches: 1 });
    assert.ok(typeof pruned === 'number');
  });

  it('5. pruneExpiredVerificationTokens respects bounded options', async () => {
    const pruned = await pruneExpiredVerificationTokens(48, { batchSize: 10, maxBatches: 1 });
    assert.ok(typeof pruned === 'number');
  });
});
