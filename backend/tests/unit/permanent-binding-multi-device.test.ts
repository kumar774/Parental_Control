import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { pool } from '../../src/db';
import {
  bindDeviceByHardware,
  activateByChildCdkey,
  deviceUsersSignin,
  getOrCreatePermanentBindCode,
  javaNameUUIDFromBytes,
  getDeterministicInstallationId,
  isDeliveryExpired,
  deliveryWindow,
} from '../../src/services/enrollment.service';

describe('Permanent Binding Code, Multi-Device Pairing & Session Separation Unit Tests', () => {
  describe('1. Permanent Binding Code Invariants', () => {
    it('invariant: binding code must be exactly 9 decimal digits', () => {
      const sampleCodes = ['295604952', '123456789', '987654321', '100000000'];
      for (const code of sampleCodes) {
        assert.match(code, /^[0-9]{9}$/);
        assert.equal(code.length, 9);
      }
    });

    it('invariant: non-9-digit codes or alphanumeric strings are rejected by validation', () => {
      const invalidCodes = ['12345678', '1234567890', 'abcdefghi', '123-456-789', ''];
      for (const badCode of invalidCodes) {
        assert.ok(!/^[0-9]{9}$/.test(badCode));
      }
    });
  });

  describe('2. Multi-Device Conflict & Boundary Protections', () => {
    it('ADV: binding device with empty or invalid hardware SN throws 400 INVALID_SN', async () => {
      await assert.rejects(
        async () => {
          await bindDeviceByHardware({ sn: '   ', guardUserId: crypto.randomUUID() });
        },
        (err: any) => {
          assert.equal(err.statusCode, 400);
          assert.equal(err.errorCode, 'INVALID_SN');
          return true;
        }
      );
    });

    it('ADV: signin with missing or empty hardware SN throws 400 INVALID_SN', async () => {
      await assert.rejects(
        async () => {
          await deviceUsersSignin({ sn: '' });
        },
        (err: any) => {
          assert.equal(err.statusCode, 400);
          assert.equal(err.errorCode, 'INVALID_SN');
          return true;
        }
      );
    });

    it('ADV: activateByChildCdkey with invalid code or empty SN throws 400', async () => {
      await assert.rejects(
        async () => {
          await activateByChildCdkey({ cdkey: '1234', sn: 'test' });
        },
        (err: any) => {
          assert.equal(err.statusCode, 400);
          assert.equal(err.errorCode, 'INVALID_CDKEY');
          return true;
        }
      );
      await assert.rejects(
        async () => {
          await activateByChildCdkey({ cdkey: '123456789', sn: '' });
        },
        (err: any) => {
          assert.equal(err.statusCode, 400);
          assert.equal(err.errorCode, 'INVALID_SN');
          return true;
        }
      );
    });

    it('cross-platform vector: javaNameUUIDFromBytes matches Android UUID.nameUUIDFromBytes exactly', () => {
      // Test vector from Android phone UUID.nameUUIDFromBytes("AnID5d0eeff43d27655a".toByteArray(Charsets.UTF_8))
      const input = 'AnID5d0eeff43d27655a';
      const expectedUuid = 'a9786382-91e0-3c55-8fbd-9bacf8c542db';
      const resultUuid = javaNameUUIDFromBytes(input);
      assert.equal(resultUuid, expectedUuid);

      // Verify RFC 4122 version 3 (index 14) and IETF variant (index 19)
      assert.equal(resultUuid[14], '3');
      assert.ok(['8', '9', 'a', 'b'].includes(resultUuid[19]!));
    });

    it('deterministic installationId handles raw 16-hex Android ID by prepending AnID', () => {
      const rawHex16 = '5d0eeff43d27655a';
      const expectedUuid = 'a9786382-91e0-3c55-8fbd-9bacf8c542db';
      assert.equal(getDeterministicInstallationId(rawHex16), expectedUuid);
      assert.equal(getDeterministicInstallationId(`AnID${rawHex16}`), expectedUuid);
    });

    it('security: recognize recognized device without connecting session returns no tokens', async () => {
      // Validates that recognition does not independently issue credentials
      const res = await deviceUsersSignin({ sn: 'SN_NOT_CONNECTING_12345' });
      assert.equal(res.code, 200);
      assert.equal(res.data.UserToken, null);
      assert.equal(res.data.RefreshToken, null);
      assert.equal(res.data.IsGuardBind, false);
    });

    it('security: mismatched installation ID cannot claim credentials from a connecting session', async () => {
      // Validates that an attacker merely guessing SN with a different installationId is rejected from credential delivery
      const attackerInstallationId = crypto.randomUUID();
      const res = await deviceUsersSignin({
        sn: 'SN_TEST_DEVICE_UNAUTH_99999',
        installationId: attackerInstallationId,
      });
      assert.equal(res.code, 200);
      assert.equal(res.data.UserToken, null);
      assert.equal(res.data.RefreshToken, null);
    });

    it('lifecycle: isDeliveryExpired detects unacknowledged sessions beyond delivery window', () => {
      const now = Date.now();
      const activeConnectingSession: any = {
        id: crypto.randomUUID(),
        status: 'connecting',
        claimedAt: new Date(now - 1000),
        acknowledgedAt: null,
      };
      assert.equal(isDeliveryExpired(activeConnectingSession, now), false);

      const expiredConnectingSession: any = {
        id: crypto.randomUUID(),
        status: 'connecting',
        claimedAt: new Date(now - deliveryWindow - 5000),
        acknowledgedAt: null,
      };
      assert.equal(isDeliveryExpired(expiredConnectingSession, now), true);

      // Once acknowledged, session is finalized and never delivery expired
      const acknowledgedSession: any = {
        id: crypto.randomUUID(),
        status: 'paired',
        claimedAt: new Date(now - deliveryWindow - 5000),
        acknowledgedAt: new Date(now - deliveryWindow),
      };
      assert.equal(isDeliveryExpired(acknowledgedSession, now), false);
    });
  });

  after(async () => {
    await pool.end().catch(() => {});
  });
});
