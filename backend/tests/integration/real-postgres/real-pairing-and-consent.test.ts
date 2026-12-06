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
  consents,
  systemAppSettings,
  childDevices,
  childDeviceTokens,
  parentRateLimits,
} from '../../../src/db/schema/parental-control';
import { eq, and, sql, inArray } from 'drizzle-orm';
import { setGoogleTokenVerifierForTest } from '../../../src/services/google-auth.service';
import { resetAppSettingsForTest } from '../../../src/services/app-settings.service';
import { ackChildWithDeviceAuth, retireExpiredUnacknowledgedSession } from '../../../src/services/enrollment.service';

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
      { userId: testParentId, email: testParentEmail, role: 'parent', emailVerified: true, typ: 'parent_access' },
      env.JWT_ACCESS_SECRET,
      { algorithm: 'HS256', issuer: 'parental-control-api', audience: 'parental-control-parent', expiresIn: '1h' }
    );
  });

  after(async () => {
    setGoogleTokenVerifierForTest(null);
    await resetAppSettingsForTest();
    if (conn) {
      await conn.db.delete(childDeviceTokens).where(eq(childDeviceTokens.parentId, testParentId)).catch(() => {});
      await conn.db.delete(childDevices).where(eq(childDevices.parentId, testParentId)).catch(() => {});
      await conn.db.delete(pairingSessions).where(eq(pairingSessions.parentId, testParentId)).catch(() => {});
      await conn.db.delete(consents).where(eq(consents.parentId, testParentId)).catch(() => {});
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

  function signChild(sn: string, widevineId = '') {
    const Timestamp = Date.now();
    const Sign = crypto
      .createHmac('sha256', env.CHILD_REQUEST_SIGNING_SECRET)
      .update(`${sn.trim()}|${widevineId.trim()}|${Timestamp}`)
      .digest('hex');
    return { Timestamp, Sign };
  }

  async function pairChildWithGuard(code: string, sn: string, deviceName = 'Test Child Phone') {
    // 1. Parent authenticates and obtains the active enrollment session and permanent code.
    const bindCodeRes = await app.inject({
      method: 'GET',
      url: '/api/v1/devices/guards/bind-code',
      headers: { authorization: `Bearer ${testParentAccessToken}` },
    });
    assert.equal(bindCodeRes.statusCode, 200, bindCodeRes.body);
    const bindCodeJson = JSON.parse(bindCodeRes.body);
    const approvedCode = bindCodeJson.data?.code || bindCodeJson.code;
    const expectedSessionId = bindCodeJson.data?.sessionId || bindCodeJson.sessionId;
    assert.equal(approvedCode, code, 'The child must use the authenticated parent binding code');

    // 2. Child presents that code + device identifier to join the approved session.
    const activeRes = await app.inject({
      method: 'POST',
      url: '/api/v1/child/systems/active',
      payload: { cdkey: approvedCode, code: approvedCode, sn, model: deviceName },
    });
    assert.equal(activeRes.statusCode, 200, activeRes.body);

    // 3. Recognition-only sign-in remains read-only and never supplies credentials.
    const signinRes = await app.inject({
      method: 'POST',
      url: '/api/v1/child/device-users/signin',
      payload: { sn, model: deviceName, ...signChild(sn) },
    });
    assert.equal(signinRes.statusCode, 200, signinRes.body);
    const signinJson = JSON.parse(signinRes.body);
    assert.equal(signinJson.data?.UserToken, null, 'Recognition-only sign-in must not issue a child access token');
    assert.equal(signinJson.data?.RefreshToken, null, 'Recognition-only sign-in must not issue a refresh token');

    // 4. The initial pairing response delivers credentials bound to the approved session.
    const activeJson = JSON.parse(activeRes.body);
    const sessionId = activeJson.data?.sessionId;
    const deviceId = activeJson.data?.childDeviceId;
    const deviceToken = activeJson.data?.token;
    const refreshToken = activeJson.data?.refreshToken;
    assert.ok(deviceId, 'Initial pairing response should identify the enrolled device');
    assert.equal(sessionId, expectedSessionId, 'Child activation must join the parent-approved session');
    assert.ok(deviceToken, 'Initial pairing session should deliver its session-bound access token');
    assert.ok(refreshToken, 'Initial pairing session should deliver its refresh token');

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
      .from(consents)
      .where(and(eq(consents.subjectType, 'parent'), eq(consents.parentId, testParentId), eq(consents.policyVersion, 'v1.0')))
      .limit(1);

    assert.ok(row);
    assert.equal(row.consentType, 'parental_supervision');
  });

  it('1a. Child policy acceptance is separate, authenticated, and keeps the original server timestamp', async () => {
    await conn.db.insert(consents).values({ subjectType: 'parent', parentId: testParentId, consentType: 'parental_supervision', policyVersion: 'v1.0' })
      .onConflictDoNothing();
    const pair = await pairChildWithGuard(parentBindingCode, `SN-CHILD-CONSENT-${Date.now()}`, 'Consent Phone');
    const headers = { authorization: `Bearer ${pair.deviceToken}` };
    const first = await app.inject({ method: 'POST', url: '/api/v1/child/consent', headers, payload: { policyVersion: 'v1.0' } });
    assert.equal(first.statusCode, 200, first.body);
    const firstJson = JSON.parse(first.body);
    assert.equal(firstJson.consentVerified, true);
    const [stored] = await conn.db.select().from(consents).where(and(eq(consents.subjectType, 'child_device'), eq(consents.childDeviceId, pair.deviceId)));
    assert.ok(stored);
    assert.equal(firstJson.consentedAt, stored.consentedAt.toISOString());

    const repeated = await app.inject({ method: 'POST', url: '/api/v1/child/consent', headers, payload: { policyVersion: 'v1.0' } });
    assert.equal(repeated.statusCode, 200, repeated.body);
    assert.equal(JSON.parse(repeated.body).consentedAt, stored.consentedAt.toISOString(), 'Retry must not fabricate a newer acceptance time');
    const unsupported = await app.inject({ method: 'POST', url: '/api/v1/child/consent', headers, payload: { policyVersion: 'future-version' } });
    assert.equal(unsupported.statusCode, 400);
  });

  it('1b. Missing parent consent rejects initial child binding without creating an association', async () => {
    const otherParentId = crypto.randomUUID();
    const otherEmail = `no-consent-${Date.now()}@example.com`;
    const otherCode = crypto.randomInt(100000000, 1000000000).toString();
    const sn = `SN-NO-CONSENT-${Date.now()}`;
    await conn.db.insert(parentUsers).values({ id: otherParentId, email: otherEmail, bindingCode: otherCode, status: 'active', emailVerified: true });
    try {
      const response = await app.inject({
        method: 'POST', url: '/api/v1/child/systems/active',
        payload: { SN: sn, Cdkey: otherCode, Model: 'Consent Phone', Brand: 'Brand' },
      });
      assert.equal(response.statusCode, 403);
      assert.equal(JSON.parse(response.body).code, 'GUARDIAN_AUTHORIZATION_REQUIRED');
      const [count] = await conn.db.select({ count: sql<number>`count(*)::int` }).from(childDevices).where(eq(childDevices.androidDeviceId, sn));
      assert.equal(count?.count, 0);
    } finally {
      await conn.db.delete(parentUsers).where(eq(parentUsers.id, otherParentId));
    }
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

    // Step 2: Complete profile with fullName, password, and mandatory ECDSA registration proof
    const regKp = crypto.generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const regInstallId = `realpg-google-inst-${Date.now()}`;
    const chRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/challenge',
      payload: { installationId: regInstallId, publicKeyPem: regKp.publicKey, operation: 'registration' },
    });
    assert.equal(chRes.statusCode, 200);
    const { challenge: regChallenge } = JSON.parse(chRes.body) as { challenge: string };
    const regSignature = crypto
      .createSign('SHA256')
      .update(`registration|${regInstallId}|${regChallenge}`)
      .sign(regKp.privateKey, 'base64');

    const step2Res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/google/complete-profile',
      payload: {
        completionToken: step1Json.completionToken,
        fullName: 'RealPG Google Parent',
        password: 'GoogleSecurePassword2026!',
        installationId: regInstallId,
        installationPublicKeyPem: regKp.publicKey,
        challenge: regChallenge,
        challengeSignature: regSignature,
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

    const approved = await app.inject({
      method: 'GET', url: '/api/v1/devices/guards/bind-code',
      headers: { authorization: `Bearer ${testParentAccessToken}` },
    });
    assert.equal(approved.statusCode, 200, approved.body);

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

  it('8. Child self-unpair with Bearer token returns 404 (endpoint removed) and preserves pairing', async () => {
    const sn = `SN-UNPAIR-${Date.now()}`;
    const pair = await pairChildWithGuard(parentBindingCode, sn, 'Unpair Phone');

    const unpairRes = await app.inject({
      method: 'POST',
      url: '/api/v1/child/unpair',
      headers: { authorization: `Bearer ${pair.deviceToken}` },
    });
    assert.equal(unpairRes.statusCode, 404);

    // Verify in real database that device remains paired and token remains active
    const [device] = await conn.db
      .select()
      .from(childDevices)
      .where(eq(childDevices.id, pair.deviceId));
    assert.equal(device.isUnpaired, false);

    const activeTokens = await conn.db
      .select()
      .from(childDeviceTokens)
      .where(and(eq(childDeviceTokens.deviceId, pair.deviceId), eq(childDeviceTokens.isRevoked, false)));
    assert.equal(activeTokens.length, 1, 'Tokens must remain active when child attempts self-unpair');
  });

  it('9. Child self-unpair with refresh token also returns 404', async () => {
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
    assert.equal(unpairRes.statusCode, 404);

    const [device] = await conn.db
      .select()
      .from(childDevices)
      .where(eq(childDevices.id, pair.deviceId));
    assert.equal(device.isUnpaired, false);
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

  it('10a. Child profile persists, devices stay independent, and another family cannot read or claim them', async () => {
    const otherParentId = crypto.randomUUID();
    const otherEmail = `family-isolation-${Date.now()}@example.com`;
    const otherCode = crypto.randomInt(100000000, 1000000000).toString();
    const snFirst = `SN-FAMILY-A-${Date.now()}`;
    const snSecond = `SN-FAMILY-B-${Date.now()}`;
    const otherParentToken = jwt.sign(
      { userId: otherParentId, email: otherEmail, role: 'parent', emailVerified: true, typ: 'parent_access' },
      env.JWT_ACCESS_SECRET,
      { algorithm: 'HS256', issuer: 'parental-control-api', audience: 'parental-control-parent', expiresIn: '1h' },
    );
    await conn.db.insert(parentUsers).values({ id: otherParentId, email: otherEmail, bindingCode: otherCode, status: 'active', emailVerified: true });
    await conn.db.insert(consents).values({ subjectType: 'parent', parentId: otherParentId, consentType: 'parental_supervision', policyVersion: 'v1.0' });
    try {
      const first = await pairChildWithGuard(parentBindingCode, snFirst, 'Family A Phone');
      const second = await pairChildWithGuard(parentBindingCode, snSecond, 'Family B Phone');

      const step3 = await app.inject({ method: 'PUT', url: `/api/v1/devices/${first.deviceId}/setup`, headers: { authorization: `Bearer ${testParentAccessToken}` }, payload: { setupStep: 3 } });
      assert.equal(step3.statusCode, 200, step3.body);
      const step4 = await app.inject({ method: 'PUT', url: `/api/v1/devices/${first.deviceId}/setup`, headers: { authorization: `Bearer ${testParentAccessToken}` }, payload: { setupStep: 4, nickname: 'Child Profile', age: 11, gender: 'unspecified', childAvatarId: 2 } });
      assert.equal(step4.statusCode, 200, step4.body);
      const [profile] = await conn.db.select().from(childDevices).where(eq(childDevices.id, first.deviceId));
      assert.equal(profile?.childName, 'Child Profile');
      assert.equal(profile?.age, 11);
      assert.equal(profile?.childAvatarId, 2);
      assert.equal(profile?.isUnpaired, false);

      const foreignGet = await app.inject({ method: 'GET', url: `/api/v1/devices/${first.deviceId}`, headers: { authorization: `Bearer ${otherParentToken}` } });
      assert.equal(foreignGet.statusCode, 403);
      const foreignList = await app.inject({ method: 'GET', url: '/api/v1/devices', headers: { authorization: `Bearer ${otherParentToken}` } });
      assert.equal(foreignList.statusCode, 200);
      assert.equal(JSON.parse(foreignList.body).devices.some((row: { id: string }) => row.id === first.deviceId || row.id === second.deviceId), false);

      // Verify cross-family protection: another family cannot claim an actively bound device
      const crossFamilyClaim = await app.inject({
        method: 'POST', url: '/api/v1/child/systems/active',
        payload: { SN: snSecond, Cdkey: otherCode, Model: 'Family B Phone', Brand: 'Brand' },
      });
      assert.equal(crossFamilyClaim.statusCode, 409, 'Another family cannot use its permanent code to claim an actively bound device');
      assert.equal(JSON.parse(crossFamilyClaim.body).code, 'DEVICE_ALREADY_BOUND');

      const removeFirst = await app.inject({ method: 'DELETE', url: `/api/v1/devices/${first.deviceId}`, headers: { authorization: `Bearer ${testParentAccessToken}` } });
      assert.equal(removeFirst.statusCode, 200, removeFirst.body);
      const [firstAfter] = await conn.db.select().from(childDevices).where(eq(childDevices.id, first.deviceId));
      const [secondAfter] = await conn.db.select().from(childDevices).where(eq(childDevices.id, second.deviceId));
      assert.equal(firstAfter?.isUnpaired, true, `Removed device should be unpaired: ${JSON.stringify(firstAfter)}`);
      assert.equal(secondAfter?.isUnpaired, false, `Removing one child device must not change another device lifecycle: ${JSON.stringify(secondAfter)}`);
    } finally {
      await conn.db.delete(parentUsers).where(eq(parentUsers.id, otherParentId));
    }
  });

  it('10b. Cross-family device claim rejection and reassignment lifecycle after explicit unpair', async () => {
    const foreignParentId = crypto.randomUUID();
    const foreignEmail = `foreign-parent-${Date.now()}@example.com`;
    const foreignCode = crypto.randomInt(100000000, 1000000000).toString();
    const foreignParentToken = jwt.sign(
      { userId: foreignParentId, email: foreignEmail, role: 'parent', emailVerified: true, typ: 'parent_access' },
      env.JWT_ACCESS_SECRET,
      { algorithm: 'HS256', issuer: 'parental-control-api', audience: 'parental-control-parent', expiresIn: '1h' },
    );
    const sn = `SN-REASSIGN-${Date.now()}`;

    // Seed foreign parent account with consent
    await conn.db.insert(parentUsers).values({
      id: foreignParentId,
      email: foreignEmail,
      bindingCode: foreignCode,
      status: 'active',
      emailVerified: true,
    });
    await conn.db.insert(consents).values({
      subjectType: 'parent',
      parentId: foreignParentId,
      consentType: 'parental_supervision',
      policyVersion: 'v1.0',
    });

    try {
      // 1. Initial pairing under original parent (Family 1)
      const initialPair = await pairChildWithGuard(parentBindingCode, sn, 'Family 1 Phone');
      assert.ok(initialPair.deviceId);

      // Verify original parent can query device
      const originalQueryBefore = await app.inject({
        method: 'GET',
        url: `/api/v1/devices/${initialPair.deviceId}`,
        headers: { authorization: `Bearer ${testParentAccessToken}` },
      });
      assert.equal(originalQueryBefore.statusCode, 200);

      // 2. Foreign family (Family 2) attempts to claim actively bound device -> rejected with 409
      const activeClaimAttempt = await app.inject({
        method: 'POST',
        url: '/api/v1/child/systems/active',
        payload: { SN: sn, Cdkey: foreignCode, Model: 'Family 2 Hijack Attempt', Brand: 'Brand' },
      });
      assert.equal(activeClaimAttempt.statusCode, 409);
      assert.equal(JSON.parse(activeClaimAttempt.body).code, 'DEVICE_ALREADY_BOUND');

      // 3. Explicit unbind by original parent -> succeeds
      const unbindRes = await app.inject({
        method: 'DELETE',
        url: `/api/v1/devices/${initialPair.deviceId}`,
        headers: { authorization: `Bearer ${testParentAccessToken}` },
      });
      assert.equal(unbindRes.statusCode, 200);

      // Confirm device is marked unpaired in database
      const [unpairedDevice] = await conn.db
        .select()
        .from(childDevices)
        .where(eq(childDevices.id, initialPair.deviceId));
      assert.equal(unpairedDevice?.isUnpaired, true);

      // A permanent code alone does not start another enrollment.
      const unauthorizedReEnroll = await app.inject({
        method: 'POST', url: '/api/v1/child/systems/active',
        payload: { SN: sn, Cdkey: foreignCode },
      });
      assert.equal(unauthorizedReEnroll.statusCode, 409);
      assert.equal(JSON.parse(unauthorizedReEnroll.body).code, 'ENROLLMENT_UNAVAILABLE');
      const foreignApproval = await app.inject({
        method: 'GET', url: '/api/v1/devices/guards/bind-code',
        headers: { authorization: `Bearer ${foreignParentToken}` },
      });
      assert.equal(foreignApproval.statusCode, 200, foreignApproval.body);

      // 4. Foreign family enrolls unbound device -> succeeds with fresh session and isolated profile
      const foreignEnrollRes = await app.inject({
        method: 'POST',
        url: '/api/v1/child/systems/active',
        payload: { SN: sn, Cdkey: foreignCode, Model: 'Reassigned Child Phone', Brand: 'Brand' },
      });
      assert.equal(foreignEnrollRes.statusCode, 200, foreignEnrollRes.body);
      const foreignEnrollJson = JSON.parse(foreignEnrollRes.body);
      assert.equal(foreignEnrollJson.code, 200);
      assert.equal(foreignEnrollJson.data.childDeviceId, initialPair.deviceId, 'Must reuse device row for same hardware SN');
      assert.ok(foreignEnrollJson.data.token, 'Must issue fresh access token');
      assert.ok(foreignEnrollJson.data.refreshToken, 'Must issue fresh refresh token');

      // Verify database state: row re-assigned to foreign parent and active
      const [reassignedDevice] = await conn.db
        .select()
        .from(childDevices)
        .where(eq(childDevices.id, initialPair.deviceId));
      assert.equal(reassignedDevice?.parentId, foreignParentId, 'Device parentId must be reassigned to foreign parent');
      assert.equal(reassignedDevice?.isUnpaired, false, 'Reassigned device must be marked active');

      // Confirm zero duplicate rows in database for this hardware SN
      const [deviceCount] = await conn.db
        .select({ count: sql<number>`count(*)::int` })
        .from(childDevices)
        .where(eq(childDevices.androidDeviceId, sn));
      assert.equal(deviceCount?.count, 1, 'Hardware SN must maintain exactly 1 database row');

      // 5. Original parent attempting to query device -> 403 Forbidden
      const originalQueryAfter = await app.inject({
        method: 'GET',
        url: `/api/v1/devices/${initialPair.deviceId}`,
        headers: { authorization: `Bearer ${testParentAccessToken}` },
      });
      assert.equal(originalQueryAfter.statusCode, 403, 'Original parent must receive 403 Forbidden after reassignment');
      assert.equal(JSON.parse(originalQueryAfter.body).message, 'Access denied: you do not own this device');

      // 6. Foreign parent querying device -> 200 OK
      const foreignQuery = await app.inject({
        method: 'GET',
        url: `/api/v1/devices/${initialPair.deviceId}`,
        headers: { authorization: `Bearer ${foreignParentToken}` },
      });
      assert.equal(foreignQuery.statusCode, 200, 'New owning parent must have access to device');
    } finally {
      await conn.db.delete(parentUsers).where(eq(parentUsers.id, foreignParentId)).catch(() => {});
    }
  });

  it('11. Recognized bound device without local credentials re-issues credentials for the same deviceId without creating rows', async () => {
    const sn = `SN-RESTORE-${Date.now()}`;
    const pair = await pairChildWithGuard(parentBindingCode, sn, 'Restore Phone');

    const [sessionsBefore] = await conn.db
      .select({ count: sql<number>`count(*)::int` })
      .from(pairingSessions)
      .where(eq(pairingSessions.childDeviceId, pair.deviceId));

    const restoreRes = await app.inject({
      method: 'POST',
      url: '/api/v1/child/device/restore-binding',
      payload: { hardwareId: sn, deviceBrand: 'Vivo', deviceModel: 'Restore Phone', OS: 'Android 14', APP: '1.0.0-PROD', ...signChild(sn) },
    });
    assert.equal(restoreRes.statusCode, 200);
    const restoreJson = JSON.parse(restoreRes.body);
    assert.equal(restoreJson.restored, true);
    assert.equal(restoreJson.state, 'connected');
    assert.equal(restoreJson.IsGuardBind, true);
    assert.equal(restoreJson.deviceId, pair.deviceId);
    assert.equal(restoreJson.parentId, testParentId);
    assert.ok(restoreJson.deviceToken);
    assert.ok(restoreJson.refreshToken);

    const signinRes = await app.inject({
      method: 'POST',
      url: '/api/v1/child/device-users/signin',
      payload: { sn, Brand: 'Vivo', Model: 'Restore Phone', ...signChild(sn) },
    });
    assert.equal(signinRes.statusCode, 200);
    const signinJson = JSON.parse(signinRes.body);
    assert.equal(signinJson.data.IsGuardBind, true);
    assert.equal(signinJson.data.state, 'connected');
    assert.equal(signinJson.data.deviceId, pair.deviceId);
    assert.equal(signinJson.data.parentId, testParentId);
    assert.ok(signinJson.data.UserToken);
    assert.ok(signinJson.data.RefreshToken);

    const bindingCodeReuse = await app.inject({
      method: 'POST', url: '/api/v1/child/systems/active',
      payload: { SN: sn, Cdkey: parentBindingCode, Model: 'Restore Phone', Brand: 'TestBrand' },
    });
    assert.equal(bindingCodeReuse.statusCode, 409);
    assert.equal(JSON.parse(bindingCodeReuse.body).code, 'DEVICE_ALREADY_ENROLLED');

    const [activeTokens] = await conn.db
      .select({ count: sql<number>`count(*)::int` })
      .from(childDeviceTokens)
      .where(and(eq(childDeviceTokens.deviceId, pair.deviceId), eq(childDeviceTokens.isRevoked, false)));
    assert.equal(activeTokens?.count, 1, 'Reconnect must keep exactly 1 active credential by rotating previous token');

    const [sameDeviceCount] = await conn.db
      .select({ count: sql<number>`count(*)::int` })
      .from(childDevices)
      .where(eq(childDevices.androidDeviceId, sn));
    assert.equal(sameDeviceCount?.count, 1, 'Reconnect must not create a duplicate child device');

    const [sessionsAfter] = await conn.db
      .select({ count: sql<number>`count(*)::int` })
      .from(pairingSessions)
      .where(eq(pairingSessions.childDeviceId, pair.deviceId));
    assert.equal(sessionsAfter?.count, sessionsBefore?.count, 'Reconnect must not create additional pairing sessions');
  });

  it('11a. Parent-unbound device transitions to unbound state', async () => {
    const sn = `SN-REVOKED-RECOVERY-${Date.now()}`;
    const pair = await pairChildWithGuard(parentBindingCode, sn, 'Revoked Recovery Phone');
    const revokeRes = await app.inject({
      method: 'DELETE',
      url: `/api/v1/devices/${pair.deviceId}`,
      headers: { authorization: `Bearer ${testParentAccessToken}` },
    });
    assert.equal(revokeRes.statusCode, 200, revokeRes.body);

    const restoreRes = await app.inject({
      method: 'POST',
      url: '/api/v1/child/device/restore-binding',
      payload: { hardwareId: sn, ...signChild(sn) },
    });
    assert.equal(restoreRes.statusCode, 200);
    const restoreJson = JSON.parse(restoreRes.body);
    assert.equal(restoreJson.restored, false);
    assert.equal(restoreJson.state, 'unbound');
    assert.equal(restoreJson.deviceToken, undefined);
    assert.equal(restoreJson.refreshToken, undefined);
  });

  it('11b. Unauthenticated pairing-code probe returns only masked parentEmail without exposing full PII', async () => {
    const probe = await app.inject({
      method: 'POST', url: '/api/v1/child/systems/probe', payload: { Cdkey: parentBindingCode },
    });
    assert.equal(probe.statusCode, 200);
    const response = JSON.parse(probe.body);
    assert.deepEqual(Object.keys(response.data).sort(), ['parentEmail', 'valid']);
    assert.equal(response.data.valid, true);
    assert.ok(typeof response.data.parentEmail === 'string' && response.data.parentEmail.includes('***@'));
    assert.notEqual(response.data.parentEmail, testParentEmail);
    assert.equal(response.data.parentName, undefined);
  });

  it('11c. Explicitly unpaired device can re-enroll via permanent code without 409 and with zero duplicate rows', async () => {
    const sn = `SN-REPAIR-UNPAIRED-${Date.now()}`;
    const initialPair = await pairChildWithGuard(parentBindingCode, sn, 'Re-pairing Phone');

    // Explicitly unpair the device
    const revokeRes = await app.inject({
      method: 'DELETE',
      url: `/api/v1/devices/${initialPair.deviceId}`,
      headers: { authorization: `Bearer ${testParentAccessToken}` },
    });
    assert.equal(revokeRes.statusCode, 200);

    const newApproval = await app.inject({
      method: 'GET', url: '/api/v1/devices/guards/bind-code',
      headers: { authorization: `Bearer ${testParentAccessToken}` },
    });
    assert.equal(newApproval.statusCode, 200, newApproval.body);

    // Re-enroll using permanent binding code on /systems/active
    const reEnrollRes = await app.inject({
      method: 'POST',
      url: '/api/v1/child/systems/active',
      payload: { SN: sn, Cdkey: parentBindingCode, Model: 'Re-pairing Phone', Brand: 'Brand' },
    });
    assert.equal(reEnrollRes.statusCode, 200, reEnrollRes.body);
    const reEnrollJson = JSON.parse(reEnrollRes.body);
    assert.equal(reEnrollJson.code, 200);
    assert.equal(reEnrollJson.data.childDeviceId, initialPair.deviceId, 'Must reuse the exact same child device row');
    assert.ok(reEnrollJson.data.token, 'Must issue fresh access token');
    assert.ok(reEnrollJson.data.refreshToken, 'Must issue fresh refresh token');
    const staleRefresh = await app.inject({ method: 'POST', url: '/api/v1/child/refresh-token',
      payload: { refreshToken: initialPair.refreshToken, deviceId: initialPair.deviceId } });
    assert.equal(staleRefresh.statusCode, 401);
    const [currentToken] = await conn.db.select().from(childDeviceTokens)
      .where(and(eq(childDeviceTokens.deviceId, initialPair.deviceId), eq(childDeviceTokens.isRevoked, false)));
    assert.ok(currentToken, 'Old association refresh must not revoke the newly enrolled device credential');

    // Confirm database row count remains exactly 1 (zero duplicate rows)
    const [deviceCount] = await conn.db
      .select({ count: sql<number>`count(*)::int` })
      .from(childDevices)
      .where(eq(childDevices.androidDeviceId, sn));
    assert.equal(deviceCount?.count, 1, 'Zero duplicate device rows allowed');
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
        childDeviceId: pair.deviceId,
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

  it('15. Retiring a provisional association revokes only its session credentials and is idempotent', async () => {
    const sn = `SN-SESSION-RETIRE-${Date.now()}`;
    const pair = await pairChildWithGuard(parentBindingCode, sn, 'Retirement Phone');
    const [completedCredential] = await conn.db.select().from(childDeviceTokens)
      .where(and(eq(childDeviceTokens.deviceId, pair.deviceId), eq(childDeviceTokens.isRevoked, false))).limit(1);
    assert.ok(completedCredential);

    // Simulate a newer provisional enrollment for the same device row. Historical ACK rows must not block its retirement.
    await conn.db.update(childDevices).set({ bindingCompletedAt: null }).where(eq(childDevices.id, pair.deviceId));
    const [provisionalSession] = await conn.db.insert(pairingSessions).values({
      parentId: testParentId,
      childDeviceId: pair.deviceId,
      status: 'connecting',
      claimedAt: new Date(Date.now() - 25 * 60 * 60 * 1000),
    }).returning();
    const provisionalHash = crypto.createHash('sha256').update(`provisional-${provisionalSession.id}`).digest('hex');
    const [provisionalCredential] = await conn.db.insert(childDeviceTokens).values({
      deviceId: pair.deviceId,
      parentId: testParentId,
      pairingSessionId: provisionalSession.id,
      refreshTokenHash: provisionalHash,
      currentJti: crypto.randomUUID(),
      expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    }).returning();

    await conn.db.transaction(async (tx) => {
      await retireExpiredUnacknowledgedSession(tx as any, provisionalSession);
    });
    const [retiredCredential] = await conn.db.select().from(childDeviceTokens).where(eq(childDeviceTokens.id, provisionalCredential.id));
    const [preservedCredential] = await conn.db.select().from(childDeviceTokens).where(eq(childDeviceTokens.id, completedCredential.id));
    const [retiredDevice] = await conn.db.select().from(childDevices).where(eq(childDevices.id, pair.deviceId));
    assert.equal(retiredDevice.isUnpaired, true);
    assert.equal(retiredCredential.isRevoked, true);
    assert.equal(retiredCredential.revocationReason, 'enrollment_expired');
    assert.equal(preservedCredential.isRevoked, false, 'Completed association credential history must remain active and untouched');

    await conn.db.transaction(async (tx) => {
      await retireExpiredUnacknowledgedSession(tx as any, provisionalSession);
    });
    const [credentialAfterRetry] = await conn.db.select().from(childDeviceTokens).where(eq(childDeviceTokens.id, provisionalCredential.id));
    assert.equal(credentialAfterRetry.revokedAt?.getTime(), retiredCredential.revokedAt?.getTime(), 'Repeated retirement must not rewrite revocation history');
  });

  it('16. An obsolete ACK cannot finalize a newer session and duplicate ACK retries remain idempotent', async () => {
    const pair = await pairChildWithGuard(parentBindingCode, `SN-STALE-ACK-${Date.now()}`, 'ACK Isolation Phone');
    await conn.db.update(childDevices).set({ bindingCompletedAt: null }).where(eq(childDevices.id, pair.deviceId));
    const now = Date.now();
    const [oldSession] = await conn.db.insert(pairingSessions).values({
      parentId: testParentId, childDeviceId: pair.deviceId, status: 'canceled', claimedAt: new Date(now - 60000), createdAt: new Date(now - 60000),
    }).returning();
    const [currentSession] = await conn.db.insert(pairingSessions).values({
      parentId: testParentId, childDeviceId: pair.deviceId, status: 'connecting', claimedAt: new Date(now - 30000), createdAt: new Date(now - 30000),
    }).returning();

    await assert.rejects(
      ackChildWithDeviceAuth(pair.deviceId, testParentId, oldSession.id),
      (error: any) => error.errorCode === 'ENROLLMENT_STALE_SESSION',
    );
    const [deviceAfterOldAck] = await conn.db.select().from(childDevices).where(eq(childDevices.id, pair.deviceId));
    assert.equal(deviceAfterOldAck.bindingCompletedAt, null, 'Old ACK must not finalize the current device association');

    const duplicateAck = await Promise.all([
      ackChildWithDeviceAuth(pair.deviceId, testParentId, currentSession.id),
      ackChildWithDeviceAuth(pair.deviceId, testParentId, currentSession.id),
    ]);
    assert.equal(duplicateAck.length, 2);
    const [oldAfter] = await conn.db.select().from(pairingSessions).where(eq(pairingSessions.id, oldSession.id));
    const [currentAfter] = await conn.db.select().from(pairingSessions).where(eq(pairingSessions.id, currentSession.id));
    const [deviceAfter] = await conn.db.select().from(childDevices).where(eq(childDevices.id, pair.deviceId));
    assert.equal(oldAfter.status, 'canceled');
    assert.equal(currentAfter.status, 'paired');
    assert.ok(currentAfter.acknowledgedAt);
    assert.ok(deviceAfter.bindingCompletedAt);
  });

  it('17. Parent removal unpairs device cleanly while child self-unpair returns 404', async () => {
    const pair = await pairChildWithGuard(parentBindingCode, `SN-UNPAIR-RACE-${Date.now()}`, 'Unpair Race Phone');

    const [parentRemoval, childUnpair] = await Promise.all([
      app.inject({ method: 'DELETE', url: `/api/v1/devices/${pair.deviceId}`, headers: { authorization: `Bearer ${testParentAccessToken}` } }),
      app.inject({ method: 'POST', url: '/api/v1/child/unpair', headers: { authorization: `Bearer ${pair.deviceToken}` }, payload: {} }),
    ]);
    assert.equal(childUnpair.statusCode, 404, childUnpair.body);
    assert.equal(parentRemoval.statusCode, 200, parentRemoval.body);
    const [device] = await conn.db.select().from(childDevices).where(eq(childDevices.id, pair.deviceId));
    const [activeTokens] = await conn.db.select({ count: sql<number>`count(*)::int` }).from(childDeviceTokens)
      .where(and(eq(childDeviceTokens.deviceId, pair.deviceId), eq(childDeviceTokens.isRevoked, false)));
    assert.equal(device.isUnpaired, true);
    assert.equal(activeTokens?.count, 0);
  });

  it('18. Cross-family re-enrollment isolates consent and profile data, legacy null-session tokens retire cleanly, and suspended parents are rejected', async () => {
    // 1. Create Parent B
    const parentBId = crypto.randomUUID();
    const parentBEmail = `parent-b-${Date.now()}@example.com`;
    const parentBBindingCode = `${Math.floor(100000000 + Math.random() * 900000000)}`;
    await conn.db.insert(parentUsers).values({
      id: parentBId,
      email: parentBEmail,
      fullName: 'Parent B User',
      passwordHash: '$argon2id$v=19$m=65536,t=3,p=4$dummyhashforparentbtest1234567890',
      status: 'active',
      emailVerified: true,
      authProvider: 'email',
      bindingCode: parentBBindingCode,
    });
    const parentBAccessToken = jwt.sign(
      { userId: parentBId, email: parentBEmail, role: 'parent', emailVerified: true, typ: 'parent_access' },
      env.JWT_ACCESS_SECRET,
      { algorithm: 'HS256', issuer: 'parental-control-api', audience: 'parental-control-parent', expiresIn: '1h' }
    );
    // Record parent supervision consent for Parent B
    await conn.db.insert(consents).values({
      subjectType: 'parent',
      parentId: parentBId,
      consentType: 'parental_supervision',
      policyVersion: 'v1.0',
    });

    try {
      // 2. Enroll device under Parent A
      const sn = `SN-CROSS-CONSENT-${Date.now()}`;
      const pairA = await pairChildWithGuard(parentBindingCode, sn, 'Family A Phone');
      assert.ok(pairA.deviceId);

      // Child records consent under Parent A
      const consentResA = await app.inject({
        method: 'POST',
        url: '/api/v1/child/consent',
        headers: { authorization: `Bearer ${pairA.deviceToken}` },
        payload: { policyVersion: 'v1.0' },
      });
      assert.equal(consentResA.statusCode, 200, consentResA.body);
      const [consentA] = await conn.db.select().from(consents).where(and(eq(consents.subjectType, 'child_device'), eq(consents.childDeviceId, pairA.deviceId)));
      assert.ok(consentA, 'Parent A consent must be recorded');
      const consentATimestamp = consentA.consentedAt.getTime();

      // Lock device and set custom profile under Parent A
      await conn.db.update(childDevices).set({ isLocked: true, age: 10, gender: 'female' }).where(eq(childDevices.id, pairA.deviceId));

      // 3. Parent A explicitly removes/unbinds device
      const unbindRes = await app.inject({
        method: 'DELETE',
        url: `/api/v1/devices/${pairA.deviceId}`,
        headers: { authorization: `Bearer ${testParentAccessToken}` },
      });
      assert.equal(unbindRes.statusCode, 200);

      const approvalB = await app.inject({
        method: 'GET', url: '/api/v1/devices/guards/bind-code',
        headers: { authorization: `Bearer ${parentBAccessToken}` },
      });
      assert.equal(approvalB.statusCode, 200, approvalB.body);

      // 4. Enroll same device under Parent B via permanent binding code
      const activateResB = await app.inject({
        method: 'POST',
        url: '/api/v1/child/systems/active',
        payload: {
          SN: sn,
          Cdkey: parentBBindingCode,
          Brand: 'BrandNew',
          Model: 'ModelB',
        },
      });
      assert.equal(activateResB.statusCode, 200, activateResB.body);
      const bData = JSON.parse(activateResB.body).data;
      assert.equal(bData.childDeviceId, pairA.deviceId, 'Must reuse the existing device row without duplicates');
      assert.equal(bData.parentId, parentBId, 'Device must belong to Parent B');

      // Acknowledge session to complete enrollment for Parent B
      const ackResB = await app.inject({
        method: 'POST',
        url: '/api/v1/child/setup/ack',
        headers: { authorization: `Bearer ${bData.token}` },
        payload: { sessionId: bData.sessionId },
      });
      assert.equal(ackResB.statusCode, 200, ackResB.body);

      // 5. Verify family isolation: Parent A consent deleted, private profile reset, isLocked cleared
      const [consentAfterReassign] = await conn.db.select().from(consents).where(and(eq(consents.subjectType, 'child_device'), eq(consents.childDeviceId, pairA.deviceId)));
      assert.equal(consentAfterReassign, undefined, 'Previous family consent must not be silently inherited by Parent B');
      const [deviceB] = await conn.db.select().from(childDevices).where(eq(childDevices.id, pairA.deviceId));
      assert.equal(deviceB.isLocked, false, 'isLocked must be reset to false for new family');
      assert.equal(deviceB.age, null, 'age must be reset to null');
      assert.equal(deviceB.gender, 'unspecified', 'gender must be reset to unspecified');

      // 6. Child records consent under Parent B
      const consentResB = await app.inject({
        method: 'POST',
        url: '/api/v1/child/consent',
        headers: { authorization: `Bearer ${bData.token}` },
        payload: { policyVersion: 'v1.0' },
      });
      assert.equal(consentResB.statusCode, 200, consentResB.body);
      const [consentB] = await conn.db.select().from(consents).where(and(eq(consents.subjectType, 'child_device'), eq(consents.childDeviceId, pairA.deviceId)));
      assert.ok(consentB, 'Fresh consent must be recorded for Parent B');

      // 7. Verify legacy provisional credentials with NULL pairingSessionId are revoked on retirement
      const [provisionalSession] = await conn.db.insert(pairingSessions).values({
        parentId: parentBId,
        childDeviceId: pairA.deviceId,
        status: 'connecting',
        claimedAt: new Date(Date.now() - 25 * 60 * 60 * 1000),
      }).returning();
      const legacyNullHash = crypto.createHash('sha256').update(`legacy-null-${provisionalSession.id}`).digest('hex');
      const [legacyNullToken] = await conn.db.insert(childDeviceTokens).values({
        deviceId: pairA.deviceId,
        parentId: parentBId,
        pairingSessionId: null, // Legacy credential without session reference
        refreshTokenHash: legacyNullHash,
        currentJti: crypto.randomUUID(),
        expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      }).returning();

      // Temporarily mark bindingCompletedAt null to simulate unfinalized state
      await conn.db.update(childDevices).set({ bindingCompletedAt: null }).where(eq(childDevices.id, pairA.deviceId));
      await conn.db.transaction(async (tx) => {
        await retireExpiredUnacknowledgedSession(tx as any, provisionalSession);
      });
      const [retiredLegacyToken] = await conn.db.select().from(childDeviceTokens).where(eq(childDeviceTokens.id, legacyNullToken.id));
      assert.equal(retiredLegacyToken.isRevoked, true, 'Legacy provisional token with null pairingSessionId must be retired');

      // Restore bindingCompletedAt for suspension test
      await conn.db.update(childDevices).set({ bindingCompletedAt: new Date(), isUnpaired: false }).where(eq(childDevices.id, pairA.deviceId));

      // 8. Verify suspended parent cannot refresh token
      await conn.db.update(parentUsers).set({ status: 'suspended' }).where(eq(parentUsers.id, parentBId));
      const refreshAttempt = await app.inject({
        method: 'POST',
        url: '/api/v1/child/refresh-token',
        payload: { refreshToken: bData.refreshToken, deviceId: pairA.deviceId },
      });
      assert.equal(refreshAttempt.statusCode, 403, refreshAttempt.body);
      const refreshJson = JSON.parse(refreshAttempt.body);
      assert.equal(refreshJson.code, 'PARENT_INACTIVE');
    } finally {
      await conn.db.delete(consents).where(eq(consents.childDeviceId, testParentId)).catch(() => {});
      await conn.db.delete(childDeviceTokens).where(eq(childDeviceTokens.parentId, parentBId)).catch(() => {});
      await conn.db.delete(childDevices).where(eq(childDevices.parentId, parentBId)).catch(() => {});
      await conn.db.delete(pairingSessions).where(eq(pairingSessions.parentId, parentBId)).catch(() => {});
      await conn.db.delete(consents).where(eq(consents.parentId, parentBId)).catch(() => {});
      await conn.db.delete(parentUsers).where(eq(parentUsers.id, parentBId)).catch(() => {});
    }
  });

  it('18a. Manual enrollment requires current Parent authorization and retries preserve the same credentials', async () => {
    const sn = 'SN-MANUAL-RETRY-' + crypto.randomUUID();
    const operationToken = crypto.randomBytes(32).toString('hex');
    const payload = { SN: sn, Cdkey: parentBindingCode, operationToken };
    const denied = await app.inject({ method: 'POST', url: '/api/v1/child/systems/active', payload });
    assert.equal(denied.statusCode, 409);
    assert.equal(JSON.parse(denied.body).code, 'ENROLLMENT_UNAVAILABLE');
    const approval = await app.inject({
      method: 'GET', url: '/api/v1/devices/guards/bind-code',
      headers: { authorization: `Bearer ${testParentAccessToken}` },
    });
    assert.equal(approval.statusCode, 200, approval.body);
    const first = await app.inject({ method: 'POST', url: '/api/v1/child/systems/active', payload });
    assert.equal(first.statusCode, 200, first.body);
    const data = JSON.parse(first.body).data;
    const wrong = await app.inject({ method: 'POST', url: '/api/v1/child/systems/active',
      payload: { ...payload, operationToken: crypto.randomBytes(32).toString('hex') } });
    assert.equal(wrong.statusCode, 409);
    const retry = await app.inject({ method: 'POST', url: '/api/v1/child/systems/active', payload });
    assert.equal(retry.statusCode, 200, retry.body);
    assert.equal(JSON.parse(retry.body).data.refreshToken, data.refreshToken);
    assert.equal(JSON.parse(retry.body).data.token, data.token);
    const [count] = await conn.db.select({ count: sql<number>`count(*)::int` })
      .from(childDeviceTokens).where(eq(childDeviceTokens.pairingSessionId, data.sessionId));
    assert.equal(count?.count, 1);
    const ack = await app.inject({ method: 'POST', url: '/api/v1/child/setup/ack',
      headers: { authorization: `Bearer ${data.token}` }, payload: { sessionId: data.sessionId } });
    assert.equal(ack.statusCode, 200, ack.body);
  });

  it('19. QR Pairing end-to-end with DB-persisted qrClaimHash, connected & unbound state classification, and post-ACK claim rejection', async () => {
    const sn = `SN-QR-FLOW-${Date.now()}`;
    const claimToken = `${crypto.randomUUID()}${crypto.randomUUID()}`.replace(/-/g, '');

    // 1. Parent scans Child QR (with claimToken) and calls /api/v1/devices/guards/active
    const bindRes = await app.inject({
      method: 'POST',
      url: '/api/v1/devices/guards/active',
      headers: { authorization: `Bearer ${testParentAccessToken}` },
      payload: {
        SN: sn,
        Brand: 'Vivo',
        Model: 'V2220',
        MAC: '',
        claimToken,
      },
    });
    assert.equal(bindRes.statusCode, 200, bindRes.body);
    const bindData = JSON.parse(bindRes.body).data;
    assert.ok(bindData.deviceId);
    assert.ok(bindData.sessionId);

    // 2. Child /qr-claim/wait immediately reports ready from DB pairing_sessions.qr_claim_hash
    const waitRes = await app.inject({
      method: 'POST',
      url: '/api/v1/child/qr-claim/wait',
      payload: { sn, claimToken },
    });
    assert.equal(waitRes.statusCode, 200, waitRes.body);
    assert.equal(JSON.parse(waitRes.body).status, 'ready');

    // 3. Wrong SN cannot claim with this claimToken
    const wrongSnClaim = await app.inject({
      method: 'POST',
      url: '/api/v1/child/qr-claim',
      payload: { sn: 'WRONG-SN-9999', claimToken },
    });
    assert.equal(wrongSnClaim.statusCode, 403);

    // 4. Legitimate Child claims QR enrollment and receives credentials
    const claimRes = await app.inject({
      method: 'POST',
      url: '/api/v1/child/qr-claim',
      payload: { sn, claimToken },
    });
    assert.equal(claimRes.statusCode, 200, claimRes.body);
    const claimData = JSON.parse(claimRes.body).data;
    assert.equal(claimData.childDeviceId, bindData.deviceId);
    assert.ok(claimData.token);
    assert.ok(claimData.refreshToken);

    // A lost response can be retried using the same authorized capability before ACK.
    const retryClaim = await app.inject({
      method: 'POST', url: '/api/v1/child/qr-claim', payload: { sn, claimToken },
    });
    assert.equal(retryClaim.statusCode, 200, retryClaim.body);
    assert.equal(JSON.parse(retryClaim.body).data.refreshToken, claimData.refreshToken);
    assert.equal(JSON.parse(retryClaim.body).data.token, claimData.token);
    const [deliveryCount] = await conn.db.select({ count: sql<number>`count(*)::int` })
      .from(childDeviceTokens).where(eq(childDeviceTokens.pairingSessionId, claimData.sessionId));
    assert.equal(deliveryCount?.count, 1, 'QR retries must not create additional credential rows');

    // 5. Child completes ACK (which clears qrClaimHash)
    const ackRes = await app.inject({
      method: 'POST',
      url: '/api/v1/child/setup/ack',
      headers: { authorization: `Bearer ${claimData.token}` },
      payload: { sessionId: claimData.sessionId },
    });
    assert.equal(ackRes.statusCode, 200, ackRes.body);

    // 6. Post-ACK duplicate QR claim is rejected (no unnecessary token rotation)
    const replayClaim = await app.inject({
      method: 'POST',
      url: '/api/v1/child/qr-claim',
      payload: { sn, claimToken },
    });
    assert.equal(replayClaim.statusCode, 404);

    // 7. Connected device recognition returns state: 'connected' with re-issued tokens
    const connectedCheck = await app.inject({
      method: 'POST',
      url: '/api/v1/child/device-users/signin',
      payload: { SN: sn, ...signChild(sn) },
    });
    assert.equal(connectedCheck.statusCode, 200);
    const connectedData = JSON.parse(connectedCheck.body).data;
    assert.equal(connectedData.state, 'connected');
    assert.ok(connectedData.UserToken);
    assert.ok(connectedData.RefreshToken);

    // 8. Explicit unpair transitions restoreBinding state to 'unbound'
    const unpairRes = await app.inject({
      method: 'DELETE',
      url: `/api/v1/devices/${bindData.deviceId}`,
      headers: { authorization: `Bearer ${testParentAccessToken}` },
    });
    assert.equal(unpairRes.statusCode, 200);

    const restoreAfterUnpair = await app.inject({
      method: 'POST',
      url: '/api/v1/child/device/restore-binding',
      payload: { hardwareId: sn, ...signChild(sn) },
    });
    assert.equal(restoreAfterUnpair.statusCode, 200);
    assert.equal(JSON.parse(restoreAfterUnpair.body).state, 'unbound');
  });

  it('20. Widevine MediaDrm ID persists on enrollment and restores device even if SN changes', async () => {
    const sn = `SN-WV-ORIG-${Date.now()}`;
    const widevineId = crypto.createHash('sha256').update(`wv-${Date.now()}`).digest('hex');

    const bindCodeRes = await app.inject({
      method: 'GET',
      url: '/api/v1/devices/guards/bind-code',
      headers: { authorization: `Bearer ${testParentAccessToken}` },
    });
    assert.equal(bindCodeRes.statusCode, 200, bindCodeRes.body);

    const activeRes = await app.inject({
      method: 'POST',
      url: '/api/v1/child/systems/active',
      payload: { cdkey: parentBindingCode, sn, model: 'Widevine Phone', widevineId },
    });
    assert.equal(activeRes.statusCode, 200, activeRes.body);
    const activeJson = JSON.parse(activeRes.body);
    const deviceId = activeJson.data.childDeviceId;
    const sessionId = activeJson.data.sessionId;
    const deviceToken = activeJson.data.token;

    const ackRes = await app.inject({
      method: 'POST',
      url: '/api/v1/child/setup/ack',
      headers: { authorization: `Bearer ${deviceToken}` },
      payload: { sessionId },
    });
    assert.equal(ackRes.statusCode, 200, ackRes.body);

    const newSn = `SN-WV-NEW-${Date.now()}`;
    const restoreRes = await app.inject({
      method: 'POST',
      url: '/api/v1/child/device/restore-binding',
      payload: { hardwareId: newSn, widevineId, ...signChild(newSn, widevineId) },
    });
    assert.equal(restoreRes.statusCode, 200, restoreRes.body);
    const restoreJson = JSON.parse(restoreRes.body);
    assert.equal(restoreJson.restored, true);
    assert.equal(restoreJson.deviceId, deviceId);
  });

  it('21. Child basic setup completion, permission snapshot transitions, stale/invalid rejection, and unpair isolation', async () => {
    const sn = `SN-SETUP-PERM-${Date.now()}`;
    const pair = await pairChildWithGuard(parentBindingCode, sn, 'Setup Perm Phone');

    // 1. Initial GET /setup shows basicSetupCompleted = false
    const setupBefore = await app.inject({
      method: 'GET',
      url: '/api/v1/child/setup',
      headers: { authorization: `Bearer ${pair.deviceToken}` },
    });
    assert.equal(setupBefore.statusCode, 200, setupBefore.body);
    const beforeJson = JSON.parse(setupBefore.body);
    assert.equal(beforeJson.basicSetupCompleted, false);
    assert.equal(beforeJson.basicSetupCompletedAt, null);

    // 2. POST /setup/complete is idempotent and preserves original server timestamp
    const complete1 = await app.inject({
      method: 'POST',
      url: '/api/v1/child/setup/complete',
      headers: { authorization: `Bearer ${pair.deviceToken}` },
      payload: { skippedPermissions: ['CAMERA'] },
    });
    assert.equal(complete1.statusCode, 200, complete1.body);
    const comp1Json = JSON.parse(complete1.body);
    assert.equal(comp1Json.basicSetupCompleted, true);
    assert.ok(comp1Json.basicSetupCompletedAt);

    const complete2 = await app.inject({
      method: 'POST',
      url: '/api/v1/child/setup/complete',
      headers: { authorization: `Bearer ${pair.deviceToken}` },
      payload: { skippedPermissions: ['CAMERA'] },
    });
    assert.equal(complete2.statusCode, 200);
    assert.equal(JSON.parse(complete2.body).basicSetupCompletedAt, comp1Json.basicSetupCompletedAt);

    // 3. Invalid permission ID rejected
    const badPerm = await app.inject({
      method: 'POST',
      url: '/api/v1/child/permissions',
      headers: { authorization: `Bearer ${pair.deviceToken}` },
      payload: {
        permissions: [{
          permission: 'FAKE_PERMISSION',
          applicability: 'APPLICABLE',
          grantStatus: 'GRANTED',
          skippedDuringSetup: false,
          verificationType: 'ANDROID_SYSTEM',
        }],
      },
    });
    assert.equal(badPerm.statusCode, 400);

    // 4. Baseline report produces zero false transitions
    const nowMs = Date.now();
    const baseline = await app.inject({
      method: 'POST',
      url: '/api/v1/child/permissions',
      headers: { authorization: `Bearer ${pair.deviceToken}` },
      payload: {
        clientReportedAtMs: nowMs,
        skippedPermissions: [],
        permissions: [
          { permission: 'CAMERA', applicability: 'APPLICABLE', grantStatus: 'GRANTED', skippedDuringSetup: false, verificationType: 'ANDROID_SYSTEM' },
          { permission: 'AUTO_START', applicability: 'NOT_APPLICABLE', grantStatus: 'UNKNOWN', skippedDuringSetup: false, verificationType: 'NOT_APPLICABLE' },
        ],
      },
    });
    assert.equal(baseline.statusCode, 200, baseline.body);
    const baseJson = JSON.parse(baseline.body);
    assert.equal(baseJson.changed, true);
    assert.deepEqual(baseJson.transitions, []);

    // 5. Duplicate snapshot is a no-op (changed = false) even with older expectedRevision (lost ACK retry)
    const dup = await app.inject({
      method: 'POST',
      url: '/api/v1/child/permissions',
      headers: { authorization: `Bearer ${pair.deviceToken}` },
      payload: {
        expectedRevision: 0,
        skippedPermissions: [],
        permissions: [
          { permission: 'CAMERA', applicability: 'APPLICABLE', grantStatus: 'GRANTED', skippedDuringSetup: false, verificationType: 'ANDROID_SYSTEM' },
          { permission: 'AUTO_START', applicability: 'NOT_APPLICABLE', grantStatus: 'UNKNOWN', skippedDuringSetup: false, verificationType: 'NOT_APPLICABLE' },
        ],
      },
    });
    assert.equal(dup.statusCode, 200);
    const dupJson = JSON.parse(dup.body);
    assert.equal(dupJson.changed, false);
    assert.deepEqual(dupJson.transitions, []);
    assert.equal(dupJson.revision, baseJson.revision);

    // 6. Stale out-of-order report (wrong expectedRevision or missing expectedRevision once ordered) is ignored
    const stale = await app.inject({
      method: 'POST',
      url: '/api/v1/child/permissions',
      headers: { authorization: `Bearer ${pair.deviceToken}` },
      payload: {
        expectedRevision: 0,
        permissions: [
          { permission: 'CAMERA', applicability: 'APPLICABLE', grantStatus: 'DENIED', skippedDuringSetup: false, verificationType: 'ANDROID_SYSTEM' },
        ],
      },
    });
    assert.equal(stale.statusCode, 200);
    assert.equal(JSON.parse(stale.body).status, 'stale_ignored');

    const legacyBypass = await app.inject({
      method: 'POST',
      url: '/api/v1/child/permissions',
      headers: { authorization: `Bearer ${pair.deviceToken}` },
      payload: {
        permissions: [
          { permission: 'CAMERA', applicability: 'APPLICABLE', grantStatus: 'DENIED', skippedDuringSetup: false, verificationType: 'ANDROID_SYSTEM' },
        ],
      },
    });
    assert.equal(legacyBypass.statusCode, 200);
    assert.equal(JSON.parse(legacyBypass.body).status, 'stale_ignored');

    // 7. Genuine transition CAMERA GRANTED -> DENIED emits DISABLED regardless of skewed phone clock
    const revoked = await app.inject({
      method: 'POST',
      url: '/api/v1/child/permissions',
      headers: { authorization: `Bearer ${pair.deviceToken}` },
      payload: {
        expectedRevision: baseJson.revision,
        clientReportedAtMs: 1_000_000, // phone clock far in the past
        permissions: [
          { permission: 'CAMERA', applicability: 'APPLICABLE', grantStatus: 'DENIED', skippedDuringSetup: false, verificationType: 'ANDROID_SYSTEM' },
          { permission: 'AUTO_START', applicability: 'NOT_APPLICABLE', grantStatus: 'UNKNOWN', skippedDuringSetup: false, verificationType: 'NOT_APPLICABLE' },
        ],
      },
    });
    assert.equal(revoked.statusCode, 200);
    const revJson = JSON.parse(revoked.body);
    assert.equal(revJson.changed, true);
    assert.equal(revJson.revision, baseJson.revision + 1);
    assert.deepEqual(revJson.transitions, [{ permission: 'CAMERA', transition: 'DISABLED' }]);

    // 7b. Delayed POST /setup/complete retry must NOT overwrite newer permissionSkipHistory
    const withSkip = await app.inject({
      method: 'POST',
      url: '/api/v1/child/permissions',
      headers: { authorization: `Bearer ${pair.deviceToken}` },
      payload: {
        expectedRevision: revJson.revision,
        skippedPermissions: ['MICROPHONE'],
        permissions: [
          { permission: 'CAMERA', applicability: 'APPLICABLE', grantStatus: 'DENIED', skippedDuringSetup: false, verificationType: 'ANDROID_SYSTEM' },
          { permission: 'MICROPHONE', applicability: 'APPLICABLE', grantStatus: 'DENIED', skippedDuringSetup: true, verificationType: 'ANDROID_SYSTEM' },
        ],
      },
    });
    assert.equal(withSkip.statusCode, 200);
    const withSkipJson = JSON.parse(withSkip.body);
    assert.equal(withSkipJson.changed, true);

    const clearedSkip = await app.inject({
      method: 'POST',
      url: '/api/v1/child/permissions',
      headers: { authorization: `Bearer ${pair.deviceToken}` },
      payload: {
        expectedRevision: withSkipJson.revision,
        skippedPermissions: [],
        permissions: [
          { permission: 'CAMERA', applicability: 'APPLICABLE', grantStatus: 'DENIED', skippedDuringSetup: false, verificationType: 'ANDROID_SYSTEM' },
          { permission: 'MICROPHONE', applicability: 'APPLICABLE', grantStatus: 'GRANTED', skippedDuringSetup: false, verificationType: 'ANDROID_SYSTEM' },
        ],
      },
    });
    assert.equal(clearedSkip.statusCode, 200);
    const clearedSkipJson = JSON.parse(clearedSkip.body);

    const delayedComplete = await app.inject({
      method: 'POST',
      url: '/api/v1/child/setup/complete',
      headers: { authorization: `Bearer ${pair.deviceToken}` },
      payload: { skippedPermissions: ['CAMERA', 'MICROPHONE'] },
    });
    assert.equal(delayedComplete.statusCode, 200);
    assert.deepEqual(JSON.parse(delayedComplete.body).skippedPermissions, []);
    assert.equal(JSON.parse(delayedComplete.body).basicSetupCompletedAt, comp1Json.basicSetupCompletedAt);

    // 7c. Concurrent conflicting reports at same expectedRevision: exactly one wins, other is stale_ignored
    const [concA, concB] = await Promise.all([
      app.inject({
        method: 'POST',
        url: '/api/v1/child/permissions',
        headers: { authorization: `Bearer ${pair.deviceToken}` },
        payload: {
          expectedRevision: clearedSkipJson.revision,
          permissions: [
            { permission: 'CAMERA', applicability: 'APPLICABLE', grantStatus: 'GRANTED', skippedDuringSetup: false, verificationType: 'ANDROID_SYSTEM' },
            { permission: 'AUTO_START', applicability: 'UNKNOWN', grantStatus: 'UNKNOWN', skippedDuringSetup: false, verificationType: 'UNKNOWN' },
          ],
        },
      }),
      app.inject({
        method: 'POST',
        url: '/api/v1/child/permissions',
        headers: { authorization: `Bearer ${pair.deviceToken}` },
        payload: {
          expectedRevision: clearedSkipJson.revision,
          permissions: [
            { permission: 'LOCATION', applicability: 'APPLICABLE', grantStatus: 'GRANTED', skippedDuringSetup: false, verificationType: 'ANDROID_SYSTEM' },
            { permission: 'AUTO_START', applicability: 'APPLICABLE', grantStatus: 'MANUALLY_CONFIRMED', skippedDuringSetup: false, verificationType: 'MANUAL_CONFIRMATION' },
          ],
        },
      }),
    ]);
    const concResults = [JSON.parse(concA.body), JSON.parse(concB.body)];
    assert.equal(concResults.filter((r) => r.status === 'ok' && r.changed === true).length, 1);
    assert.equal(concResults.filter((r) => r.status === 'stale_ignored').length, 1);

    // 7d. GET /setup returns current permissionSnapshotRevision and empty skippedPermissions
    const setupAfter = await app.inject({
      method: 'GET',
      url: '/api/v1/child/setup',
      headers: { authorization: `Bearer ${pair.deviceToken}` },
    });
    assert.equal(setupAfter.statusCode, 200);
    const setupAfterJson = JSON.parse(setupAfter.body);
    assert.deepEqual(setupAfterJson.skippedPermissions, []);
    assert.equal(setupAfterJson.permissionSnapshotRevision, clearedSkipJson.revision + 1);

    // 7e. POST_NOTIFICATIONS, USAGE_ACCESS, and PARTIAL grantStatus accepted without false transitions
    const compatReport = await app.inject({
      method: 'POST',
      url: '/api/v1/child/permissions',
      headers: { authorization: `Bearer ${pair.deviceToken}` },
      payload: {
        expectedRevision: setupAfterJson.permissionSnapshotRevision,
        permissions: [
          { permission: 'POST_NOTIFICATIONS', applicability: 'APPLICABLE', grantStatus: 'GRANTED', skippedDuringSetup: false, verificationType: 'ANDROID_SYSTEM' },
          { permission: 'USAGE_ACCESS', applicability: 'NOT_APPLICABLE', grantStatus: 'UNKNOWN', skippedDuringSetup: false, verificationType: 'NOT_APPLICABLE' },
          { permission: 'STORAGE', applicability: 'APPLICABLE', grantStatus: 'PARTIAL', skippedDuringSetup: false, verificationType: 'ANDROID_SYSTEM' },
          { permission: 'LOCATION', applicability: 'APPLICABLE', grantStatus: 'PARTIAL', skippedDuringSetup: false, verificationType: 'ANDROID_SYSTEM' },
        ],
      },
    });
    assert.equal(compatReport.statusCode, 200, compatReport.body);
    const compatJson = JSON.parse(compatReport.body);
    assert.equal(compatJson.changed, true);
    assert.deepEqual(compatJson.transitions, []);

    // 8. Parent GET /devices/:deviceId exposes basicSetupCompleted and permissionStatusSnapshot
    const parentDevice = await app.inject({
      method: 'GET',
      url: `/api/v1/devices/${pair.deviceId}`,
      headers: { authorization: `Bearer ${testParentAccessToken}` },
    });
    assert.equal(parentDevice.statusCode, 200);
    const pdJson = JSON.parse(parentDevice.body).device;
    assert.equal(pdJson.basicSetupCompleted, true);
    assert.ok(pdJson.permissionReportedAt);

    // 9. Unpair revokes child updates
    const unpair = await app.inject({
      method: 'DELETE',
      url: `/api/v1/devices/${pair.deviceId}`,
      headers: { authorization: `Bearer ${testParentAccessToken}` },
    });
    assert.equal(unpair.statusCode, 200);
    const afterUnpair = await app.inject({
      method: 'POST',
      url: '/api/v1/child/setup/complete',
      headers: { authorization: `Bearer ${pair.deviceToken}` },
      payload: {},
    });
    assert.ok(afterUnpair.statusCode === 401 || afterUnpair.statusCode === 403);
  });
});
