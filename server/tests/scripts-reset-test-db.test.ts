// `pnpm db:reset:test` — it drops every table, so: only ever in a _test database, and
// only while no other session's suite is running on it.
import { describe, expect, test, vi } from 'vitest';
import { ENV_URL, events, exited, migrate, query, setArgs } from './scripts-harness.js';

vi.mock('./suite-lock.js', () => ({
  openSuiteLock: async (url: string) => {
    events.push(`lock ${url}`);
    return { release: async () => void events.push('unlock') };
  },
}));

describe('scripts/reset-test-db.ts', () => {
  const TEST_URL = `${ENV_URL}_test`;
  const run = async () => {
    setArgs([]);
    await import('../scripts/reset-test-db.js');
  };

  test('drops and rebuilds the _test sibling, holding the suite lock throughout', async () => {
    query.mockResolvedValue({ rows: [{ n: '4' }] });
    await run();
    await vi.waitFor(() => expect(events.at(-1)).toBe('unlock'));

    expect(events).toEqual([
      `lock ${TEST_URL}`,
      `open ${TEST_URL}`,
      'drop schema if exists drizzle cascade',
      'drop schema if exists public cascade',
      'create schema public',
      `migrate ${TEST_URL}`,
      expect.stringContaining('__drizzle_migrations'),
      `close ${TEST_URL}`,
      'unlock',
    ]);
    expect(process.exit).not.toHaveBeenCalled();
  });

  test('refuses a database whose name does not end in _test before opening it', async () => {
    vi.stubEnv('TEST_DATABASE_URL', ENV_URL);
    await run();
    await exited(1);

    expect(events).toEqual([]);
    expect(console.error).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('non-test database "real"'));
  });

  test('releases the connection and the lock when the rebuild fails', async () => {
    migrate.mockRejectedValue(new Error('bad migration'));
    await run();
    await exited(1);

    expect(events.slice(-2)).toEqual([`close ${TEST_URL}`, 'unlock']);
  });
});
