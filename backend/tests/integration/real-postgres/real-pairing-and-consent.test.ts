import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import {
  getVerifiedRealPostgresConnection,
  VerifiedDbConnection,
} from './real-postgres-harness';
import { buildApp } from '../../../src/app';
import { env } from '../../../src/config/env';
import { pool } from '../../../src/db/index';
import {
  parentUsers,
  pairingSessions,
  parentConsents,
  systemAppSettings,
  childDevices,
  childDeviceTokens,
} from '../../../src/db/schema/parental-control';
import { eq, and, sql, inArray } from 'drizzle-orm';
import { setGoogleTokenVerifierForTest } from '../../../src/services/google-auth.service';
import { resetAppSettingsForTest } from '../../../src/services/app-settings.service';
import { retireExpiredUnacknowledgedSession } from '../../../src/services/enrollment.service';

describe('Real PostgreSQL Pairing, Consent & Device Integration Tests', () => {
  let conn: VerifiedDbConnection;
  let app: any;
  let testParentId: string;
  let testParentEmail: string;
  let testParentAccessToken: string;
  let parentBindingCode: string;

  before(async () => {
    conn = await getVerifiedRealPostgresConnection();
    app = await buildApp();
    await resetAppSettingsForTest();

    testParentEmail = `realpg-parent-${Date.now()}@example.com`;
    testParentId = crypto.randomUUID();

    // Insert test parent user with 9-digit binding code
    parentBindingCode = `${Math.floor(100000000 + Math.random() * 900000000)}`;
    await conn.db.insert(parentUsers).values({
      id: testParentId,
      email: testParentEmail,
      fullName: 'RealPG Parent',
      passwordHash: '$argon2id$v=19$m=65536,t=3,p=4$dummyhashforrealpgtest1234567890',
      status: 'active',
      emailVerified: true,
      authProvider: 'email',
      bindingCode: parentBindingCode,
    });

    testParentAccessToken = jwt.sign(
      { userId: testParentId, email: testParentEmail, role: 'parent', emailVerified: true },
      env.JWT_ACCESS_SECRET,
      { expiresIn: '1h' }
    );
  });

  after(async () => {
    setGoogleTokenVerifierForTest(null);
    await resetAppSettingsForTest();
    if (conn) {
      await conn.db.delete(childDeviceTokens).where(eq(childDeviceTokens.parentId, testParentId)).catch(() => {});
      await conn.db.delete(childDevices).where(eq(childDevices.parentId, testParentId)).catch(() => {});
      await conn.db.delete(pairingSessions).where(eq(pairingSessions.parentId, testParentId)).catch(() => {});
      await conn.db.delete(parentConsents).where(eq(parentConsents.parentId, testParentId)).catch(() => {});
      await conn.db.delete(parentUsers).where(eq(parentUsers.id, testParentId)).catch(() => {});
      await conn.pool.end().catch(() => {});
    }
    await pool.end().catch(() => {});
    if (app) {
      await app.close();
    }
  });

  beforeEach(async () => {
    await conn.db.execute(sql`DELETE FROM parent_rate_limits`);
    if (testParentId) {
      await conn.db
        .update(pairingSessions)
        .set({ status: 'canceled' })
        .where(
          and(
            eq(pairingSessions.parentId, testParentId),
            inArray(pairingSessions.status, ['pending', 'connecting'])
          )
        );
    }
  });

  async function pairChildWithGuard(code: string, sn: string, deviceName = 'Test Child Phone') {
    // 1. Child presents code + SN to initiate active session
    const activeRes = await app.inject({
      method: 'POST',
      url: '/api/v1/child/systems/active',
      payload: { cdkey: code, code, sn, model: deviceName },
    });
    assert.equal(activeRes.statusCode, 200, activeRes.body);

    // 2. Parent approves device
    const guardRes = await app.inject({
      method: 'POST',
      url: '/api/v1/devices/guards/active',
      headers: { authorization: `Bearer ${testParentAccessToken}` },
      payload: { code, sn, deviceName },
    });
    assert.equal(guardRes.statusCode, 200, guardRes.body);
    const guardJson = JSON.parse(guardRes.body);

    // 3. Child signs in to retrieve credentials
    const signinRes = await app.inject({
      method: 'POST',
      url: '/api/v1/child/device-users/signin',
      payload: { sn, model: deviceName },
    });
    assert.equal(signinRes.statusCode, 200, signinRes.body);
    const signinJson = JSON.parse(signinRes.body);

    // 4. Child ACKs setup
    const sessionId = guardJson.data?.sessionId || guardJson.sessionId;
    const deviceId = signinJson.data?.UserId || signinJson.deviceId;
    const deviceToken = signinJson.data?.UserToken || signinJson.deviceToken;
    const refreshToken = signinJson.data?.RefreshToken || signinJson.refreshToken;

    const ackRes = await app.inject({
      method: 'POST',
      url: '/api/v1/child/setup/ack',
      headers: { authorization: `Bearer ${deviceToken}` },
      payload: { sessionId },
    });
    assert.equal(ackRes.statusCode, 200, ackRes.body);

    return {
      deviceId,
      sessionId,
      deviceToken,
      refreshToken,
    };
  }

  it('1. Parental Consent persistence writes to real database', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/parent/consent',
      headers: {
        authorization: `Bearer ${testParentAccessToken}`,
      },
      payload: {
        consentType: 'parental_supervision',
        policyVersion: 'v1.0',
      },
    });

    assert.equal(res.statusCode, 200);
    const json = JSON.parse(res.body);
    assert.equal(json.statusCode, 200);
    assert.equal(json.consentType, 'parental_supervision');

    // Verify row exists in real database
    const [row] = await conn.db
      .select()
      .from(parentConsents)
      .where(and(eq(parentConsents.parentId, testParentId), eq(parentConsents.policyVersion, 'v1.0')))
      .limit(1);

    assert.ok(row);
    assert.equal(row.consentType, 'parental_supervision');
  });

  it('2. Google Sign-In two-step profile completion flow with real database', async () => {
    const googleEmail = `google-parent-${Date.now()}@example.com`;
    const googleSub = `google-sub-${Date.now()}`;

    // Enable Google Auth in DB
    await conn.db
      .insert(systemAppSettings)
      .values({
        id: 'default',
        googleAuthEnabled: true,
        googleClientId: 'real-pg-client-id.apps.googleusercontent.com',
      })
      .onConflictDoUpdate({
        target: systemAppSettings.id,
        set: {
          googleAuthEnabled: true,
          googleClientId: 'real-pg-client-id.apps.googleusercontent.com',
        },
      });

    setGoogleTokenVerifierForTest(async () => ({
      sub: googleSub,
      email: googleEmail,
      email_verified: true,
      name: 'Google User',
      aud: 'real-pg-client-id.apps.googleusercontent.com',
      iss: 'https://accounts.google.com',
      exp: Math.floor(Date.now() / 1000) + 3600,
    }));

    // Step 1: Initial Google token submission returns requiresProfileCompletion
    const step1Res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/google',
      payload: { idToken: 'valid-google-token-mock' },
    });
    assert.equal(step1Res.statusCode, 200);
    const step1Json = JSON.parse(step1Res.body);
    assert.equal(step1Json.requiresProfileCompletion, true);
    assert.ok(step1Json.completionToken);

    // Step 2: Complete profile with fullName and password
    const step2Res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/google/complete-profile',
      payload: {
        completionToken: step1Json.completionToken,
        fullName: 'RealPG Google Parent',
        password: 'GoogleSecurePassword2026!',
      },
    });
    assert.equal(step2Res.statusCode, 200);
    const step2Json = JSON.parse(step2Res.body);
    assert.ok(step2Json.user);
    assert.equal(step2Json.user.email, googleEmail);

    // Verify row persisted in real database
    const [persisted] = await conn.db
      .select()
      .from(parentUsers)
      .where(eq(parentUsers.email, googleEmail))
      .limit(1);
    assert.ok(persisted);
    assert.equal(persisted.fullName, 'RealPG Google Parent');
    assert.equal(persisted.authProvider, 'google');

    // Cleanup
    await conn.db.delete(parentUsers).where(eq(parentUsers.email, googleEmail)).catch(() => {});
  });

  it('3. Permanent 9-digit binding code retrieval and format invariant', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/devices/guards/bind-code',
      headers: { authorization: `Bearer ${testParentAccessToken}` },
    });
    assert.equal(res.statusCode, 200);
    const json = JSON.parse(res.body);
    const code = json.data?.code || json.code;
    assert.ok(code);
    assert.match(String(code), /^[0-9]{9}$/, 'Binding code must be exactly 9 digits');
    assert.equal(String(code), parentBindingCode);
  });

  it('4. Full Canonical Pairing Handshake on Real PostgreSQL', async () => {
    const sn = `SN-REALPG-${Date.now()}`;
    const result = await pairChildWithGuard(parentBindingCode, sn, 'RealPG Pixel 8 Pro');

    assert.ok(result.deviceId, 'Must issue deviceId');
    assert.ok(result.sessionId, 'Must return sessionId');
    assert.ok(result.deviceToken, 'Must issue deviceToken');
    assert.ok(result.refreshToken, 'Must issue refreshToken');

    // Verify pairing_sessions record in database
    const [session] = await conn.db
      .select()
      .from(pairingSessions)
      .where(eq(pairingSessions.id, result.sessionId));
    assert.ok(session);
    assert.equal(session.status, 'paired');
    assert.ok(session.acknowledgedAt, 'acknowledgedAt must be set');
    assert.equal(session.childDeviceId, result.deviceId);

    // Verify child_devices record
    const [device] = await conn.db
      .select()
      .from(childDevices)
      .where(eq(childDevices.id, result.deviceId));
    assert.ok(device);
    assert.equal(device.isUnpaired, false);
    assert.equal(device.parentId, testParentId);
  });

  it('5. Concurrency on Pairing with Row Locking allows exactly ONE clean device row', async () => {
    const sn = `SN-CONCUR-${Date.now()}`;

    // Child presents code + SN
    await app.inject({
      method: 'POST',
      url: '/api/v1/child/systems/active',
      payload: { cdkey: parentBindingCode, code: parentBindingCode, sn, model: 'Concurrent Model' },
    });

    // 5 concurrent approval requests
    const approvals = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        app.inject({
          method: 'POST',
          url: '/api/v1/devices/guards/active',
          headers: { authorization: `Bearer ${testParentAccessToken}` },
          payload: { code: parentBindingCode, sn, deviceName: `Concurrent Phone ${i}` },
        })
      )
    );

    const successApprovals = approvals.filter((r: any) => r.statusCode === 200);
    assert.ok(successApprovals.length >= 1, 'At least one approval succeeds');

    // Verify all successful approvals return identical deviceId
    const deviceIds = successApprovals.map((r: any) => {
      const b = JSON.parse(r.body);
      return b.data?.deviceId || b.deviceId;
    });
    assert.ok(deviceIds.every((id: string) => id === deviceIds[0]));

    // Exactly ONE child_devices record created for this SN
    const devices = await conn.db
      .select()
      .from(childDevices)
      .where(and(eq(childDevices.parentId, testParentId), eq(childDevices.androidDeviceId, sn)));
    assert.equal(devices.length, 1, 'Exactly one child_devices row must be created');

    // Clean up any dangling connecting session from concurrency test
    await conn.db
      .update(pairingSessions)
      .set({ status: 'canceled' })
      .where(
        and(
          eq(pairingSessions.parentId, testParentId),
          inArray(pairingSessions.status, ['pending', 'connecting'])
        )
      );
  });

  it('6. Device Token Lifecycle: heartbeat, refresh token rotation, and replay detection', async () => {
    const sn = `SN-LIFECYCLE-${Date.now()}`;
    const pair = await pairChildWithGuard(parentBindingCode, sn, 'Lifecycle Phone');

    // 1. Heartbeat succeeds with valid access token
    const hbRes = await app.inject({
      method: 'POST',
      url: '/api/v1/child/heartbeat',
      headers: { authorization: `Bearer ${pair.deviceToken}` },
      payload: { batteryPct: 92, isCharging: false },
    });
    assert.equal(hbRes.statusCode, 200);
    assert.equal(JSON.parse(hbRes.body).status, 'ok');

    // 2. Refresh token rotation succeeds and issues replacement credentials
    const refreshRes = await app.inject({
      method: 'POST',
      url: '/api/v1/child/refresh-token',
      payload: { refreshToken: pair.refreshToken },
    });
    assert.equal(refreshRes.statusCode, 200);
    const refreshJson = JSON.parse(refreshRes.body);
    assert.ok(refreshJson.accessToken);
    assert.ok(refreshJson.refreshToken);
    assert.notEqual(refreshJson.refreshToken, pair.refreshToken, 'Refresh token must be rotated');

    // 3. Replay attack detection: presenting rotated refresh token is rejected
    const replayRes = await app.inject({
      method: 'POST',
      url: '/api/v1/child/refresh-token',
      payload: { refreshToken: pair.refreshToken },
    });
    assert.equal(replayRes.statusCode, 401);
    const replayCode = JSON.parse(replayRes.body).code;
    assert.ok(
      replayCode === 'REFRESH_TOKEN_REVOKED' || replayCode === 'REFRESH_TOKEN_ROTATION_RACE',
      `Expected revocation or rotation race code, got: ${replayCode}`
    );
  });

  it('7. Concurrency: Simultaneous refresh requests serialize cleanly with FOR UPDATE', async () => {
    const sn = `SN-REFRESH-RACE-${Date.now()}`;
    const pair = await pairChildWithGuard(parentBindingCode, sn, 'Refresh Race Phone');

    const refreshRequests = await Promise.all(
      Array.from({ length: 5 }, () =>
        app.inject({
          method: 'POST',
          url: '/api/v1/child/refresh-token',
          payload: { refreshToken: pair.refreshToken },
        })
      )
    );

    const successResponses = refreshRequests.filter((r: any) => r.statusCode === 200);
    assert.equal(successResponses.length, 1, 'Exactly ONE concurrent refresh request must succeed');

    // Exactly one active token remains for this device in the database
    const activeTokens = await conn.db
      .select()
      .from(childDeviceTokens)
      .where(and(eq(childDeviceTokens.deviceId, pair.deviceId), eq(childDeviceTokens.isRevoked, false)));
    assert.equal(activeTokens.length, 1, 'Must have exactly one active token');
  });

  it('8. Device unpair succeeds with Bearer token and revokes credentials', async () => {
    const sn = `SN-UNPAIR-${Date.now()}`;
    const pair = await pairChildWithGuard(parentBindingCode, sn, 'Unpair Phone');

    const unpairRes = await app.inject({
      method: 'POST',
      url: '/api/v1/child/unpair',
      headers: { authorization: `Bearer ${pair.deviceToken}` },
    });
    assert.equal(unpairRes.statusCode, 200);
    const unpairJson = JSON.parse(unpairRes.body);
    assert.equal(unpairJson.status, 'unpaired');

    // Verify in real database
    const [device] = await conn.db
      .select()
      .from(childDevices)
      .where(eq(childDevices.id, pair.deviceId));
    assert.equal(device.isUnpaired, true);

    const activeTokens = await conn.db
      .select()
      .from(childDeviceTokens)
      .where(and(eq(childDeviceTokens.deviceId, pair.deviceId), eq(childDeviceTokens.isRevoked, false)));
    assert.equal(activeTokens.length, 0, 'All tokens must be revoked after unpair');
  });

  it('9. Device unpair succeeds with expired access token when valid refresh token is provided', async () => {
    const sn = `SN-UNPAIR-EXPIRED-${Date.now()}`;
    const pair = await pairChildWithGuard(parentBindingCode, sn, 'Unpair Expired Phone');

    // Mint an already-expired access token
    const expiredToken = jwt.sign(
      { deviceId: pair.deviceId, parentId: testParentId, role: 'child', jti: crypto.randomUUID() },
      env.JWT_ACCESS_SECRET,
      { expiresIn: '-1s' }
    );

    const unpairRes = await app.inject({
      method: 'POST',
      url: '/api/v1/child/unpair',
      headers: { authorization: `Bearer ${expiredToken}` },
      payload: { refreshToken: pair.refreshToken },
    });
    assert.equal(unpairRes.statusCode, 200);

    const [device] = await conn.db
      .select()
      .from(childDevices)
      .where(eq(childDevices.id, pair.deviceId));
    assert.equal(device.isUnpaired, true);
  });

  it('10. Multi-Device Binding under Same Parent Account', async () => {
    const sn1 = `SN-MULTI-1-${Date.now()}`;
    const sn2 = `SN-MULTI-2-${Date.now()}`;

    const child1 = await pairChildWithGuard(parentBindingCode, sn1, 'Child 1 Tablet');
    const child2 = await pairChildWithGuard(parentBindingCode, sn2, 'Child 2 Phone');

    assert.notEqual(child1.deviceId, child2.deviceId, 'Each device gets distinct deviceId');

    const devices = await conn.db
      .select()
      .from(childDevices)
      .where(and(eq(childDevices.parentId, testParentId), eq(childDevices.isUnpaired, false)));
    assert.ok(devices.length >= 2, 'Parent must own both active devices');
  });

  it('11. Hardware-bound auto-restore restores active bound device', async () => {
    const sn = `SN-RESTORE-${Date.now()}`;
    const pair = await pairChildWithGuard(parentBindingCode, sn, 'Restore Phone');

    const restoreRes = await app.inject({
      method: 'POST',
      url: '/api/v1/child/device/restore-binding',
      payload: { hardwareId: sn, deviceModel: 'Restore Phone' },
    });
    assert.equal(restoreRes.statusCode, 200);
    const restoreJson = JSON.parse(restoreRes.body);
    // Security invariant: Hardware recognition identifies bound device without re-issuing credentials
    assert.equal(restoreJson.restored, false);
    assert.equal(restoreJson.deviceId, pair.deviceId);
  });

  it('12. Security Check: Credential Hashes stored at rest, not plaintext', async () => {
    const sn = `SN-SECURITY-${Date.now()}`;
    const pair = await pairChildWithGuard(parentBindingCode, sn, 'Security Phone');

    const [tokenRecord] = await conn.db
      .select()
      .from(childDeviceTokens)
      .where(and(eq(childDeviceTokens.deviceId, pair.deviceId), eq(childDeviceTokens.isRevoked, false)))
      .limit(1);

    assert.ok(tokenRecord);
    assert.notEqual(tokenRecord.refreshTokenHash, pair.refreshToken, 'Raw refresh token must NEVER be stored');
    const expectedHash = crypto.createHash('sha256').update(pair.refreshToken).digest('hex');
    assert.equal(tokenRecord.refreshTokenHash, expectedHash, 'Database must store SHA-256 hash');
  });

  it('13. Obsolete legacy routes return 404', async () => {
    const obsoleteRoutes = [
      { method: 'POST', url: '/api/v1/devices/pair-code' },
      { method: 'POST', url: '/api/v1/devices/qr-preview' },
      { method: 'POST', url: '/api/v1/devices/pair-cancel' },
      { method: 'POST', url: '/api/v1/devices/pair-reject' },
      { method: 'POST', url: '/api/v1/devices/pair-confirm' },
      { method: 'POST', url: '/api/v1/child/pair-session' },
      { method: 'POST', url: '/api/v1/child/pair' },
      { method: 'GET', url: '/api/v1/child/pair-status/00000000-0000-0000-0000-000000000000' },
    ];

    for (const r of obsoleteRoutes) {
      const res = await app.inject({ method: r.method, url: r.url, payload: {} });
      assert.equal(res.statusCode, 404, `Legacy route ${r.method} ${r.url} must return 404`);
    }
  });

  it('14. Expired unacknowledged session retirement preserves permanently bound devices', async () => {
    const sn = `SN-EXP-RETIRE-${Date.now()}`;
    const pair = await pairChildWithGuard(parentBindingCode, sn, 'Bound Device');

    // Create an unacknowledged orphaned session past the delivery window
    const [orphanSession] = await conn.db
      .insert(pairingSessions)
      .values({
        parentId: testParentId,
        status: 'connecting',
        claimedAt: new Date(Date.now() - 25 * 60 * 60 * 1000), // 25h ago
      })
      .returning();

    // Run retirement via database transaction
    await conn.db.transaction(async (tx) => {
      await retireExpiredUnacknowledgedSession(tx as any, orphanSession);
    });

    // Verify orphan session was marked expired
    const [retired] = await conn.db
      .select()
      .from(pairingSessions)
      .where(eq(pairingSessions.id, orphanSession.id));
    assert.equal(retired.status, 'expired');

    // Verify permanently bound device was NOT unpaired
    const [boundDevice] = await conn.db
      .select()
      .from(childDevices)
      .where(eq(childDevices.id, pair.deviceId));
    assert.equal(boundDevice.isUnpaired, false, 'Permanently bound device must never be unpaired by session retirement');
  });
});
