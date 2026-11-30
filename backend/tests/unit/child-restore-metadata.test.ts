import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { pool } from '../../src/db';
import { restoreDeviceMetadataMatches } from '../../src/services/child-restore-credential.service';

describe('Existing-device restore metadata binding', () => {
  const device = {
    childName: 'Google Pixel 8',
    deviceModel: 'Pixel 8',
    androidDeviceId: '0123456789abcdef',
  };

  it('accepts exact brand, model, and Android ID stored on the association', () => {
    assert.equal(restoreDeviceMetadataMatches(device, {
      brand: 'Google', model: 'Pixel 8', androidDeviceId: '0123456789abcdef',
    }), true);
  });

  it('rejects a mismatch in each device identifier independently', () => {
    assert.equal(restoreDeviceMetadataMatches(device, {
      brand: 'Other', model: 'Pixel 8', androidDeviceId: '0123456789abcdef',
    }), false);
    assert.equal(restoreDeviceMetadataMatches(device, {
      brand: 'Google', model: 'Pixel 8 Pro', androidDeviceId: '0123456789abcdef',
    }), false);
    assert.equal(restoreDeviceMetadataMatches(device, {
      brand: 'Google', model: 'Pixel 8', androidDeviceId: 'fedcba9876543210',
    }), false);
  });
});

after(async () => pool.end());
