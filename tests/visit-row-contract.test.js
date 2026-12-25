// @vitest-environment node
/**
 * Whole-row contract between visit-shape.js and the wander-api row validators:
 * every row normalizeVisit keeps, the API accepts.
 */
import { describe, test, expect, beforeAll } from 'vitest';
import { loadScripts } from './helpers/load.js';
import { NOW, baseRow } from './helpers/visit-row.js';
import {
    MAX_LABEL_LEN,
    MAX_NAME_LEN,
    parseRowId,
    isIsoDate,
    tooLong,
} from '../server/src/lib/validate-fields.ts';
import { MAX_ROUTE_COORDS, assertRouteCoords } from '../server/src/lib/route-coords.ts';
import { validateVisitRow } from '../server/src/lib/validate-rows.ts';

beforeAll(() => {
    loadScripts('visit-shape');
});

describe('outbox contract: a normalized row is one the API will accept', () => {
    // The data-loss case the TWIN comments exist for: import repairs locally,
    // queues the result, and the PUT/import 400s if the repairs didn't land
    // inside the server caps. Drive dirty rows through normalizeVisit and
    // assert every surviving field passes the server validators.
    const dirty = [
        baseRow(),
        baseRow({ id: 17 }),
        baseRow({ id: '..' }),
        baseRow({ startLabel: 'x'.repeat(MAX_LABEL_LEN + 1) }),
        baseRow({ destName: 'y'.repeat(MAX_NAME_LEN + 1) }),
        baseRow({ tripMode: 'z'.repeat(MAX_LABEL_LEN + 1) }),
        baseRow({ poiCategory: 'p'.repeat(MAX_LABEL_LEN + 1) }),
        baseRow({ startLabel: 'a\0b' }),
        baseRow({ destName: '\0' }),
        baseRow({ tripMode: 'round\0' }),
        baseRow({ poiCategory: '\0cafe' }),
        baseRow({ date: 'last tuesday' }),
        baseRow({ routeCoords: 'nope' }),
        baseRow({ routeCoords: Array.from({ length: MAX_ROUTE_COORDS + 1 }, () => [62.2, 25.7]) }),
        baseRow({
            startLat: '62.24', startLng: '25.75',
            destLat: '62.28', destLng: '25.8', distance: '4.2',
        }),
    ];

    test('every field normalizeVisit emits is server-acceptable', () => {
        for (const input of dirty) {
            const row = globalThis.normalizeVisit(input, NOW);
            // Every row above is repairable, so a null here is a walk lost.
            expect(row, JSON.stringify(input).slice(0, 200)).not.toBeNull();
            const id = row.id ?? '00000000-0000-4000-8000-000000000000';
            expect(parseRowId(id)).toEqual({ id });
            expect(isIsoDate(row.date)).toBe(true);
            expect(tooLong(row.startLabel, MAX_LABEL_LEN)).toBe(false);
            expect(tooLong(row.destName, MAX_NAME_LEN)).toBe(false);
            expect(tooLong(row.tripMode, MAX_LABEL_LEN)).toBe(false);
            expect(tooLong(row.poiCategory, MAX_LABEL_LEN)).toBe(false);
            expect(() => assertRouteCoords(row.routeCoords, 'routeCoords')).not.toThrow();
            expect(() => assertRouteCoords(row.returnRouteCoords, 'returnRouteCoords')).not.toThrow();
            // Full row gate — scalar coords + distance, not just the blob.
            const result = validateVisitRow(id, 'alice', row);
            expect(result, 'error' in result ? result.error : '').toHaveProperty('row');
        }
    });
});
