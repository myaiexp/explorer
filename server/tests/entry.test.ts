// The two files systemd executes: src/index.ts (wander-api.service) and
// src/check-storage.ts (wander-storage-check.service). Both load .env, which names
// the database with the real accounts, and open a pool as they are imported, so dotenv
// and createDb are mocked here and no import can reach a database.
import { afterEach, beforeEach, describe, expect, test, vi, type MockInstance } from 'vitest';

const mocks = vi.hoisted(() => ({
  createDb: vi.fn(),
  endClient: vi.fn(),
  checkStorage: vi.fn(),
  startProxyListener: vi.fn(),
  startLoopbackListener: vi.fn(),
  startBucketSweeper: vi.fn(),
}));

vi.mock('dotenv/config', () => ({}));
vi.mock('../src/db.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/db.js')>()),
  createDb: mocks.createDb,
}));
// inheritedSocketFd stays real, so the env systemd sets is what picks the branch.
vi.mock('../src/lib/listen.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/listen.js')>()),
  startProxyListener: mocks.startProxyListener,
  startLoopbackListener: mocks.startLoopbackListener,
}));
vi.mock('../src/middleware/rate-limit.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/middleware/rate-limit.js')>()),
  startBucketSweeper: mocks.startBucketSweeper,
}));
vi.mock('../src/lib/service-storage.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/service-storage.js')>()),
  checkStorage: mocks.checkStorage,
}));

const DATABASE_URL = 'postgresql://nobody@127.0.0.1:1/entry_test';
const fakeDb = { $client: { end: mocks.endClient } };

let log: MockInstance<typeof console.log>;
let error: MockInstance<typeof console.error>;

beforeEach(() => {
  // Each test runs the entry's top level again.
  vi.resetModules();
  vi.resetAllMocks();
  mocks.createDb.mockReturnValue(fakeDb);
  vi.stubEnv('DATABASE_URL', DATABASE_URL);
  log = vi.spyOn(console, 'log').mockImplementation(() => {});
  error = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('src/index.ts', () => {
  let exit: MockInstance<typeof process.exit>;

  beforeEach(() => {
    vi.stubEnv('PORT', undefined);
    vi.stubEnv('LISTEN_FDS', undefined);
    vi.stubEnv('LISTEN_PID', undefined);
    exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  });

  const start = () => import('../src/index.js');
  const inheritSocket = () => {
    vi.stubEnv('LISTEN_FDS', '1');
    vi.stubEnv('LISTEN_PID', String(process.pid));
  };
  const health = async (fetch: (req: Request) => Response | Promise<Response>) =>
    (await fetch(new Request('http://localhost/api/health'))).json();

  test('serves the app on the socket systemd passed, and not on TCP', async () => {
    inheritSocket();
    await start();

    expect(mocks.startLoopbackListener).not.toHaveBeenCalled();
    expect(mocks.startProxyListener).toHaveBeenCalledOnce();
    const [fetch, listen] = mocks.startProxyListener.mock.calls[0]!;
    expect(listen).toEqual({ fd: 3 });
    expect(await health(fetch)).toEqual({ status: 'ok' });
  });

  test('exits 1 when the inherited socket is refused, and only then', async () => {
    inheritSocket();
    await start();
    const [, , hooks] = mocks.startProxyListener.mock.calls[0]!;

    hooks.onReady();
    expect(exit).not.toHaveBeenCalled();

    hooks.onRefuse();
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('wander-api.socket'));
  });

  test('serves the app on loopback port 3700 when systemd passed no socket', async () => {
    await start();

    expect(mocks.startProxyListener).not.toHaveBeenCalled();
    expect(mocks.startLoopbackListener).toHaveBeenCalledOnce();
    const [fetch, port] = mocks.startLoopbackListener.mock.calls[0]!;
    expect(port).toBe(3700);
    expect(await health(fetch)).toEqual({ status: 'ok' });
  });

  test('PORT overrides the loopback port', async () => {
    vi.stubEnv('PORT', '4801');
    await start();

    expect(mocks.startLoopbackListener.mock.calls[0]![1]).toBe(4801);
  });

  test('opens DATABASE_URL and starts the rate-limit bucket sweeper', async () => {
    await start();

    expect(mocks.createDb).toHaveBeenCalledExactlyOnceWith(DATABASE_URL);
    expect(mocks.startBucketSweeper).toHaveBeenCalledOnce();
  });
});

describe('src/check-storage.ts', () => {
  let exitCodeBefore: typeof process.exitCode;

  beforeEach(() => {
    exitCodeBefore = process.exitCode;
    process.exitCode = undefined;
  });
  // Left at 1, it would fail the whole vitest run.
  afterEach(() => {
    process.exitCode = exitCodeBefore;
  });

  const run = () => import('../src/check-storage.js');

  test('sets exit code 1 and prints to stderr when the check fails', async () => {
    mocks.checkStorage.mockResolvedValue({ ok: false, message: 'nearly full' });
    await run();

    expect(process.exitCode).toBe(1);
    expect(error).toHaveBeenCalledExactlyOnceWith('nearly full');
    expect(mocks.checkStorage).toHaveBeenCalledExactlyOnceWith(fakeDb);
    expect(mocks.endClient).toHaveBeenCalledOnce();
  });

  test('leaves the exit code alone when the check passes', async () => {
    mocks.checkStorage.mockResolvedValue({ ok: true, message: 'fine' });
    await run();

    expect(process.exitCode).toBeUndefined();
    expect(log).toHaveBeenCalledExactlyOnceWith('fine');
    expect(mocks.endClient).toHaveBeenCalledOnce();
  });

  test('fails and still closes the client when the check itself throws', async () => {
    mocks.checkStorage.mockRejectedValue(new Error('connection refused'));

    await expect(run()).rejects.toThrow('connection refused');
    expect(mocks.endClient).toHaveBeenCalledOnce();
  });
});
