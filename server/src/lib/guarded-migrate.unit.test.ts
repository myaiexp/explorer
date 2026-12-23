// guardedMigrate end to end short of Postgres and drizzle-kit: what stops the launch,
// and what the launch receives.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmSync } from 'node:fs';
import { guardedMigrate, type GuardedMigrateDeps } from './guarded-migrate.js';
import { ADDITIVE, DESTRUCTIVE, writeMigrationsDir } from './migrations-test-fixtures.js';

let dir: string;
beforeEach(() => {
  dir = writeMigrationsDir();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A worktree whose database has the additive migration but not the destructive one. */
function setup(overrides: Partial<GuardedMigrateDeps> = {}) {
  const launch = vi.fn((_args: string[]) => 0);
  const printError = vi.fn((_text: string) => {});
  const run = (...argv: string[]) =>
    guardedMigrate(argv, {
      migrationsDir: dir,
      mainCheckout: false,
      readLastApplied: async () => ADDITIVE.when,
      launch,
      printError,
      ...overrides,
    });
  const printed = () => printError.mock.calls.flat().join('\n');
  return { launch, printed, run };
}

const unreachable = async (): Promise<number | null> => {
  throw new Error('connection refused');
};

describe('guardedMigrate', () => {
  it('never launches after refusing destructive DDL from a worktree', async () => {
    const { launch, printed, run } = setup();
    expect(await run()).toBe(1);
    expect(launch).not.toHaveBeenCalled();
    expect(printed()).toContain(`drizzle/${DESTRUCTIVE.tag}.sql`);
    expect(printed()).not.toContain(ADDITIVE.tag);
  });

  it('launches with --force removed and every other argument kept in order', async () => {
    const { launch, run } = setup();
    expect(await run('--config', 'x.ts', '--force', '--verbose')).toBe(0);
    expect(launch.mock.calls).toEqual([[['--config', 'x.ts', '--verbose']]]);
  });

  it('launches from the main checkout without --force', async () => {
    const { launch, run } = setup({ mainCheckout: true });
    expect(await run()).toBe(0);
    expect(launch).toHaveBeenCalledOnce();
  });

  it('launches from a worktree once the destructive migration is applied', async () => {
    const { launch, run } = setup({ readLastApplied: async () => DESTRUCTIVE.when });
    expect(await run()).toBe(0);
    expect(launch).toHaveBeenCalledOnce();
  });

  it("returns drizzle-kit's own exit status", async () => {
    const { run } = setup({ mainCheckout: true, launch: () => 3 });
    expect(await run()).toBe(3);
  });

  it('never launches when the last applied migration cannot be read', async () => {
    const { launch, printed, run } = setup({ mainCheckout: true, readLastApplied: unreachable });
    expect(await run()).toBe(1);
    expect(launch).not.toHaveBeenCalled();
    expect(printed()).toContain('connection refused');
  });

  it('lets --force past that failed read, as the message offers', async () => {
    const { launch, run } = setup({ readLastApplied: unreachable });
    expect(await run('--force')).toBe(0);
    expect(launch).toHaveBeenCalledOnce();
  });

  it('never launches when a pending migration file is unreadable', async () => {
    rmSync(`${dir}/${DESTRUCTIVE.tag}.sql`);
    const { launch, run } = setup();
    await expect(run()).rejects.toThrow(/ENOENT/);
    expect(launch).not.toHaveBeenCalled();
  });
});
