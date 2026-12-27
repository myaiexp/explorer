// @vitest-environment node
// Tests for junctions-cache/src/rate-limit.ts, driving ipRateLimit on a throwaway
// Hono route the way routes/junctions.ts, routes/pools.ts, and routes/meta.ts mount it.
// The client IP is supplied via X-Forwarded-For behind a simulated trusted proxy.

import { describe, test, expect, vi, afterEach } from 'vitest';
import { Hono } from 'hono';
import { ipRateLimit } from '../src/rate-limit.js';
import { spendBudget } from './helpers/isolated-app.js';

// nginx on loopback — required for XFF to be trusted.
const PROXY_ENV = { incoming: { socket: { remoteAddress: '127.0.0.1' } } };

function appWith(limit: number, windowMs?: number) {
    const app = new Hono();
    app.get('/x', ipRateLimit(limit, windowMs), c => c.text('ok'));
    return app;
}

function reqFrom(app: Hono, ip: string) {
    return app.request('/x', { headers: { 'x-forwarded-for': ip } }, PROXY_ENV);
}

afterEach(() => {
    vi.useRealTimers();
});

describe('ipRateLimit', () => {
    test('allows up to `limit` requests then 429s with a Retry-After header', async () => {
        const app = appWith(3);
        await spendBudget(3, () => reqFrom(app, '1.2.3.4'), 200);
        const blocked = await reqFrom(app, '1.2.3.4');
        expect(blocked.status).toBe(429);
        expect(blocked.headers.get('Retry-After')).toBeTruthy();
        expect(await blocked.json()).toEqual({ error: 'Rate limit exceeded' });
    });

    test('the hard cap evicts idle buckets and refuses a new key when none are idle', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(0);
        const app = new Hono();
        app.get('/x', ipRateLimit(1, 60_000, 3), c => c.text('ok'));
        expect((await reqFrom(app, '1.1.1.1')).status).toBe(200);
        expect((await reqFrom(app, '1.1.1.2')).status).toBe(200);
        expect((await reqFrom(app, '1.1.1.3')).status).toBe(200);
        expect((await reqFrom(app, '1.1.1.4')).status).toBe(429);
        vi.setSystemTime(120_000);
        expect((await reqFrom(app, '1.1.1.4')).status).toBe(200);
    });

    test('budgets are per-IP — one client exhausting its bucket does not block another', async () => {
        const app = appWith(1);
        expect((await reqFrom(app, '10.0.0.1')).status).toBe(200);
        expect((await reqFrom(app, '10.0.0.1')).status).toBe(429); // 10.0.0.1 exhausted
        expect((await reqFrom(app, '10.0.0.2')).status).toBe(200); // 10.0.0.2 untouched
    });

    test('reads only the last X-Forwarded-For hop as the key', async () => {
        const app = appWith(1);
        // nginx appends $remote_addr as the last hop; leftmost hops are client-supplied.
        const h = { 'x-forwarded-for': '203.0.113.7, 10.0.0.1, 10.0.0.2' };
        expect((await app.request('/x', { headers: h }, PROXY_ENV)).status).toBe(200);
        expect((await app.request('/x', { headers: h }, PROXY_ENV)).status).toBe(429);
        // Same last hop, different spoofed first hop — still the exhausted bucket.
        const sameLast = { 'x-forwarded-for': '198.51.100.7, 10.0.0.2' };
        expect((await app.request('/x', { headers: sameLast }, PROXY_ENV)).status).toBe(429);
        // A different last hop is a distinct client.
        const h2 = { 'x-forwarded-for': '203.0.113.7, 10.0.0.1, 10.0.0.3' };
        expect((await app.request('/x', { headers: h2 }, PROXY_ENV)).status).toBe(200);
    });

    test('prefers X-Real-IP over a spoofable XFF first hop', async () => {
        const app = appWith(1);
        const h = {
            'x-real-ip': '203.0.113.9',
            'x-forwarded-for': '198.51.100.7, 10.0.0.1',
        };
        expect((await app.request('/x', { headers: h }, PROXY_ENV)).status).toBe(200);
        expect((await app.request('/x', { headers: h }, PROXY_ENV)).status).toBe(429);
        // Same X-Real-IP, different XFF — still the exhausted bucket.
        const sameReal = {
            'x-real-ip': '203.0.113.9',
            'x-forwarded-for': '1.1.1.1, 2.2.2.2',
        };
        expect((await app.request('/x', { headers: sameReal }, PROXY_ENV)).status).toBe(429);
        expect(
            (await app.request('/x', { headers: { 'x-real-ip': '203.0.113.10' } }, PROXY_ENV)).status
        ).toBe(200);
    });

    test('ignores X-Forwarded-For from an untrusted peer', async () => {
        const app = appWith(1);
        const untrusted = { incoming: { socket: { remoteAddress: '203.0.113.9' } } };
        // Rotating XFF must not mint a fresh bucket — key is the peer.
        expect(
            (await app.request('/x', { headers: { 'x-forwarded-for': '1.1.1.1' } }, untrusted)).status
        ).toBe(200);
        expect(
            (await app.request('/x', { headers: { 'x-forwarded-for': '2.2.2.2' } }, untrusted)).status
        ).toBe(429);
    });

    test.each(['x-real-ip', 'x-forwarded-for'])('a %s that is no address is ignored, not used as a key', async (header) => {
        const app = appWith(1);
        const from = (value: string) => app.request('/x', { headers: { [header]: value } }, PROXY_ENV);
        // Each junk value would otherwise have a budget of its own; they share the proxy's.
        expect((await from('junk-one')).status).toBe(200);
        expect((await from('junk-two')).status).toBe(429);
        expect((await from('1'.repeat(46))).status).toBe(429);
    });

    test('TRUSTED_PROXIES override honours XFF from a non-loopback proxy', async () => {
        const prev = process.env.TRUSTED_PROXIES;
        process.env.TRUSTED_PROXIES = '100.117.202.73';
        try {
            const app = appWith(1);
            const vps = { incoming: { socket: { remoteAddress: '100.117.202.73' } } };
            expect(
                (await app.request('/x', { headers: { 'x-forwarded-for': '203.0.113.10' } }, vps)).status
            ).toBe(200);
            expect(
                (await app.request('/x', { headers: { 'x-forwarded-for': '203.0.113.10' } }, vps)).status
            ).toBe(429);
            // A different client hop behind the same VPS proxy is independent.
            expect(
                (await app.request('/x', { headers: { 'x-forwarded-for': '203.0.113.11' } }, vps)).status
            ).toBe(200);
        } finally {
            if (prev === undefined) delete process.env.TRUSTED_PROXIES;
            else process.env.TRUSTED_PROXIES = prev;
        }
    });

    test('IPv6 clients in one /64 share a bucket; another prefix and mapped IPv4 do not', async () => {
        const app = appWith(1);
        expect((await reqFrom(app, '2001:db8:0:1::1')).status).toBe(200);
        expect((await reqFrom(app, '2001:0db8:0000:0001:ffff::2')).status).toBe(429);
        expect((await reqFrom(app, '2001:db8:0:2::1')).status).toBe(200);
        expect((await reqFrom(app, '::ffff:203.0.113.9')).status).toBe(200);
        expect((await reqFrom(app, '::ffff:cb00:7109')).status).toBe(200);
        expect((await reqFrom(app, '::ffff:cb00:710a')).status).toBe(200);
    });

    test('an unparseable IPv6 value keeps its whole string as the key', async () => {
        const app = appWith(1);
        expect((await reqFrom(app, '1:2:3:4:5:6:7:8:9::a')).status).toBe(200);
        expect((await reqFrom(app, '1:2:3:4:5:6:7:8:9::a')).status).toBe(429);
        expect((await reqFrom(app, '1:2:3:4:5:6:7:8:9::b')).status).toBe(200);
    });

    test('tokens refill over the window — a blocked client recovers after one full window', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(0);
        const app = appWith(2, 60_000);

        expect((await reqFrom(app, '9.9.9.9')).status).toBe(200); // 2 -> 1
        expect((await reqFrom(app, '9.9.9.9')).status).toBe(200); // 1 -> 0
        expect((await reqFrom(app, '9.9.9.9')).status).toBe(429); // empty

        vi.advanceTimersByTime(60_000); // a full window refills the bucket to the cap
        expect((await reqFrom(app, '9.9.9.9')).status).toBe(200);
    });
});

describe('one IPv6 /48 stepping through its /64s', () => {
    const inNetwork = (i: number) => `2001:db8:1:${i.toString(16)}::1`;

    function cappedApp(limit: number, maxBuckets?: number) {
        const app = new Hono();
        app.get('/x', ipRateLimit(limit, 60_000, maxBuckets), c => c.text('ok'));
        return app;
    }

    test('cannot fill the bucket map and lock out an unrelated client', async () => {
        const app = cappedApp(60, 100);
        for (let i = 0; i < 200; i++) await reqFrom(app, inNetwork(i));
        expect((await reqFrom(app, '203.0.113.7')).status).toBe(200);
    });

    test('gets 64 own budgets, then one shared by every further /64', async () => {
        vi.useFakeTimers();
        const app = cappedApp(2);
        await spendBudget(64, i => reqFrom(app, inNetwork(i)), 200);
        expect((await reqFrom(app, inNetwork(64))).status).toBe(200);
        expect((await reqFrom(app, inNetwork(65))).status).toBe(200);
        const refused = await reqFrom(app, inNetwork(66));
        expect(refused.status).toBe(429);
        expect(refused.headers.get('Retry-After')).toBe('30');
        // A /64 that already has its own budget keeps it, and another /48 is unaffected.
        expect((await reqFrom(app, inNetwork(0))).status).toBe(200);
        expect((await reqFrom(app, '2001:db8:2:1::1')).status).toBe(200);
    });

    test('gets own budgets again once its earlier /64s are idle, though the map is not full', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(0);
        const app = cappedApp(1);
        await spendBudget(65, i => reqFrom(app, inNetwork(i)), 200);
        expect((await reqFrom(app, inNetwork(65))).status).toBe(429);
        vi.setSystemTime(120_000);
        expect((await reqFrom(app, inNetwork(66))).status).toBe(200);
        expect((await reqFrom(app, inNetwork(67))).status).toBe(200);
    });

    test('an idle bucket is evicted even when an older one is still in use', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(0);
        const app = cappedApp(5, 2);
        await reqFrom(app, '1.1.1.1');
        await reqFrom(app, '1.1.1.2');
        vi.setSystemTime(60_000);
        await reqFrom(app, '1.1.1.1');
        vi.setSystemTime(120_000);
        expect((await reqFrom(app, '1.1.1.3')).status).toBe(200);
    });
});
