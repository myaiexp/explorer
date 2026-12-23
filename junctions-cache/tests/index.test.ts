// @vitest-environment node
// Process entry (src/index.ts, systemd's ExecStart): what is true at the moment
// serve() is called. Loading late is worse than a cold start — the next save
// writes the whole in-memory store over the snapshot that was never read.

import { describe, test, expect, vi, type Mock } from 'vitest';
import { writeFileSync } from 'node:fs';
import {
    installIsolatedLifecycle,
    resetCacheModules,
    tmpCacheFile,
    type AppFetch,
} from './helpers/isolated-app.js';

vi.mock('@hono/node-server', () => ({ serve: vi.fn() }));
vi.mock('../src/log.js', () => ({ log: vi.fn(), getRecentLogs: vi.fn() }));

type ServeOptions = { fetch: AppFetch; port: number; hostname: string };

installIsolatedLifecycle();

// Imports the entry over a one-entry snapshot. /health is requested from inside
// serve(): asking after the import resolves would also pass if the load came
// after serve(), because the import waits for index.ts's top-level awaits.
async function start(env: { HOST?: string; PORT?: string } = {}) {
    const file = tmpCacheFile();
    writeFileSync(file, JSON.stringify({
        '60.0000,24.0000,61.0000,25.0000|default': {
            junctions: [{ lat: 60.5, lng: 24.5 }],
            cachedAt: Date.now(),
        },
    }));
    delete process.env.HOST;
    delete process.env.PORT;
    Object.assign(process.env, env);

    return resetCacheModules(file, async () => {
        const { serve } = await import('@hono/node-server');
        let health: Promise<Response> | undefined;
        const serveMock = serve as unknown as Mock;
        serveMock.mockImplementation((options: ServeOptions) => {
            health = options.fetch(new Request('http://localhost/health'));
        });
        await import('../src/index.js');
        expect(serveMock).toHaveBeenCalledOnce();
        const { port, hostname } = serveMock.mock.calls[0]![0] as ServeOptions;
        return { port, hostname, health: await (await health!).json() };
    });
}

describe('process entry', () => {
    test('the snapshot is already loaded when serve() is called', async () => {
        const { health } = await start();
        expect(health).toMatchObject({ ok: true, cacheEntries: 1 });
    });

    test('binds loopback on 5001 unless told otherwise', async () => {
        expect(await start()).toMatchObject({ hostname: '127.0.0.1', port: 5001 });
    });

    test('HOST and PORT override the bind address', async () => {
        expect(await start({ HOST: '0.0.0.0', PORT: '6001' }))
            .toMatchObject({ hostname: '0.0.0.0', port: 6001 });
    });
});
