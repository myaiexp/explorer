// @vitest-environment node
/**
 * Tests for fit-encoder.js turning OSRM steps into FIT course points.
 */

import { describe, test, expect } from 'vitest';
import {
    installFitEncoderSuite, enc, internals, CP,
} from './helpers/fit-encoder-suite.js';

installFitEncoderSuite();

// ── osrmStepToType ───────────────────────────────────────────────────────────

describe('osrmStepToType', () => {
    const t = (type, modifier) => internals.osrmStepToType({ maneuver: { type, modifier } });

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
        expect(internals.osrmStepToType(null)).toBe(CP.GENERIC);
        expect(internals.osrmStepToType({})).toBe(CP.GENERIC);
    });
});

// ── nearestCoordIndex ────────────────────────────────────────────────────────

describe('nearestCoordIndex', () => {
    const coords = [[60.10, 24.90], [60.20, 24.90], [60.30, 24.90]];

    test('returns the index of the closest coordinate', () => {
        expect(internals.nearestCoordIndex(coords, 60.19, 24.90)).toBe(1);
        expect(internals.nearestCoordIndex(coords, 60.31, 24.90)).toBe(2);
        expect(internals.nearestCoordIndex(coords, 60.05, 24.90)).toBe(0);
    });

    test('exact match returns that index', () => {
        expect(internals.nearestCoordIndex(coords, 60.20, 24.90)).toBe(1);
    });
});

// ── osrmStepsToCoursePoints ──────────────────────────────────────────────────

describe('osrmStepsToCoursePoints', () => {
    const coords = [[60.10, 24.90], [60.20, 24.90], [60.30, 24.90]];

    test('empty / missing steps → []', () => {
        expect(enc.osrmStepsToCoursePoints(coords, [])).toEqual([]);
        expect(enc.osrmStepsToCoursePoints(coords, null)).toEqual([]);
    });

    test('drops depart/arrive and steps without a location; snaps to nearest', () => {
        const steps = [
            { name: 'Start St', maneuver: { type: 'depart', modifier: '', location: [24.90, 60.10] } },
            { name: 'Main Rd', maneuver: { type: 'turn', modifier: 'left', location: [24.90, 60.20] } },
            { name: 'No Loc', maneuver: { type: 'turn', modifier: 'right' } }, // no location → dropped
            { name: 'End St', maneuver: { type: 'arrive', modifier: '', location: [24.90, 60.30] } },
        ];
        const out = enc.osrmStepsToCoursePoints(coords, steps);
        expect(out).toEqual([{ index: 1, type: CP.LEFT, name: 'Main Rd' }]);
    });

    test('truncates the course-point name to 15 chars', () => {
        const steps = [
            { name: 'A very long street name indeed', maneuver: { type: 'turn', modifier: 'right', location: [24.90, 60.20] } },
        ];
        const out = enc.osrmStepsToCoursePoints(coords, steps);
        expect(out[0].name).toBe('A very long str'); // 15 chars
        expect(out[0].name.length).toBe(15);
    });
});
