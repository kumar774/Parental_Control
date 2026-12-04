import crypto from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Fastify, { FastifyInstance } from 'fastify';
import { env } from '../../src/config/env';
import { childRoutes } from '../../src/routes/child/child.routes';

function signRestoreRequest(sn: string, widevineId = '', timestamp: number | string = Date.now()) {
  const canonical = `${sn.trim()}|${widevineId.trim()}|${String(timestamp).trim()}`;
  const sign = crypto
    .createHmac('sha256', env.CHILD_REQUEST_SIGNING_SECRET)
    .update(canonical)
    .digest('hex');
  return { Timestamp: timestamp, Sign: sign };
}

describe('Child Restore Signing & Self-Unpair Removal Adversarial Tests', () => {
  let app: FastifyInstance;

  before(async () => {
    app = Fastify({ logger: false });
    await app.register(childRoutes, { prefix: '/api/v1/child' });
    await app.ready();
  });

  after(async () => {
    await app.close();
  });

  it('AC-1: POST /api/v1/child/unpair is completely removed and returns 404', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/child/unpair',
      payload: {},
    });
    assert.equal(res.statusCode, 404);
  });

  it('AC-2: rejects missing Timestamp and Sign on restore-binding and device-users/signin', async () => {
    for (const url of ['/api/v1/child/device/restore-binding', '/api/v1/child/device-users/signin']) {
      const res = await app.inject({
        method: 'POST',
        url,
        payload: { sn: 'AnID1234567890abcdef' },
      });
      assert.equal(res.statusCode, 401);
      assert.equal(res.json().code, 'REQUEST_TIMESTAMP_EXPIRED');
    }
  });

  it('AC-3: rejects expired (>5 min) and future (>5 min) timestamps', async () => {
    const sn = 'AnID1234567890abcdef';
    const pastTs = Date.now() - 5 * 60 * 1000 - 5000;
    const futureTs = Date.now() + 5 * 60 * 1000 + 5000;

    for (const ts of [pastTs, futureTs]) {
      const { Timestamp, Sign } = signRestoreRequest(sn, '', ts);
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/child/device/restore-binding',
        payload: { sn, Timestamp, Sign },
      });
      assert.equal(res.statusCode, 401);
      assert.equal(res.json().code, 'REQUEST_TIMESTAMP_EXPIRED');
    }
  });

  it('AC-4: rejects tampered SN or widevineId even with valid Timestamp and original Sign', async () => {
    const originalSn = 'AnID1234567890abcdef';
    const widevineId = 'a'.repeat(64);
    const { Timestamp, Sign } = signRestoreRequest(originalSn, widevineId);

    const tamperedSnRes = await app.inject({
      method: 'POST',
      url: '/api/v1/child/device/restore-binding',
      payload: { sn: 'AnID9999999999abcdef', widevineId, Timestamp, Sign },
    });
    assert.equal(tamperedSnRes.statusCode, 401);
    assert.equal(tamperedSnRes.json().code, 'INVALID_REQUEST_SIGNATURE');

    const tamperedWidRes = await app.inject({
      method: 'POST',
      url: '/api/v1/child/device-users/signin',
      payload: { sn: originalSn, widevineId: 'b'.repeat(64), Timestamp, Sign },
    });
    assert.equal(tamperedWidRes.statusCode, 401);
    assert.equal(tamperedWidRes.json().code, 'INVALID_REQUEST_SIGNATURE');
  });

  it('AC-5: rejects malformed non-hex Sign', async () => {
    const sn = 'AnID1234567890abcdef';
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/child/device/restore-binding',
      payload: { sn, Timestamp: Date.now(), Sign: 'not-a-valid-hmac-signature' },
    });
    assert.equal(res.statusCode, 401);
    assert.equal(res.json().code, 'INVALID_REQUEST_SIGNATURE');
  });
});
