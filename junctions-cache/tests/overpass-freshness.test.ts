// @vitest-environment node
// Tests for the osm3s data-timestamp src/overpass.ts records off each local answer.

import { describe, test, expect, vi, beforeEach } from 'vitest';
import { runOverpassQuery } from '../src/overpass.js';
import { _resetFreshness, getFreshness } from '../src/overpass-freshness.js';
import {
    QUERY,
    okJson,
    usePublic,
    installFetch,
    installFetchLifecycle,
} from './helpers/overpass-fetch.js';

// Mock log so test runs don't spew structured log lines to stdout.
vi.mock('../src/log.js', () => ({ log: vi.fn(), getRecentLogs: vi.fn() }));

installFetchLifecycle();

// ── osm3s data-freshness recording ──────────────────────────────
//
// wander-overpass polls hourly for Geofabrik's daily diffs; the classic failure is the
// updater wedging while the instance keeps serving, so data rots invisibly.
// Every answer carries osm3s.timestamp_osm_base, and recording it off the
// queries we already make makes that observable on /health. Local answers only:
// a fallback answer's timestamp describes overpass-api.de, not our instance.

describe('osm3s freshness recording', () => {
    beforeEach(() => {
        _resetFreshness();
    });

    async function query(opts: Parameters<typeof installFetch>[0]) {
        installFetch(opts);
        const p = runOverpassQuery(QUERY);
        await vi.runAllTimersAsync();
        return p;
    }

    test('records timestamp_osm_base from a local answer', async () => {
        vi.setSystemTime(new Date('2026-09-01T12:00:00Z'));
        await query({
            local: [okJson({
                version: 0.6,
                osm3s: { timestamp_osm_base: '2026-09-01T11:00:00Z' },
                elements: [],
            })],
        });

        const f = getFreshness();
        expect(f.dataTimestamp).toBe('2026-09-01T11:00:00Z');
        expect(f.dataAgeSec).toBe(3600);
        expect(f.observedAt).toBe('2026-09-01T12:00:00.000Z');
        expect(f.observedAgeSec).toBe(0);
    });

    // Only a cache miss reaches Overpass, so an exact time on the public /health
    // would say that one just happened.
    test('says when to the hour, not to the second', async () => {
        vi.setSystemTime(new Date('2026-09-01T12:47:31Z'));
        await query({ local: [okJson({ osm3s: { timestamp_osm_base: '2026-09-01T11:00:00Z' }, elements: [] })] });

        const f = getFreshness();
        expect(f.observedAt).toBe('2026-09-01T12:00:00.000Z');
        expect(f.observedAgeSec).toBe(47 * 60 + 31);
    });

    test('does NOT record a public-fallback answer — that timestamp is not ours', async () => {
        usePublic();
        await query({
            fallback: [okJson({
                osm3s: { timestamp_osm_base: '2026-09-01T11:00:00Z' },
                elements: [],
            })],
        });

        expect(getFreshness().dataTimestamp).toBeNull();
    });

    test('an answer with no osm3s header leaves the previous reading intact', async () => {
        vi.setSystemTime(new Date('2026-09-01T12:00:00Z'));
        await query({
            local: [
                okJson({ osm3s: { timestamp_osm_base: '2026-09-01T11:00:00Z' }, elements: [] }),
                okJson({ elements: [] }),                       // no header at all
                okJson({ osm3s: { timestamp_osm_base: 'not a date' }, elements: [] }),
            ],
        });
        await query({ local: [okJson({ elements: [] })] });
        await query({ local: [okJson({ osm3s: { timestamp_osm_base: 'not a date' }, elements: [] })] });

        // Unknown is no evidence about freshness — better a stale-but-true
        // reading with an old observedAt than a null that reads as "never asked".
        expect(getFreshness().dataTimestamp).toBe('2026-09-01T11:00:00Z');
    });

    test('a later local answer replaces the earlier reading', async () => {
        vi.setSystemTime(new Date('2026-09-01T12:00:00Z'));
        await query({ local: [okJson({ osm3s: { timestamp_osm_base: '2026-09-01T09:00:00Z' }, elements: [] })] });
        vi.setSystemTime(new Date('2026-09-01T13:00:00Z'));
        await query({ local: [okJson({ osm3s: { timestamp_osm_base: '2026-09-01T12:30:00Z' }, elements: [] })] });

        const f = getFreshness();
        expect(f.dataTimestamp).toBe('2026-09-01T12:30:00Z');
        expect(f.dataAgeSec).toBe(1800);
    });

    test('reports nulls before any local answer, not a fabricated zero age', () => {
        const f = getFreshness();
        expect(f).toEqual({
            dataTimestamp: null,
            dataAgeSec: null,
            observedAt: null,
            observedAgeSec: null,
        });
    });
});
