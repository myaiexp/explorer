// @vitest-environment node
/**
 * Tests for fit-course-points.js — turning OSRM steps into FIT course points.
 */

import { describe, test, expect } from 'vitest';
import {
    installFitEncoderSuite, cues, CP,
} from './helpers/fit-encoder-suite.js';

installFitEncoderSuite();

// ── osrmStepToType ───────────────────────────────────────────────────────────

describe('osrmStepToType', () => {
    const t = (type, modifier) => cues._internals.osrmStepToType({ maneuver: { type, modifier } });

    test('depart / arrive → null (no course point emitted)', () => {
        expect(t('depart', '')).toBeNull();
        expect(t('arrive', '')).toBeNull();
    });

    test('turn modifiers map to the correct course-point types', () => {
        expect(t('turn', 'left')).toBe(CP.LEFT);
        expect(t('turn', 'right')).toBe(CP.RIGHT);
        expect(t('turn', 'straight')).toBe(CP.STRAIGHT);
        expect(t('turn', 'slight left')).toBe(CP.SLIGHT_LEFT);
        expect(t('turn', 'slight right')).toBe(CP.SLIGHT_RIGHT);
        expect(t('turn', 'sharp left')).toBe(CP.SHARP_LEFT);
        expect(t('turn', 'sharp right')).toBe(CP.SHARP_RIGHT);
        expect(t('turn', 'uturn')).toBe(CP.U_TURN);
    });

    test('fork maps by side, defaulting to middle', () => {
        expect(t('fork', 'left')).toBe(CP.LEFT_FORK);
        expect(t('fork', 'right')).toBe(CP.RIGHT_FORK);
        expect(t('fork', '')).toBe(CP.MIDDLE_FORK);
        expect(t('fork', 'slight right')).toBe(CP.RIGHT_FORK); // includes('right')
    });

    test('unknown / missing modifier → GENERIC', () => {
        expect(t('turn', 'banana')).toBe(CP.GENERIC);
        expect(t('new name', '')).toBe(CP.GENERIC);
        expect(cues._internals.osrmStepToType(null)).toBe(CP.GENERIC);
        expect(cues._internals.osrmStepToType({})).toBe(CP.GENERIC);
    });
});

// ── osrmStepsToCoursePoints ──────────────────────────────────────────────────

describe('osrmStepsToCoursePoints', () => {
    const coords = [[60.10, 24.90], [60.20, 24.90], [60.30, 24.90]];

    test('empty / missing steps → []', () => {
        expect(cues.osrmStepsToCoursePoints(coords, [])).toEqual([]);
        expect(cues.osrmStepsToCoursePoints(coords, null)).toEqual([]);
    });

    test('drops depart/arrive and steps without a location; snaps to nearest', () => {
        const steps = [
            { name: 'Start St', maneuver: { type: 'depart', modifier: '', location: [24.90, 60.10] } },
            { name: 'Main Rd', maneuver: { type: 'turn', modifier: 'left', location: [24.90, 60.20] } },
            { name: 'No Loc', maneuver: { type: 'turn', modifier: 'right' } }, // no location → dropped
            { name: 'End St', maneuver: { type: 'arrive', modifier: '', location: [24.90, 60.30] } },
        ];
        const out = cues.osrmStepsToCoursePoints(coords, steps);
        expect(out).toEqual([{ index: 1, type: CP.LEFT, name: 'Main Rd' }]);
    });

    test('truncates the course-point name to 15 chars', () => {
        const steps = [
            { name: 'A very long street name indeed', maneuver: { type: 'turn', modifier: 'right', location: [24.90, 60.20] } },
        ];
        const out = cues.osrmStepsToCoursePoints(coords, steps);
        expect(out[0].name).toBe('A very long str'); // 15 chars
        expect(out[0].name.length).toBe(15);
    });

    test('a location between vertices snaps to the closest one', () => {
        const at = (lat) => cues.osrmStepsToCoursePoints(coords, [
            { name: '', maneuver: { type: 'turn', modifier: 'left', location: [24.90, lat] } },
        ])[0].index;
        expect([60.05, 60.19, 60.31].map(at)).toEqual([0, 1, 2]);
    });

    test('indices are shifted by where the leg starts in the course', () => {
        const steps = [{ name: '', maneuver: { type: 'turn', modifier: 'left', location: [24.90, 60.20] } }];
        expect(cues.osrmStepsToCoursePoints(coords, steps, 10)[0].index).toBe(11);
    });
});

// ── a leg that passes the same point more than once ──────────────────────────

describe('a leg that revisits a point', () => {
    const at = (lat, lng = 24.90) => [lat, lng];
    const [A, B, C, D] = [at(60.100), at(60.101), at(60.102), at(60.103)];

    // One step per leg vertex index in `turns`, with the distances OSRM would report.
    // `scale` stands for OSRM measuring the same path slightly differently.
    function indicesOf(coords, turns, scale = 1) {
        const walked = globalThis.cumulativeMeters(coords);
        const stops = [0, ...turns, coords.length - 1];
        const steps = stops.map((stop, k) => ({
            name: '',
            distance: k + 1 < stops.length ? (walked[stops[k + 1]] - walked[stop]) * scale : 0,
            maneuver: {
                type: k === 0 ? 'depart' : k + 1 < stops.length ? 'turn' : 'arrive',
                modifier: 'left',
                location: [coords[stop][1], coords[stop][0]],
            },
        }));
        return cues.osrmStepsToCoursePoints(coords, steps).map((cue) => cue.index);
    }

    test('an out-and-back turns at the shared corner once in each direction', () => {
        expect(indicesOf([A, B, C, B, A], [1, 3])).toEqual([1, 3]);
    });

    test('a turn made only on the second pass is not put on the first', () => {
        // Nothing marks the first pass of B: the route went straight on there.
        expect(indicesOf([A, B, C, D, C, B, A], [5])).toEqual([5]);
    });

    test('a turn made only on the first pass is not put on the second', () => {
        expect(indicesOf([A, B, C, D, C, B, A], [1])).toEqual([1]);
    });

    test('a long street walked both ways keeps every turn despite a 1% distance mismatch', () => {
        const out = Array.from({ length: 200 }, (_, i) => at(60.1 + i * 0.0002));
        const coords = [...out, ...out.slice(0, -1).reverse()];
        const turns = Array.from({ length: 79 }, (_, k) => (k + 1) * 5);
        expect(indicesOf(coords, turns, 1.01)).toEqual(turns);
        expect(indicesOf(coords, turns, 0.99)).toEqual(turns);
    });

    test('a step without a location still counts towards the distance walked', () => {
        const hop = globalThis.haversineM(...A, ...B);
        const steps = [
            { distance: 4 * hop, maneuver: { type: 'turn', modifier: 'right' } },
            { distance: hop, maneuver: { type: 'turn', modifier: 'left', location: [B[1], B[0]] } },
        ];
        expect(cues.osrmStepsToCoursePoints([A, B, C, D, C, B, A], steps)[0].index).toBe(5);
    });
});
