// `pnpm db:migrate` — what it hands the guard, and that drizzle-kit runs only through it.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import type { GuardedMigrateDeps } from '../src/lib/guarded-migrate.js';
import { AMBIENT_URL, SERVER_ROOT, events, exited, query, setArgs } from './scripts-harness.js';

const { guardedMigrate, isMainCheckout, spawnSync } = vi.hoisted(() => ({
  guardedMigrate: vi.fn(),
  isMainCheckout: vi.fn(),
  spawnSync: vi.fn(),
}));
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawnSync,
}));
vi.mock('../src/lib/guarded-migrate.js', () => ({ guardedMigrate }));
vi.mock('../src/lib/main-checkout.js', () => ({ isMainCheckout }));

describe('scripts/db-migrate.ts', () => {
  // drizzle.config.ts reads process.env, which dotenv/config fills from .env.
  const run = async (...args: string[]): Promise<GuardedMigrateDeps> => {
    setArgs(args);
    await import('../scripts/db-migrate.js');
    await vi.waitFor(() => expect(guardedMigrate).toHaveBeenCalledOnce());
    return guardedMigrate.mock.calls[0]![1];
  };

  test.each([true, false, null])('hands the guard isMainCheckout’s answer for server/: %s', async (answer) => {
    isMainCheckout.mockReturnValue(answer);
    const deps = await run();

    expect(deps.mainCheckout).toBe(answer);
    expect(isMainCheckout).toHaveBeenCalledExactlyOnceWith(SERVER_ROOT);
  });

  test('hands the guard its arguments and the migrations directory drizzle-kit applies', async () => {
    const deps = await run('--force', '--verbose');

    expect(guardedMigrate.mock.calls[0]![0]).toEqual(['--force', '--verbose']);
    expect(deps.migrationsDir).toBe(join(SERVER_ROOT, 'drizzle'));
    expect(existsSync(join(deps.migrationsDir, 'meta', '_journal.json'))).toBe(true);
  });

  test('reads the last applied migration from the database drizzle.config.ts names', async () => {
    query.mockResolvedValue({ rows: [{ created_at: '1777300000000' }] });
    const { default: config } = await import('../drizzle.config.js');
    const url = (config as { dbCredentials: { url: string } }).dbCredentials.url;
    expect(url).toBe(AMBIENT_URL);

    const deps = await run();
    expect(events).toEqual([]);

    await expect(deps.readLastApplied()).resolves.toBe(1777300000000);
    expect(events[0]).toBe(`open ${url}`);
    expect(events.at(-1)).toBe(`close ${url}`);
  });

  test('closes the connection when the read fails', async () => {
    query.mockRejectedValue(new Error('permission denied'));
    const deps = await run();

    await expect(deps.readLastApplied()).rejects.toThrow('permission denied');
    expect(events.at(-1)).toBe(`close ${AMBIENT_URL}`);
  });

  test('launches drizzle-kit only through the guard, and returns its status', async () => {
    const deps = await run();
    expect(spawnSync).not.toHaveBeenCalled();

    spawnSync.mockReturnValueOnce({ status: 3 });
    expect(deps.launch(['--verbose'])).toBe(3);
    expect(spawnSync).toHaveBeenCalledExactlyOnceWith(
      join(SERVER_ROOT, 'node_modules', '.bin', 'drizzle-kit'),
      ['migrate', '--verbose'],
      { cwd: SERVER_ROOT, stdio: 'inherit' },
    );

    // Killed by a signal, or never started.
    spawnSync.mockReturnValueOnce({ status: null });
    expect(deps.launch([])).toBe(1);
  });

  test('exits with the guard’s status', async () => {
    guardedMigrate.mockResolvedValue(4);
    await run();
    await exited(4);
  });

  test('prints the guard’s errors, and exits 1 when it throws', async () => {
    guardedMigrate.mockRejectedValue(new Error('no journal'));
    const deps = await run();
    await exited(1);
    expect(console.error).toHaveBeenLastCalledWith('✖  db:migrate failed: no journal');

    deps.printError('refused');
    expect(console.error).toHaveBeenLastCalledWith('refused');
  });

  test('exits 1 without consulting the guard when no DATABASE_URL is set', async () => {
    vi.stubEnv('DATABASE_URL', undefined);
    setArgs([]);
    await import('../scripts/db-migrate.js');
    await exited(1);

    expect(guardedMigrate).not.toHaveBeenCalled();
  });
});
