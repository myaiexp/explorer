// The scheduled storage check: it fails, and so pages, before writes are refused
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTestAccount, db, resetServerState } from './helpers.js';
import { checkStorage, databaseBytes } from '../src/lib/service-storage.js';
import { MAX_SERVICE_BYTES, MAX_SOURCE_BYTES, SERVICE_WARN_BYTES } from '../src/lib/limits.js';

const deployFile = (name: string) =>
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../deploy', name), 'utf8');

describe('checkStorage', () => {
  test('passes on an ordinary database and names its size', async () => {
    const { ok, message } = await checkStorage(db);
    expect(ok).toBe(true);
    expect(message).toMatch(/^Database is \d+ bytes/);
  });

  test('fails once the warning size is passed', async () => {
    const { ok, message } = await checkStorage(db, 1);
    expect(ok).toBe(false);
    expect(message).toMatch(String(MAX_SERVICE_BYTES));
  });

  test('warns while there is still room for several sources to fill up', () => {
    expect(MAX_SERVICE_BYTES - SERVICE_WARN_BYTES).toBeGreaterThanOrEqual(4 * MAX_SOURCE_BYTES);
  });
});

// REINDEX keeps an entry for every row some snapshot may still need, and a snapshot
// reaches back to the oldest transaction open in any database of the cluster. Another
// project's suite on this host holds one for seconds at a time.
async function untilRemovable(xid: string): Promise<void> {
  await vi.waitFor(async () => {
    const { rows } = await db.execute(sql`
      SELECT pg_snapshot_xmin(pg_current_snapshot()) > ${xid}::xid8 AS removable`);
    expect(rows[0]).toEqual({ removable: true });
  }, { timeout: 50_000, interval: 50 });
}

// Deleting most rows leaves index pages with an entry or two each. Postgres neither
// merges them nor counts them against any account.
describe('a database over the warning size because of sparse indexes', () => {
  beforeEach(async () => {
    await resetServerState();
    await db.execute(sql`TRUNCATE saved_locations`);
    const { username } = await createTestAccount();
    await db.execute(sql`
      INSERT INTO saved_locations (id, username, label, value)
      SELECT lpad(i::text, 128, '0'), ${username}, 'a', 'b' FROM generate_series(1, 10000) i`);
    const { rows } = await db.execute<{ xid: string }>(sql`
      WITH gone AS (DELETE FROM saved_locations WHERE id::int % 40 <> 0)
      SELECT pg_current_xact_id()::text AS xid`);
    await untilRemovable(rows[0]!.xid);
  }, 60_000);

  test('is brought back under it by rebuilding them, without paging', async () => {
    const bloated = await databaseBytes(db);
    const { ok } = await checkStorage(db, bloated - 500_000);
    expect(ok).toBe(true);
    expect(await databaseBytes(db)).toBeLessThan(bloated - 500_000);
  });

  test('is left alone while under the warning size', async () => {
    const bloated = await databaseBytes(db);
    expect((await checkStorage(db, bloated + 10_000_000)).ok).toBe(true);
    expect(await databaseBytes(db)).toBeGreaterThan(bloated - 500_000);
  });
});

describe('deploy/wander-storage-check units', () => {
  const service = deployFile('wander-storage-check.service');
  const api = deployFile('wander-api.service');

  test('run the built check on a timer', () => {
    expect(service).toMatch(/^Type=oneshot$/m);
    expect(service).toMatch(/^ExecStart=\/usr\/bin\/node dist\/check-storage\.js$/m);
    expect(deployFile('wander-storage-check.timer')).toMatch(/^OnCalendar=/m);
  });

  test('run in the sandbox wander-api uses', () => {
    const sandbox = (unit: string) =>
      unit.split('\n').filter((l) =>
        /^(User|Group|WorkingDirectory|EnvironmentFile|NoNew|Protect|BindReadOnly|Private|Restrict|LockP|Capab|IPAddress)/.test(l));
    expect(sandbox(service)).toEqual(sandbox(api));
    expect(sandbox(service).length).toBeGreaterThan(15);
  });
});
