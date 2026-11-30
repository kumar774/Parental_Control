import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { createTestApp, type TestAppHandle } from './app';
import {
  assertDisposableTestDbTarget,
  createSecondaryDisposableDb,
  dropSecondaryDisposableDb,
  getE2eDb,
  getRolePool,
  validateTestDatabaseUrl,
} from './db';

describe('E2E-M1 Harness Smoke Verification', () => {
  let harness: TestAppHandle;

  before(async () => {
    harness = await createTestApp({ listen: true });
  });

  beforeEach(async () => {
    await harness.reset();
  });

  after(async () => {
    if (harness) {
      await harness.close();
    }
  });

  it('verifies isolated *_test database preflight marker and non-forbidden target', async () => {
    const dbHandle = await getE2eDb();
    const verified = await assertDisposableTestDbTarget(dbHandle.pool);

    assert.match(verified.dbName, /_test$/i);
    assert.notEqual(verified.dbName.toLowerCase(), 'parental_control_admin_db');
    assert.equal(verified.databaseComment, `codex-test-run:${process.env.AUTH001_TEST_DATABASE_RUN_ID}`);
    assert.equal(verified.runId, process.env.AUTH001_TEST_DATABASE_RUN_ID);

    const commentRes = await dbHandle.pool.query<{ comment: string | null }>(
      `SELECT shobj_description(oid, 'pg_database') AS comment FROM pg_database WHERE datname = current_database()`
    );
    assert.equal(commentRes.rows[0]?.comment, `codex-test-run:${verified.runId}`);
  });

  it('rejects parental_control_admin_db, system DBs, non-*_test names, and non-loopback hosts', () => {
    const forbiddenUrls = [
      'postgres://user:pass@127.0.0.1:5432/parental_control_admin_db',
      'postgres://user:pass@127.0.0.1:5432/parental_control_db',
      'postgres://user:pass@127.0.0.1:5432/parental_control_prod_db',
      'postgres://user:pass@127.0.0.1:5432/postgres',
      'postgres://user:pass@127.0.0.1:5432/template0',
      'postgres://user:pass@127.0.0.1:5432/template1',
      'postgres://user:pass@127.0.0.1:5432/arbitrary_dev_db',
      'postgres://user:pass@db.example.com:5432/remote_test',
      'postgres://user:pass@10.0.0.5:5432/private_net_test',
    ];

    for (const badUrl of forbiddenUrls) {
      assert.throws(() => validateTestDatabaseUrl(badUrl), /\[E2E DB Guard\]/);
    }

    const valid = validateTestDatabaseUrl('postgres://e2e_user:secret@127.0.0.1:5432/e2e_sec_smoke_test');
    assert.equal(valid.dbName, 'e2e_sec_smoke_test');
    assert.equal(valid.hostname, '127.0.0.1');
  });

  it('confirms all 3 preserved auth tables and all 17 migrations (0000-0016) exist', async () => {
    const dbHandle = await getE2eDb();

    const tablesRes = await dbHandle.pool.query<{ table_name: string }>(
      `
      SELECT table_name
      FROM information_schema.tables
      WHERE table_schema = 'public'
        AND table_name = ANY($1::text[])
      ORDER BY table_name
      `,
      [['parent_rate_limits', 'parent_refresh_tokens', 'parent_verification_tokens']]
    );

    assert.deepEqual(
      tablesRes.rows.map((r) => r.table_name),
      ['parent_rate_limits', 'parent_refresh_tokens', 'parent_verification_tokens']
    );

    const migRes = await dbHandle.pool.query<{ name: string }>(
      `SELECT name FROM public.schema_migrations ORDER BY name`
    );
    assert.ok(migRes.rows.length >= 17, `Expected >=17 migrations, got ${migRes.rows.length}`);
    assert.ok(migRes.rows.some((r) => r.name.startsWith('0000_')));
    assert.ok(migRes.rows.some((r) => r.name.startsWith('0016_')));
  });

  it('supports secondary disposable DB creation/teardown and Section 8.6 role pools', async () => {
    const adminRole = await getRolePool('parental_admin');
    assert.equal(adminRole.currentUser, 'parental_admin');
    const roleCheck = await adminRole.pool.query<{ current_user: string }>('SELECT CURRENT_USER AS current_user');
    assert.equal(roleCheck.rows[0]?.current_user, 'parental_admin');

    const secondary = await createSecondaryDisposableDb('smoke');
    try {
      assert.match(secondary.dbName, /^e2e_sec_[a-f0-9]+_smoke_[a-f0-9]+_test$/);
      const dbHandle = await getE2eDb();
      const existsRes = await dbHandle.pool.query<{ comment: string | null }>(
        `SELECT shobj_description(oid, 'pg_database') AS comment FROM pg_database WHERE datname = $1`,
        [secondary.dbName]
      );
      assert.equal(existsRes.rows[0]?.comment, `codex-test-run:${dbHandle.runId}`);
    } finally {
      await dropSecondaryDisposableDb(secondary.dbName);
    }
  });

  it('serves /health and /health/ready via both app.inject() and ephemeral HTTP fetch', async () => {
    const injectHealth = await harness.injectJson<{ status?: string; probeType?: string }>('GET', '/health');
    assert.equal(injectHealth.status, 200);
    assert.equal(injectHealth.body.status, 'healthy');
    assert.equal(injectHealth.body.probeType, 'liveness');

    const injectReady = await harness.injectJson<{
      status?: string;
      components?: { database?: { status?: string } };
    }>('GET', '/health/ready');
    assert.equal(injectReady.status, 200);
    assert.equal(injectReady.body.status, 'ready');
    assert.equal(injectReady.body.components?.database?.status, 'connected');

    assert.ok(harness.baseUrl, 'Expected ephemeral HTTP baseUrl when listen: true');

    const fetchHealth = await harness.fetchJson<{ status?: string; probeType?: string }>('/health');
    assert.equal(fetchHealth.status, 200);
    assert.equal(fetchHealth.body.status, 'healthy');
    assert.equal(fetchHealth.body.probeType, 'liveness');

    const fetchReady = await harness.fetchJson<{
      status?: string;
      components?: { database?: { status?: string } };
    }>('/health/ready');
    assert.equal(fetchReady.status, 200);
    assert.equal(fetchReady.body.status, 'ready');
    assert.equal(fetchReady.body.components?.database?.status, 'connected');
  });

  it('completes synthetic parent registration, OTP capture, login, consent, child pairing, ACK, and heartbeat', async () => {
    const parent = await harness.registerAndVerifyParent();
    assert.ok(parent.accessToken);
    assert.ok(parent.refreshToken);

    const captured = harness.emailCapture.getAllEmails(parent.email);
    assert.equal(captured.length, 1);
    assert.match(captured[0]?.otpCode ?? '', /^\d{6}$/);

    const meRes = await harness.injectJson<{ user?: { id?: string; email?: string } }>(
      'GET',
      '/api/v1/auth/me',
      undefined,
      parent.bearerHeaders
    );
    assert.equal(meRes.status, 200);
    assert.equal(meRes.body.user?.id, parent.id);

    const consentRes = await harness.grantParentConsent(parent.accessToken);
    assert.equal(consentRes.status, 200);

    const { bindCode, sessionId } = await harness.getBindCode(parent.accessToken);
    assert.match(bindCode, /^\d{9}$/);
    assert.ok(sessionId);

    const child = await harness.pairChildActor({
      accessToken: parent.accessToken,
      bindCode,
    });
    assert.equal(child.activateStatus, 200);
    assert.equal(child.ackStatus, 200);
    assert.equal(child.parentId, parent.id);

    const devicesRes = await harness.injectJson<{ devices?: Array<{ id?: string }>; total?: number }>(
      'GET',
      '/api/v1/devices',
      undefined,
      parent.bearerHeaders
    );
    assert.equal(devicesRes.status, 200);
    assert.equal(devicesRes.body.total, 1);
    assert.equal(devicesRes.body.devices?.[0]?.id, child.deviceId);

    const heartbeatRes = await harness.injectJson<{ status?: string; deviceId?: string }>(
      'POST',
      '/api/v1/child/heartbeat',
      { batteryPct: 88, isCharging: true, accessibilityHealthy: true, deviceAdminActive: true },
      child.bearerHeaders
    );
    assert.equal(heartbeatRes.status, 200);
    assert.equal(heartbeatRes.body.status, 'ok');
    assert.equal(heartbeatRes.body.deviceId, child.deviceId);
  });
});
