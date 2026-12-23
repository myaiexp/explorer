/**
 * Tests for measured-walk.js — the "routed end to end" rule, on a leg pair
 * (isMeasuredWalk) and on a session's flat coord fields (isMeasuredSession).
 */
import { describe, test, expect, beforeAll } from 'vitest';
import { loadScripts } from './helpers/load.js';

beforeAll(() => {
    loadScripts('measured-walk');
});

describe('isMeasuredWalk', () => {
    const LEG = { coords: [[60, 24]], distance: 6000, duration: 3600 };

    test('round trip with both legs drawn is measured', () => {
        expect(globalThis.isMeasuredWalk(LEG, LEG, 'round')).toBe(true);
    });

    test('one-way needs only the outbound', () => {
        expect(globalThis.isMeasuredWalk(LEG, null, 'one-way')).toBe(true);
    });

    // The persist rule this idea settles: a round trip missing its return leg
    // is as unpersistable as one missing its outbound. Both totals are part
    // crow-flies, and history / the cloud backup store them as measured km.
    test('round trip missing the return leg is not measured', () => {
        expect(globalThis.isMeasuredWalk(LEG, null, 'round')).toBe(false);
    });

    test('missing outbound is not measured', () => {
        expect(globalThis.isMeasuredWalk(null, LEG, 'round')).toBe(false);
    });

    // Finding #7926's empty-coords stub is a failed route wearing a truthy
    // object, at both gates this predicate replaces.
    test('an empty-coords leg counts as absent', () => {
        expect(globalThis.isMeasuredWalk({ coords: [], distance: 1, duration: 1 }, LEG, 'round'))
            .toBe(false);
        expect(globalThis.isMeasuredWalk(LEG, { coords: [], distance: 1, duration: 1 }, 'round'))
            .toBe(false);
    });
});

describe('isMeasuredSession', () => {
    const COORDS = { none: undefined, null: null, empty: [], drawn: [[60, 24]] };
    const KINDS = Object.keys(COORDS);
    const CASES = ['round', 'one-way', undefined].flatMap((mode) =>
        KINDS.flatMap((out) => KINDS.map((ret) => [mode, out, ret])));

    // Expected value written out, not taken from isMeasuredWalk, so a wrapper
    // and a rule that are wrong together still fail.
    test.each(CASES)('tripMode %s, outbound %s, return %s', (tripMode, out, ret) => {
        const session = { tripMode, routeCoords: COORDS[out], returnRouteCoords: COORDS[ret] };
        const expected = out === 'drawn' && (tripMode === 'one-way' || ret === 'drawn');
        expect(globalThis.isMeasuredSession(session)).toBe(expected);
    });

    test('no session is not measured', () => {
        expect(globalThis.isMeasuredSession(null)).toBe(false);
        expect(globalThis.isMeasuredSession(undefined)).toBe(false);
    });
});
