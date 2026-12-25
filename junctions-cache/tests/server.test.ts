// @vitest-environment node
// Integration tests for the junctions-cache HTTP routes (src/routes/meta.ts +
// junctions.ts), driven through createApp() in src/app.ts.
// Covers /health and the /junctions request validation: bbox
// parsing/range/area caps, start-anchored coord/maxKm caps, partial-param
// handling, Overpass-error → 502. /logs is in logs-route.test.ts.
// Partial anchor params (some-but-not-all of
// startLat/startLng/maxKm) now 400 instead of silently falling through to bbox.
//
// createApp() is a pure factory (bootstrap lives in index.ts), so tests import
// it directly and drive `app.fetch` — no serve() mock, no port bind. Exhaustive
// query-parameter parsing lives in parse-request.test.ts; this file still hits
// the 400s through the route so the wiring cannot drift.
//
// Boundaries mocked: the Overpass fetcher (network), and log.js (so /logs can
// assert what getRecentLogs receives and so runs don't spew structured lines).

import { describe, test, expect, vi } from 'vitest';
import { cacheOutcomes, installIsolatedLifecycle } from './helpers/isolated-app.js';
import { get, loadServer } from './helpers/meta-routes.js';

vi.mock('../src/overpass.js', () => ({ fetchJunctionsFromOverpass: vi.fn() }));
vi.mock('../src/log.js', () => ({ log: vi.fn(), getRecentLogs: vi.fn() }));

// Fake timers keep the cache's debounced save from ever firing (no real fs
// write, no dangling handle). The lifecycle also drops LOGS_TOKEN so a /logs
// test cannot reopen the gate for the next file.
installIsolatedLifecycle({ fakeTimers: true });

// A small, in-range, well-under-area-cap bbox used wherever a VALID bbox is just
// a precondition (every request — including anchored mode — requires one).
const OK_BBOX = '60,24,60.5,24.5';

// ── GET /health ──────────────────────────────────────────────────────────────

describe('GET /health', () => {
    test('returns 200 with ok:true', async () => {
        const { fetch } = await loadServer();
        const { status, body } = await get(fetch, '/health');
        expect(status).toBe(200);
        expect(body.ok).toBe(true);
    });

    // /health is public. A field that moves only when a lookup missed would tell
    // a caller whether someone else had already looked up walks from that start.
    test('reads the same after a miss as before it, within the hour', async () => {
        const { fetch, fetchMock, freshness } = await loadServer();
        fetchMock.mockImplementation(async () => {
            freshness.recordLocalDataTimestamp({ timestamp_osm_base: '2026-09-01T11:00:00Z' });
            return [{ lat: 60.2, lng: 24.2 }];
        });
        vi.setSystemTime(new Date('2026-09-01T12:10:00Z'));
        await get(fetch, '/junctions?bbox=61,25,61.1,25.1');
        vi.setSystemTime(new Date('2026-09-01T12:40:00Z'));
        const before = await get(fetch, '/health');
        await get(fetch, `/junctions?bbox=${OK_BBOX}`);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect((await get(fetch, '/health')).body).toEqual(before.body);
    });

    // A wedged Geofabrik updater or a stuck fallback latch are both
    // invisible without this — queries keep succeeding either way.
    test('reports the Overpass target and data freshness', async () => {
        const { fetch, freshness, target } = await loadServer();
        vi.setSystemTime(new Date('2026-09-01T12:00:00Z'));
        freshness.recordLocalDataTimestamp({ timestamp_osm_base: '2026-09-01T11:00:00Z' });
        expect(target.isLocalDown()).toBe(false);

        const { body } = await get(fetch, '/health');
        expect(body.overpass).toEqual({
            local: true,
            dataTimestamp: '2026-09-01T11:00:00Z',
            dataAgeSec: 3600,
            observedAt: '2026-09-01T12:00:00.000Z',
            observedAgeSec: 0,
        });
    });

    test('reports local:false while the fallback latch is live', async () => {
        const { fetch, target } = await loadServer();
        target.markLocalDown();

        const { body } = await get(fetch, '/health');
        expect(body.overpass.local).toBe(false);
        // Never asked local yet ⇒ nulls, not a fabricated fresh reading.
        expect(body.overpass.dataTimestamp).toBeNull();
        expect(body.overpass.dataAgeSec).toBeNull();
    });
});

// ── GET /junctions — bbox required + exclude + bbox parsing/range/area ─────────

describe('GET /junctions — bbox guard, exclude, parsing', () => {
    test('missing bbox → 400 "missing bbox"', async () => {
        const { fetch } = await loadServer();
        const { status, body } = await get(fetch, '/junctions');
        expect(status).toBe(400);
        expect(body.error).toBe('missing bbox');
    });

    // Start/radius on the query string land in nginx access
    // logs, so GET refuses them even when bbox is also missing. POST-without-
    // bbox is the "missing bbox" case (post-junctions.test.ts).
    test('start params on the query string → 400 pointing at the POST body', async () => {
        const { fetch, fetchMock } = await loadServer();
        const { status, body } = await get(fetch, '/junctions?startLat=60.2&startLng=24.2&maxKm=10');
        expect(status).toBe(400);
        expect(body.error).toMatch(/POST body/);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    test('exclude other than default|winter → 400', async () => {
        const { fetch } = await loadServer();
        const { status, body } = await get(fetch, `/junctions?bbox=${OK_BBOX}&exclude=bogus`);
        expect(status).toBe(400);
        expect(body.error).toMatch(/exclude must be/);
    });

    test('bbox with wrong component count → 400 "bbox must be …"', async () => {
        const { fetch } = await loadServer();
        const { status, body } = await get(fetch, '/junctions?bbox=60,24,60.5');
        expect(status).toBe(400);
        expect(body.error).toMatch(/bbox must be/);
    });

    test('bbox with non-numeric components → 400 "bbox must be …"', async () => {
        const { fetch } = await loadServer();
        const { status, body } = await get(fetch, '/junctions?bbox=a,b,c,d');
        expect(status).toBe(400);
        expect(body.error).toMatch(/bbox must be/);
    });

    test('bbox out of range (maxLat > 90) → 400 "out of range or inverted"', async () => {
        const { fetch } = await loadServer();
        const { status, body } = await get(fetch, '/junctions?bbox=0,0,91,1');
        expect(status).toBe(400);
        expect(body.error).toMatch(/out of range or inverted/);
    });

    test('inverted bbox (minLat ≥ maxLat) → 400 "out of range or inverted"', async () => {
        const { fetch } = await loadServer();
        const { status, body } = await get(fetch, '/junctions?bbox=61,24,60,25');
        expect(status).toBe(400);
        expect(body.error).toMatch(/out of range or inverted/);
    });

    test('bbox area above the cap → 400 "bbox too large"', async () => {
        const { fetch } = await loadServer();
        // 3°×3° = 9 deg² > MAX_AREA_DEG2 (4)
        const { status, body } = await get(fetch, '/junctions?bbox=0,0,3,3');
        expect(status).toBe(400);
        expect(body.error).toBe('bbox too large');
    });

    // Boundary that pins the comparator: the cap is `area > 4` (strict), so an
    // area of EXACTLY 4 must pass through to the lookup, not be rejected.
    test('bbox area exactly at the cap (4 deg²) is accepted, not "too large"', async () => {
        const { fetch, fetchMock } = await loadServer();
        fetchMock.mockResolvedValue([{ lat: 61, lng: 25 }]);
        // 2°×2° = 4 deg², all coords in range
        const { status, body } = await get(fetch, '/junctions?bbox=60,24,62,26');
        expect(status).toBe(200);
        expect(body.count).toBe(1);
    });
});

// ── GET /junctions — legacy bbox mode lookup (miss/hit) + Overpass error ───────

describe('GET /junctions — legacy bbox lookup', () => {
    test('cache miss fetches Overpass and returns the legacy shape (no total)', async () => {
        const { fetch, fetchMock } = await loadServer();
        fetchMock.mockResolvedValue([{ lat: 60.2, lng: 24.2 }]);
        const { status, body } = await get(fetch, `/junctions?bbox=${OK_BBOX}`);
        expect(status).toBe(200);
        expect(body.count).toBe(1);
        expect(body.junctions).toEqual([{ lat: 60.2, lng: 24.2 }]);
        expect(body.total).toBeUndefined(); // legacy mode carries no `total`
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    test('second identical request is served from cache — no second fetch', async () => {
        const { fetch, fetchMock } = await loadServer();
        fetchMock.mockResolvedValue([{ lat: 60.2, lng: 24.2 }]);
        await get(fetch, `/junctions?bbox=${OK_BBOX}`);              // miss
        const { status, body } = await get(fetch, `/junctions?bbox=${OK_BBOX}`); // hit
        expect(status).toBe(200);
        expect(body.count).toBe(1);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    test('a concurrent waiter joins the fetch in flight', async () => {
        const { fetch, fetchMock, logMock } = await loadServer();
        let resolveFetch: (v: { lat: number; lng: number }[]) => void = () => {};
        fetchMock.mockReturnValue(new Promise(r => { resolveFetch = r; }));

        const p1 = get(fetch, `/junctions?bbox=${OK_BBOX}`);
        const p2 = get(fetch, `/junctions?bbox=${OK_BBOX}`);
        expect(fetchMock).toHaveBeenCalledTimes(1);

        resolveFetch([{ lat: 60.2, lng: 24.2 }]);
        const [r1, r2] = await Promise.all([p1, p2]);

        expect(r1.status).toBe(200);
        expect(r2.status).toBe(200);
        expect(cacheOutcomes(logMock).sort()).toEqual(['coalesced', 'miss']);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    test('Overpass failure → 502 with the busy message', async () => {
        const { fetch, fetchMock } = await loadServer();
        fetchMock.mockRejectedValue(new Error('overpass exhausted'));
        const { status, body } = await get(fetch, `/junctions?bbox=${OK_BBOX}`);
        expect(status).toBe(502);
        expect(body.error).toBe('POI search is busy. Please try again.');
    });
});

// ── GET /junctions — query-string anchors refused ──────────────
// startLat/startLng/maxKm on the request line land in nginx access logs at full
// JS precision (often home). GET is bbox-only; anchored lookups go through POST.
// Validation of the values themselves is POST-only (post-junctions.test.ts).

describe('GET /junctions — query-string anchors refused', () => {
    test('bbox + start query params → 400 POST body, no Overpass call', async () => {
        const { fetch, fetchMock } = await loadServer();
        fetchMock.mockResolvedValue([{ lat: 60.2, lng: 24.2 }]);
        const { status, body } = await get(
            fetch,
            `/junctions?bbox=${OK_BBOX}&startLat=60.2&startLng=24.2&maxKm=10`,
        );
        expect(status).toBe(400);
        expect(body.error).toMatch(/POST body/);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    test('a partial start query (only startLat) is refused the same way', async () => {
        const { fetch, fetchMock } = await loadServer();
        const { status, body } = await get(fetch, `/junctions?bbox=${OK_BBOX}&startLat=60.2`);
        expect(status).toBe(400);
        expect(body.error).toMatch(/POST body/);
        expect(fetchMock).not.toHaveBeenCalled();
    });
});

// ── Per-IP rate limiting is wired onto the routes ─────────────────────────────
// The token-bucket logic itself is unit-tested in rate-limit.test.ts; here we
// only prove the middleware is actually attached to the live routes. All requests
// from a captured app.fetch share one bucket (no X-Forwarded-For ⇒ key "unknown"),
// so exhausting the /junctions budget (60/min) yields a 429 on the 61st call.
// The /logs limit is in logs-route.test.ts, the POST routes' in their own suites.

describe('per-IP rate limiting', () => {
    test('/junctions 429s once the per-IP budget is exhausted (cache hits still count)', async () => {
        const { fetch, fetchMock } = await loadServer();
        fetchMock.mockResolvedValue([{ lat: 60.2, lng: 24.2 }]); // first call misses, rest hit cache
        const statuses: number[] = [];
        for (let i = 0; i < 61; i++) {
            statuses.push((await get(fetch, `/junctions?bbox=${OK_BBOX}`)).status);
        }
        expect(statuses.slice(0, 60).every(s => s === 200)).toBe(true); // budget = 60
        expect(statuses[60]).toBe(429);                                  // 61st blocked
        expect(fetchMock).toHaveBeenCalledTimes(1);                      // only the first miss fetched
    });

    // Date is frozen by the fake timers, so a slow run cannot earn a token back.
    test('/health 429s on the 121st request in a minute', async () => {
        const { fetch } = await loadServer();
        const statuses: number[] = [];
        for (let i = 0; i < 121; i++) statuses.push((await get(fetch, '/health')).status);
        expect(statuses).toEqual([...Array(120).fill(200), 429]);
    });
});
