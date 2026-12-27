// @vitest-environment node
// Unit tests for junctions-cache/src/lib/parse-request.ts — the bbox/exclude
// scope both verbs parse (range/area caps, presets) and the JSON body's optional
// anchor (all-or-nothing, start coord/maxKm caps, numbers or strings). The HTTP
// suite in server.test.ts / post-junctions.test.ts still proves they are wired;
// this file pins the parser in isolation.

import { describe, test, expect } from 'vitest';
import { parseJunctionsBody, parseScope, MAX_AREA_DEG2, MAX_RADIUS_KM } from '../src/lib/parse-request.js';

const OK_BBOX = '60,24,60.5,24.5';

function q(over: Record<string, unknown> = {}) {
    return parseScope({ bbox: OK_BBOX, ...over });
}

function body(over: Record<string, unknown> = {}) {
    return parseJunctionsBody({ bbox: OK_BBOX, ...over });
}

describe('bbox required + exclude + parsing', () => {
    test('missing bbox → missing bbox', () => {
        expect(parseScope({})).toEqual({ ok: false, error: 'missing bbox' });
    });

    test('empty bbox → missing bbox', () => {
        expect(parseScope({ bbox: '' })).toEqual({ ok: false, error: 'missing bbox' });
    });

    test('start params present but no bbox → still missing bbox', () => {
        const r = parseJunctionsBody({ startLat: 60.2, startLng: 24.2, maxKm: 10 });
        expect(r).toEqual({ ok: false, error: 'missing bbox' });
    });

    test('exclude other than default|winter → error', () => {
        const r = q({ exclude: 'bogus' });
        expect(r.ok).toBe(false);
        if (r.ok) return;
        expect(r.error).toMatch(/exclude must be/);
    });

    test('absent exclude defaults to "default"', () => {
        const r = q();
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        expect(r.scope.exclude).toBe('default');
    });

    test('exclude=winter is accepted', () => {
        const r = q({ exclude: 'winter' });
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        expect(r.scope.exclude).toBe('winter');
    });

    test('bbox with wrong component count → bbox must be …', () => {
        const r = parseScope({ bbox: '60,24,60.5' });
        expect(r.ok).toBe(false);
        if (r.ok) return;
        expect(r.error).toMatch(/bbox must be/);
    });

    test('bbox with non-numeric components → bbox must be …', () => {
        const r = parseScope({ bbox: 'a,b,c,d' });
        expect(r.ok).toBe(false);
        if (r.ok) return;
        expect(r.error).toMatch(/bbox must be/);
    });

    test('a bbox component with trailing junk or left blank is rejected, not truncated', () => {
        for (const bbox of ['60,24,60.5,24.5abc', '60,24,60.5,', '60,,60.5,24.5']) {
            expect(parseScope({ bbox })).toEqual({
                ok: false, error: 'bbox must be minLat,minLng,maxLat,maxLng',
            });
        }
    });

    test('a bbox that is not a string counts as missing', () => {
        for (const bbox of [null, 60, { min: 60 }, [60, 24, 60.5, 24.5]]) {
            expect(parseScope({ bbox })).toEqual({ ok: false, error: 'missing bbox' });
        }
    });

    test('null or empty exclude is the default preset; any other non-preset is an error', () => {
        for (const exclude of [null, '']) {
            const r = q({ exclude });
            expect(r.ok && r.scope.exclude).toBe('default');
        }
        for (const exclude of [5, true, { preset: 'winter' }]) {
            expect(q({ exclude })).toEqual({
                ok: false, error: 'exclude must be "default" or "winter"',
            });
        }
    });

    test('bbox out of range (maxLat > 90) → out of range or inverted', () => {
        const r = parseScope({ bbox: '0,0,91,1' });
        expect(r.ok).toBe(false);
        if (r.ok) return;
        expect(r.error).toMatch(/out of range or inverted/);
    });

    test('inverted bbox (minLat ≥ maxLat) → out of range or inverted', () => {
        const r = parseScope({ bbox: '61,24,60,25' });
        expect(r.ok).toBe(false);
        if (r.ok) return;
        expect(r.error).toMatch(/out of range or inverted/);
    });

    test.each([
        ['south of -90', '-91,24,-90,25'],
        ['west of -180', '60,-181,61,-180'],
        ['east of 180', '60,180,61,181'],
        ['no height', '60,24,60,25'],
        ['no width', '60,24,61,24'],
    ])('bbox %s → out of range or inverted', (_name, bbox) => {
        expect(parseScope({ bbox })).toEqual({ ok: false, error: 'bbox out of range or inverted' });
    });

    test('bbox area above the cap → bbox too large', () => {
        // 3°×3° = 9 deg² > MAX_AREA_DEG2 (4)
        const r = parseScope({ bbox: '0,0,3,3' });
        expect(r).toEqual({ ok: false, error: 'bbox too large' });
    });

    // The edges can be a walker's start plus a computable pad.
    test('the logged bbox is rounded to 3 decimals, the parsed one is not', () => {
        const r = parseScope({ bbox: '60.16123,24.92345,60.24234,25.08456' });
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        expect(r.scope.bboxLog).toBe('60.161,24.923,60.242,25.085');
        expect(r.scope.bbox.minLat).toBe(60.16123);
    });

    test('bbox area exactly at the cap is accepted, not "too large"', () => {
        // 2°×2° = 4 deg²
        const r = parseScope({ bbox: '60,24,62,26' });
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        expect(r.scope.bbox).toEqual({ minLat: 60, minLng: 24, maxLat: 62, maxLng: 26 });
        expect(r.scope.bboxLog).toBe('60.000,24.000,62.000,26.000');
    });

    test('MAX_AREA_DEG2 is 4 (the comparator the area cap uses)', () => {
        expect(MAX_AREA_DEG2).toBe(4);
    });
});

describe('start-anchored validation', () => {
    const anchored = (over: Record<string, unknown>) =>
        body({ startLat: 60.2, startLng: 24.2, maxKm: 10, ...over });

    test('full set parses to an anchor', () => {
        const r = anchored({});
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        expect(r.anchor).toEqual({ startLat: 60.2, startLng: 24.2, maxKm: 10 });
    });

    test('numeric strings parse to the same anchor as numbers', () => {
        const r = anchored({ startLat: '60.2', startLng: '24.2', maxKm: '10' });
        expect(r.ok && r.anchor).toEqual({ startLat: 60.2, startLng: 24.2, maxKm: 10 });
    });

    test('a supplied value that is not a number → invalid startLat/startLng/maxKm', () => {
        for (const bad of ['abc', '60abc', ' ', true, { deg: 60 }, [60]]) {
            expect(anchored({ startLat: bad })).toEqual({
                ok: false, error: 'invalid startLat/startLng/maxKm',
            });
        }
    });

    test('startLat out of range (> 90) → startLat/startLng out of range', () => {
        const r = anchored({ startLat: 91 });
        expect(r.ok).toBe(false);
        if (r.ok) return;
        expect(r.error).toMatch(/startLat\/startLng out of range/);
    });

    test('startLng out of range (> 180) → startLat/startLng out of range', () => {
        const r = anchored({ startLng: 181 });
        expect(r.ok).toBe(false);
        if (r.ok) return;
        expect(r.error).toMatch(/startLat\/startLng out of range/);
    });

    test.each([{ startLat: -91 }, { startLng: -181 }])('%o, past the lower limit → out of range', (over) => {
        expect(anchored(over)).toEqual({ ok: false, error: 'startLat/startLng out of range' });
    });

    test('maxKm = 0 → 400 (lower bound is exclusive)', () => {
        const r = anchored({ maxKm: 0 });
        expect(r.ok).toBe(false);
        if (r.ok) return;
        expect(r.error).toMatch(/maxKm must be in/);
    });

    test('maxKm = MAX_RADIUS_KM (boundary) is accepted', () => {
        const r = anchored({ maxKm: MAX_RADIUS_KM });
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        expect(r.anchor?.maxKm).toBe(MAX_RADIUS_KM);
    });

    test('maxKm just over the cap is rejected', () => {
        const r = anchored({ maxKm: MAX_RADIUS_KM + 0.001 });
        expect(r.ok).toBe(false);
        if (r.ok) return;
        expect(r.error).toMatch(/maxKm must be in/);
    });

    test('MAX_RADIUS_KM is 50', () => {
        expect(MAX_RADIUS_KM).toBe(50);
    });
});

describe('partial start params → incomplete anchor', () => {
    test('only startLat names the missing startLng and maxKm', () => {
        const r = body({ startLat: 60.2 });
        expect(r.ok).toBe(false);
        if (r.ok) return;
        expect(r.error).toMatch(/incomplete anchor/);
        expect(r.error).toMatch(/startLng/);
        expect(r.error).toMatch(/maxKm/);
        expect(r.error).not.toMatch(/missing startLat/);
    });

    test('only startLng names the missing startLat and maxKm', () => {
        const r = body({ startLng: 24.2 });
        expect(r.ok).toBe(false);
        if (r.ok) return;
        expect(r.error).toMatch(/startLat/);
        expect(r.error).toMatch(/maxKm/);
    });

    test('only maxKm names the missing startLat and startLng', () => {
        const r = body({ maxKm: 10 });
        expect(r.ok).toBe(false);
        if (r.ok) return;
        expect(r.error).toMatch(/startLat/);
        expect(r.error).toMatch(/startLng/);
    });

    test('startLat + startLng but no maxKm names the missing maxKm', () => {
        const r = body({ startLat: 60.2, startLng: 24.2 });
        expect(r.ok).toBe(false);
        if (r.ok) return;
        expect(r.error).toMatch(/incomplete anchor/);
        expect(r.error).toMatch(/maxKm/);
    });

    test('partial set with an out-of-range startLat is incomplete, not a range error', () => {
        const r = body({ startLat: 999, startLng: 24.2 });
        expect(r.ok).toBe(false);
        if (r.ok) return;
        expect(r.error).toMatch(/incomplete anchor/);
        expect(r.error).not.toMatch(/out of range/);
    });

    test('no anchor params, or all of them null or empty → bbox mode (anchor null)', () => {
        for (const none of [{}, { startLat: null, startLng: null, maxKm: null }, { startLat: '', startLng: '', maxKm: '' }]) {
            const r = body(none);
            expect(r.ok).toBe(true);
            if (!r.ok) return;
            expect(r.anchor).toBeNull();
        }
    });
});

describe('parseJunctionsBody — body shape', () => {
    test('non-object body → body must be a JSON object', () => {
        for (const raw of [null, 'bbox', 12, true, [1, 2]]) {
            expect(parseJunctionsBody(raw)).toEqual({ ok: false, error: 'body must be a JSON object' });
        }
    });

    test('carries the parsed scope next to the anchor', () => {
        const r = body({ exclude: 'winter', startLat: 60.2, startLng: 24.2, maxKm: 10 });
        expect(r).toEqual({
            ok: true,
            scope: {
                bbox: { minLat: 60, minLng: 24, maxLat: 60.5, maxLng: 24.5 },
                exclude: 'winter',
                bboxLog: '60.000,24.000,60.500,24.500',
            },
            anchor: { startLat: 60.2, startLng: 24.2, maxKm: 10 },
        });
    });
});
