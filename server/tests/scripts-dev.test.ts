// `pnpm dev` — which database it migrates, and which one the server it starts is given.
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { ENV_URL, SERVER_ROOT, events, exited, migrate, setArgs } from './scripts-harness.js';

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn,
}));

describe('scripts/dev.ts', () => {
  const DEV_URL = `${ENV_URL}_dev`;
  const signals = ['SIGINT', 'SIGTERM'] as const;
  let child: EventEmitter & { kill: ReturnType<typeof vi.fn> };
  let listenersBefore: Map<string, unknown[]>;

  beforeEach(() => {
    child = Object.assign(new EventEmitter(), { kill: vi.fn() });
    spawn.mockImplementation(() => {
      events.push('spawn');
      return child;
    });
    listenersBefore = new Map(signals.map((s) => [s, process.listeners(s)]));
  });

  const addedListeners = (signal: (typeof signals)[number]) =>
    process.listeners(signal).filter((l) => !listenersBefore.get(signal)!.includes(l));
  afterEach(() => {
    for (const s of signals) for (const l of addedListeners(s)) process.removeListener(s, l);
  });

  const run = async (...args: string[]) => {
    setArgs(args);
    await import('../scripts/dev.js');
  };
  const spawned = async () => {
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
    const [bin, args, options] = spawn.mock.calls[0]!;
    return { bin, args, options };
  };

  test('migrates the _dev sibling of the .env database, then serves on that same database', async () => {
    await run();
    const { bin, args, options } = await spawned();

    expect(options.env.DATABASE_URL).toBe(DEV_URL);
    expect(events).toEqual([`open ${DEV_URL}`, `migrate ${DEV_URL}`, `close ${DEV_URL}`, 'spawn']);
    expect(migrate).toHaveBeenCalledExactlyOnceWith({ migrationsFolder: join(SERVER_ROOT, 'drizzle') });
    expect(bin).toBe(join(SERVER_ROOT, 'node_modules', '.bin', 'tsx'));
    expect(args).toEqual(['watch', 'src/index.ts']);
    expect(options.cwd).toBe(SERVER_ROOT);
    expect(console.warn).not.toHaveBeenCalled();
  });

  test('passes the rest of the environment on to the server', async () => {
    vi.stubEnv('PORT', '4801');
    await run();

    expect((await spawned()).options.env.PORT).toBe('4801');
  });

  test('--env-database serves on the .env database with a warning, and does not migrate it', async () => {
    await run('--env-database');

    expect((await spawned()).options.env.DATABASE_URL).toBe(ENV_URL);
    expect(events).toEqual(['spawn']);
    expect(console.warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('"real"'));
  });

  test('refuses an unknown argument before opening anything', async () => {
    await run('--env-databse');
    await exited(1);

    expect(events).toEqual([]);
  });

  test('says how to create a missing _dev database, and starts no server', async () => {
    migrate.mockRejectedValue(
      new Error('Failed query', { cause: Object.assign(new Error('no such database'), { code: '3D000' }) }),
    );
    await run();
    await exited(1);

    expect(console.error).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('createdb -O wander real_dev'));
    expect(events).toEqual([`open ${DEV_URL}`, `migrate ${DEV_URL}`, `close ${DEV_URL}`]);
  });

  test('reports any other migration failure as it is, and starts no server', async () => {
    migrate.mockRejectedValue(new Error('syntax error'));
    await run();
    await exited(1);

    expect(console.error).toHaveBeenCalledExactlyOnceWith('✖  pnpm dev failed: syntax error');
    expect(spawn).not.toHaveBeenCalled();
  });

  test('forwards SIGINT and SIGTERM to the server and exits with its status', async () => {
    await run();
    await spawned();

    for (const signal of signals) {
      const added = addedListeners(signal);
      expect(added).toHaveLength(1);
      added[0]!(signal);
      expect(child.kill).toHaveBeenLastCalledWith(signal);
    }
    expect(process.exit).not.toHaveBeenCalled();

    child.emit('exit', 7);
    expect(process.exit).toHaveBeenCalledExactlyOnceWith(7);
  });
});
