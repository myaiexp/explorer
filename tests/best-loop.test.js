// @vitest-environment node
/**
 * Tests for destination-resolve.js's loop search: isBetterLoop's ranking and
 * findBestLoop's retries, with and without the distance budget.
 */

import { describe, test, expect, vi } from 'vitest';
import { SPREAD } from './helpers/route-options-stub.js';
import { installDestinationResolveSuite, usable, unusable } from './helpers/destination-resolve-suite.js';

installDestinationResolveSuite();

// ── isBetterLoop ──────────────────────────────────────────────────────────────

describe('isBetterLoop null-overlap ordering', () => {
    test('missing legs never rank, even with no incumbent', () => {
        expect(globalThis.isBetterLoop(unusable(null), null)).toBe(false);
        expect(globalThis.isBetterLoop({ outbound: { c: 1 }, return: null, overlap: 0.1 }, null)).toBe(false);
        expect(globalThis.isBetterLoop({ outbound: null, return: { c: 1 }, overlap: 0.1 }, null)).toBe(false);
    });
    test('no incumbent → usable candidate is better', () => {
        expect(globalThis.isBetterLoop(usable(null), null)).toBe(true);
        expect(globalThis.isBetterLoop(usable(0.9), null)).toBe(true);
    });
    test('candidate with null overlap never displaces a usable incumbent', () => {
        expect(globalThis.isBetterLoop(usable(null), usable(0.9))).toBe(false);
        expect(globalThis.isBetterLoop(usable(null), usable(null))).toBe(false);
    });
    test('a measured overlap beats a null (unknown) incumbent (both usable)', () => {
        expect(globalThis.isBetterLoop(usable(0.9), usable(null))).toBe(true);
    });
    test('two measured overlaps → strictly lower wins, ties keep incumbent', () => {
        expect(globalThis.isBetterLoop(usable(0.2), usable(0.5))).toBe(true);
        expect(globalThis.isBetterLoop(usable(0.5), usable(0.2))).toBe(false);
        expect(globalThis.isBetterLoop(usable(0.3), usable(0.3))).toBe(false);
    });
});

// ── findBestLoop ──────────────────────────────────────────────────────────────

describe('findBestLoop', () => {

    const opts = (candidatePool) => ({
        candidatePool, dest: candidatePool[0], existingDests: [],
        maxKm: 5, winterMode: false, spread: SPREAD, onProgress: vi.fn(),
    });

    test('early-exit: first sub-threshold overlap stops the retry loop', async () => {
        const pool = [{ lat: 1, lng: 1 }, { lat: 2, lng: 2 }, { lat: 3, lng: 3 }];
        globalThis.buildJunctionLoop.mockResolvedValue(usable(0.1));   // 0.1 < 0.4
        const best = await globalThis.findBestLoop(60, 24, opts(pool));
        expect(globalThis.buildJunctionLoop).toHaveBeenCalledTimes(1);
        expect(best.overlap).toBe(0.1);
        expect(best.dest).toBe(pool[0]);
    });

    test('retries past bad overlaps and keeps the lowest, exiting once below threshold', async () => {
        const pool = [{ lat: 1, lng: 1, name: 'a' }, { lat: 2, lng: 2, name: 'b' }, { lat: 3, lng: 3, name: 'c' }];
        globalThis.buildJunctionLoop
            .mockResolvedValueOnce(usable(0.5))   // bad → continue
            .mockResolvedValueOnce(usable(0.3))   // 0.3 < 0.4 → keep + break
            .mockResolvedValueOnce(usable(0.1));  // never reached
        const best = await globalThis.findBestLoop(60, 24, opts(pool));
        expect(globalThis.buildJunctionLoop).toHaveBeenCalledTimes(2);
        expect(best.overlap).toBe(0.3);
        expect(best.dest).toBe(pool[1]);
        expect(best.destName).toBe('b');
    });

    test('gives up after the three top-ranked candidates when every loop overlaps badly', async () => {
        // Each attempt costs a junction lookup and four route requests, and a
        // real pool holds dozens of candidates.
        const pool = [1, 2, 3, 4, 5, 6].map((n) => ({ lat: n, lng: n }));
        const ranked = pool.slice().reverse();
        globalThis.rankByNovelty.mockReturnValue(ranked);
        globalThis.buildJunctionLoop.mockResolvedValue(usable(0.9));
        const best = await globalThis.findBestLoop(60, 24, opts(pool));
        const tried = globalThis.buildJunctionLoop.mock.calls.map(([, , lat, lng]) => ({ lat, lng }));
        expect(tried).toEqual(ranked.slice(0, 3));
        expect(best.dest).toBe(ranked[0]);
    });

    test.each([
        ['counts the attempts when there are several candidates', 3,
            ['Building route… (attempt 1/3)', 'Building route… (attempt 2/3)', 'Building route… (attempt 3/3)']],
        ['names no attempt for a single candidate', 1, ['Building route…']],
    ])('progress %s', async (_name, count, messages) => {
        globalThis.buildJunctionLoop.mockResolvedValue(usable(0.9));
        const o = opts(Array.from({ length: count }, (_, i) => ({ lat: i, lng: i })));
        await globalThis.findBestLoop(60, 24, o);
        expect(o.onProgress.mock.calls.flat()).toEqual(messages);
    });

    test('a measured overlap is preferred over an earlier null (unknown) overlap', async () => {
        const pool = [{ lat: 1, lng: 1, name: 'null-loop' }, { lat: 2, lng: 2, name: 'real-loop' }];
        globalThis.buildJunctionLoop
            .mockResolvedValueOnce(usable(null))   // unknown overlap → does not early-exit
            .mockResolvedValueOnce(usable(0.5));   // measured, still > threshold → no break, budget ends
        const best = await globalThis.findBestLoop(60, 24, opts(pool));
        expect(globalThis.buildJunctionLoop).toHaveBeenCalledTimes(2);
        expect(best.overlap).toBe(0.5);
        expect(best.dest).toBe(pool[1]);
    });

    test('all attempts return null legs → null (nothing usable built)', async () => {
        const pool = [{ lat: 1, lng: 1 }, { lat: 2, lng: 2 }];
        globalThis.buildJunctionLoop.mockResolvedValue(unusable());
        const best = await globalThis.findBestLoop(60, 24, opts(pool));
        expect(globalThis.buildJunctionLoop).toHaveBeenCalledTimes(2);
        expect(best).toBeNull();
    });

    test('fail then buildLoop success (null overlap) → second dest wins', async () => {
        // Total OSRM failure must not stick as bestSeen and block a later usable
        // null-overlap loop (buildJunctionLoop's buildLoop fallback).
        const pool = [{ lat: 1, lng: 1, name: 'fail' }, { lat: 2, lng: 2, name: 'ok' }];
        globalThis.buildJunctionLoop
            .mockResolvedValueOnce(unusable())
            .mockResolvedValueOnce(usable(null));
        const best = await globalThis.findBestLoop(60, 24, opts(pool));
        expect(globalThis.buildJunctionLoop).toHaveBeenCalledTimes(2);
        expect(best.dest).toBe(pool[1]);
        expect(best.destName).toBe('ok');
        expect(best.outbound).toEqual({ coords: ['o'] });
        expect(best.return).toEqual({ coords: ['r'] });
        expect(best.overlap).toBeNull();
    });

    test.each(['outbound', 'return'])('a candidate whose %s leg alone failed is passed over, not fatal', async (leg) => {
        const pool = [{ lat: 1, lng: 1 }, { lat: 2, lng: 2 }];
        globalThis.buildJunctionLoop
            .mockResolvedValueOnce({ ...usable(null), [leg]: null })
            .mockResolvedValueOnce(usable(0.1));
        const best = await globalThis.findBestLoop(60, 24, opts(pool));
        expect(best.dest).toBe(pool[1]);
    });

    test('empty pool builds nothing and returns null', async () => {
        const best = await globalThis.findBestLoop(60, 24, opts([]));
        expect(globalThis.buildJunctionLoop).not.toHaveBeenCalled();
        expect(best).toBeNull();
    });
});

// ── budget-aware ranking (avoidBacktracking) ─────────────────────────────────
//
// Legacy findBestLoop ranks on leg overlap alone, which is how a 6.9 km loop won
// a 5 km budget: nothing ever compared the built route to the number the user
// typed. With avoidBacktracking the rank becomes loopScore (overlap + budget
// overshoot). These pin BOTH sides — the fix, and the legacy behaviour it is
// opt-in against.
describe('findBestLoop budget-aware ranking', () => {
    // Legs carry METRES, as they do off OSRM; the km conversion is findBestLoop's.
    function sizedLoop(overlap, totalKm) {
        return {
            outbound: { coords: ['o'], distance: totalKm * 500 },
            return:   { coords: ['r'], distance: totalKm * 500 },
            overlap,
        };
    }
    // Two candidates: a sprawling loop with tidy legs, then a compact loop with
    // worse legs. Overlap alone prefers the first; budget-aware prefers the second.
    const sprawling = sizedLoop(0.10, 9);   // 80% over a 5 km budget
    const compact   = sizedLoop(0.35, 5);   // fits exactly
    const twoDests  = [{ lat: 1, lng: 1, name: 'sprawling' }, { lat: 2, lng: 2, name: 'compact' }];

    function optsFor(avoidBacktracking) {
        return {
            candidatePool: twoDests, dest: twoDests[0], existingDests: [], maxKm: 5,
            winterMode: false, spread: SPREAD, onProgress: vi.fn(),
            avoidBacktracking,
        };
    }

    test('legacy ranking keeps the over-budget loop because its legs overlap least', async () => {
        globalThis.buildJunctionLoop
            .mockResolvedValueOnce(sprawling)
            .mockResolvedValueOnce(compact);
        const best = await globalThis.findBestLoop(60, 24, optsFor(false));
        expect(best.destName).toBe('sprawling');
    });

    test('budget-aware ranking prefers the loop that fits the distance asked for', async () => {
        globalThis.buildJunctionLoop
            .mockResolvedValueOnce(sprawling)
            .mockResolvedValueOnce(compact);
        const best = await globalThis.findBestLoop(60, 24, optsFor(true));
        expect(best.destName).toBe('compact');
        // overlap is still reported unmodified — generate.js warns the user on it.
        expect(best.overlap).toBe(0.35);
    });

    test('the retry cutoff does not follow the overlap-warning threshold', async () => {
        // generate.js warns at OVERLAP_BAD_THRESHOLD. findBestLoop stops retrying
        // at LOOP_GOOD_ENOUGH. Moving the warning must not change how many
        // candidates get built: 0.2 is over the warning and under the cutoff.
        globalThis.OVERLAP_BAD_THRESHOLD = 0.05;
        globalThis.LOOP_GOOD_ENOUGH = 0.4;
        globalThis.buildJunctionLoop.mockResolvedValue(sizedLoop(0.2, 5));
        await globalThis.findBestLoop(60, 24, optsFor(false));
        expect(globalThis.buildJunctionLoop).toHaveBeenCalledTimes(1);
    });

    test('an over-budget loop keeps the retry loop going only when avoidBacktracking is on', async () => {
        // 0.10 overlap is under LOOP_GOOD_ENOUGH, so ranking on overlap alone
        // exits on attempt 1. Budget-aware scores it 0.10 + 0.80 and keeps looking.
        globalThis.buildJunctionLoop.mockResolvedValue(sprawling);
        await globalThis.findBestLoop(60, 24, optsFor(false));
        expect(globalThis.buildJunctionLoop).toHaveBeenCalledTimes(1);

        globalThis.buildJunctionLoop.mockClear();
        await globalThis.findBestLoop(60, 24, optsFor(true));
        expect(globalThis.buildJunctionLoop).toHaveBeenCalledTimes(2);
    });

    test('the flag reaches buildJunctionLoop, not just the ranking', async () => {
        globalThis.buildJunctionLoop.mockResolvedValue(compact);
        await globalThis.findBestLoop(60, 24, optsFor(true));
        expect(globalThis.buildJunctionLoop.mock.calls[0][4].avoidBacktracking).toBe(true);
    });
});
