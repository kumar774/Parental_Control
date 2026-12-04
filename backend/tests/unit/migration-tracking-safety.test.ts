import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { pool } from '../../src/db';
import { isMigrationRetiredSatisfied } from '../../src/db/migrate';

describe('Migration tracking is authoritative for retired schema objects', () => {
  it('does not infer migration 0015 from android_device_id alone', async () => {
    let trackingReads = 0;
    const legacyColumnOnlyClient = {
      query: async (statement: string) => {
        if (statement.includes('public.schema_migrations')) {
          trackingReads++;
          return { rows: [] };
        }
        return { rows: [{ column_name: 'android_device_id' }] };
      },
    };
    const applied = new Set<string>();
    const retired = await isMigrationRetiredSatisfied(legacyColumnOnlyClient, '0015_pairing_architecture_and_cleanup.sql', applied);
    assert.equal(retired, false);
    assert.equal(trackingReads, 1, 'Only authoritative migration tracking should be consulted');
    assert.equal(applied.size, 0);
  });

  it('accepts retirement only when the later migration is recorded', async () => {
    const applied = new Set(['0016_complete_pairing_lifecycle_and_cleanup.sql']);
    const retired = await isMigrationRetiredSatisfied({ query: async () => ({ rows: [] }) }, '0015_pairing_architecture_and_cleanup.sql', applied);
    assert.equal(retired, true);
  });
});

after(async () => pool.end());
