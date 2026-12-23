// @vitest-environment node
/**
 * Drift guard for the visit-row validation caps that exist in two independent
 * deployables:
 *   - visit-shape.js                         (static frontend; no build step)
 *   - server/src/lib/validate-fields.ts
 *     + server/src/lib/route-coords.ts       (VPS wander-api)
 *
 * Both sides carry reciprocal TWIN comments: MAX_ROUTE_COORDS, the label/name/
 * date length caps, MAX_ID_LEN / SAFE_ID / the dot-segment reject, and
 * ISO_DATE MUST stay in lockstep so a row that survives
 * normalizeVisit (and therefore reaches the cloud outbox) is one the API will
 * accept. There is no shared package to enforce this, so this test is the
 * enforcement — the sibling of tests/poi-catalog-parity.test.js and
 * tests/rate-limit-parity.test.js.
 *
 * Two checks, because the copies are not byte-identical adapters:
 *   1. Named constants, SAFE_ID and ISO_DATE match across the sources.
 *   2. A shared vector of ids / dates / coord blobs / text is accepted or rejected
 *      identically at the field-validator layer (idOrNull ↔ parseRowId,
 *      isoDateOrNull ↔ isIsoDate, coordPairsOrNull ↔ assertRouteCoords,
 *      latOrNull/lngOrNull ↔ validateTripRow scalar coords, storableJson ↔
 *      validateFavoriteRow text).
 *
 * Repair policy is deliberately NOT identical — the client truncates over-long
 * labels, stringifies legacy numeric ids, and nulls a bad polyline rather than
 * dropping the walk; the server 400s the same inputs. Those repairs are what
 * keep the outbox from ever holding a row the API would reject, and the
 * round-trip property at the bottom pins that. Empty coord arrays are also
 * excluded from the identical-vector: the client nulls them, the server accepts
 * them, and neither path 400s a persisted row.
 */
import { describe, test, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadScripts, readScript } from './helpers/load.js';
import { numberConst } from './helpers/source-const.js';
import {
    MAX_LABEL_LEN,
    MAX_NAME_LEN,
    MAX_DATE_LEN,
    MAX_ID_LEN,
    SAFE_ID,
    ISO_DATE,
    parseRowId,
    isIsoDate,
    tooLong,
} from '../server/src/lib/validate-fields.ts';
import { MAX_ROUTE_COORDS, assertRouteCoords } from '../server/src/lib/route-coords.ts';
import {
    validateFavoriteRow, validateTripRow, validateVisitRow,
} from '../server/src/lib/validate-rows.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const NOW = '1999-01-01T00:00:00.000Z';

let jsSrc;
let fieldsSrc;
let coordsSrc;

beforeAll(() => {
    loadScripts('visit-shape');
    jsSrc = readScript('visit-shape');
    fieldsSrc = readFileSync(join(ROOT, 'server/src/lib/validate-fields.ts'), 'utf8');
    coordsSrc = readFileSync(join(ROOT, 'server/src/lib/route-coords.ts'), 'utf8');
});

function regexConst(src, name) {
    const m = src.match(new RegExp(`(?:const|export const) ${name} =\\s+/(.+)/;`));
    if (!m) throw new Error(`${name} regex literal not found — did the format change?`);
    return m[1];
}

function baseRow(over = {}) {
    return {
        id: 'v1',
        date: '2026-07-01T08:30:00.000Z',
        startLat: 62.24,
        startLng: 25.75,
        destLat: 62.28,
        destLng: 25.8,
        distance: 4.2,
        ...over,
    };
}

function clientKeepsId(id) {
    const row = globalThis.normalizeVisit(baseRow({ id }), NOW);
    return row !== null && row.id === id;
}

function serverKeepsId(id) {
    const parsed = parseRowId(id);
    return !('error' in parsed) && parsed.id === id;
}

function clientKeepsDate(date) {
    const row = globalThis.normalizeVisit(baseRow({ date }), NOW);
    return row !== null && row.date === date;
}

function clientStoresCoords(coords) {
    const row = globalThis.normalizeVisit(baseRow({ routeCoords: coords }), NOW);
    return row !== null && row.routeCoords !== null;
}

function serverAcceptsCoords(coords) {
    try {
        assertRouteCoords(coords, 'routeCoords');
        return true;
    } catch {
        return false;
    }
}

describe('visit-shape ↔ server validator parity', () => {
    test('named caps match across the two deployables', () => {
        expect(numberConst(jsSrc, 'MAX_ROUTE_COORDS')).toBe(MAX_ROUTE_COORDS);
        expect(numberConst(jsSrc, 'MAX_LABEL_LEN')).toBe(MAX_LABEL_LEN);
        expect(numberConst(jsSrc, 'MAX_NAME_LEN')).toBe(MAX_NAME_LEN);
        expect(numberConst(jsSrc, 'MAX_DATE_LEN')).toBe(MAX_DATE_LEN);
        expect(numberConst(jsSrc, 'MAX_ID_LEN')).toBe(MAX_ID_LEN);
        // Source extraction agrees with the TS module's runtime value, so a
        // comment-only edit on the server cannot silently desync the import.
        expect(numberConst(coordsSrc, 'MAX_ROUTE_COORDS')).toBe(MAX_ROUTE_COORDS);
        expect(numberConst(fieldsSrc, 'MAX_LABEL_LEN')).toBe(MAX_LABEL_LEN);
        expect(numberConst(fieldsSrc, 'MAX_NAME_LEN')).toBe(MAX_NAME_LEN);
        expect(numberConst(fieldsSrc, 'MAX_DATE_LEN')).toBe(MAX_DATE_LEN);
        expect(numberConst(fieldsSrc, 'MAX_ID_LEN')).toBe(MAX_ID_LEN);
    });

    test('SAFE_ID is the same regex on both sides', () => {
        expect(`/${regexConst(jsSrc, 'SAFE_ID')}/`).toBe(String(SAFE_ID));
        expect(`/${regexConst(fieldsSrc, 'SAFE_ID')}/`).toBe(String(SAFE_ID));
    });

    test('ISO_DATE is the same regex on both sides', () => {
        expect(`/${regexConst(jsSrc, 'ISO_DATE')}/`).toBe(String(ISO_DATE));
        expect(`/${regexConst(fieldsSrc, 'ISO_DATE')}/`).toBe(String(ISO_DATE));
    });
});

describe('shared id vectors (string inputs)', () => {
    // Numeric legacy ids are a client-only repair (stringify); parseRowId
    // requires a string. The outbox never sees the number — normalizeVisit
    // already coerced it — so the lockstep is the string rule.
    const vectors = [
        ['uuid', '0f9c1e7a-3b2d-4c8e-9a11-7d6f5b4c3a21', true],
        ['legacy numeric string', '1714500000000', true],
        ['unreserved tilde', 'a~b', true],
        ['dots inside a name', 'walk.2026.04.27', true],
        ['underscore', 'a_b', true],
        ['hyphen', 'a-b', true],
        ['exactly 128 chars', 'a'.repeat(128), true],
        ['empty', '', false],
        ['over the 128-char cap', 'a'.repeat(129), false],
        ['slash', 'a/b', false],
        ['space', 'id with space', false],
        ['bare dot', '.', false],
        ['traversal segment', '..', false],
        ['dot-only longer', '...', false],
        ['percent escape', '%2e%2e', false],
        ['query fragment', 'id?x=1', false],
        ['plus', 'a+b', false],
        ['at-sign', 'a@b', false],
    ];

    test.each(vectors)('%s', (_label, id, keep) => {
        expect(clientKeepsId(id)).toBe(keep);
        expect(serverKeepsId(id)).toBe(keep);
    });
});

describe('shared date vectors', () => {
    const vectors = [
        ['full ISO with ms', '2026-04-27T10:00:00.123Z', true],
        ['full ISO', '2026-04-27T10:00:00Z', true],
        ['bare date', '2026-04-27', true],
        ['offset', '2026-04-27T10:00:00+03:00', true],
        ['the widest offset Postgres stores', '2026-04-27T10:00:00+15:59', true],
        ['minutes only, no zone', '2026-04-27T10:00', true],
        ['the timestamptz text the API sends back', '2026-04-27 10:00:00.123+00', true],
        ['leap day', '2024-02-29T00:00:00Z', true],
        // Everything below Date.parse accepts in V8, and Postgres refuses.
        ['30 February', '2026-02-30', false],
        ['30 February with a time', '2026-02-30T10:00:00Z', false],
        ['31 April', '2026-04-31T10:00:00Z', false],
        ['29 February outside a leap year', '2025-02-29T00:00:00Z', false],
        ['29 February in a century that is not a leap year', '2100-02-29', false],
        ['year zero', '0000-01-01T00:00:00Z', false],
        ['offset of 16 hours', '2026-04-27T10:00:00+16:00', false],
        ['trailing comment', '2026-04-27 (x)', false],
        ['trailing month name', '2026-04-27 Apr', false],
        ['not ISO', 'last tuesday', false],
        ['SQL-ish', 'DROP TABLE visits', false],
        ['empty', '', false],
        ['no YYYY-MM-DD prefix', '27 April 2026', false],
        ['over the date cap', `2026-04-27T10:00:00.000Z${'x'.repeat(20)}`, false],
    ];

    test.each(vectors)('%s', (_label, date, keep) => {
        expect(clientKeepsDate(date)).toBe(keep);
        expect(isIsoDate(date)).toBe(keep);
    });
});

describe('shared coord-blob vectors', () => {
    const atCap = Array.from({ length: MAX_ROUTE_COORDS }, () => [62.2, 25.7]);
    const overCap = Array.from({ length: MAX_ROUTE_COORDS + 1 }, () => [62.2, 25.7]);
    const vectors = [
        ['two points', [[62.2, 25.7], [62.3, 25.8]], true],
        ['exactly at the cap', atCap, true],
        ['one over the cap', overCap, false],
        ['lat out of range', [[999, 0]], false],
        ['lng out of range', [[0, 999]], false],
        ['short pair', [[62.2]], false],
        ['not an array', 'nope', false],
        ['pair with a string', [[62.2, 'x']], false],
    ];

    test.each(vectors)('%s', (_label, coords, ok) => {
        expect(clientStoresCoords(coords)).toBe(ok);
        expect(serverAcceptsCoords(coords)).toBe(ok);
    });
});

describe('shared text vectors', () => {
    const vectors = [
        ['plain', 'Harju', 'Harju'],
        ['accents and an emoji', 'Äijälä 🌲', 'Äijälä 🌲'],
        ['newline and other control characters', 'a\n\u0001b', 'a\n\u0001b'],
        ['a literal backslash-u0000', 'a\\u0000b', 'a\\u0000b'],
        ['NUL', 'a\0b', 'ab'],
        ['lone high surrogate', 'a\ud83cb', 'ab'],
        ['lone low surrogate', 'a\udf32b', 'ab'],
        ['surrogates in the wrong order', 'a\udf32\ud83cb', 'ab'],
    ];

    // The client repairs exactly the text the server refuses.
    test.each(vectors)('%s', (_label, text, stored) => {
        const ok = text === stored;
        expect('row' in validateFavoriteRow('f1', 'alice', { destName: text })).toBe(ok);
        expect('row' in validateFavoriteRow('f1', 'alice', { [text]: 1 })).toBe(ok);
        expect(globalThis.storableJson({ [text]: [text] })).toEqual({ [stored]: [stored] });
        expect(globalThis.normalizeVisit(baseRow({ destName: text }), NOW).destName).toBe(stored);
    });

    test('cutting a label to its cap does not leave half an emoji', () => {
        const label = 'x'.repeat(MAX_LABEL_LEN - 1) + '🌲';
        const row = globalThis.normalizeVisit(baseRow({ startLabel: label }), NOW);
        expect(row.startLabel).toBe('x'.repeat(MAX_LABEL_LEN - 1));
    });

    test('storableJson leaves everything that is not text alone', () => {
        const row = { n: 1.5, t: true, z: null, coords: [[62.2, 25.7]], o: {} };
        expect(globalThis.storableJson(row)).toEqual(row);
        expect(globalThis.storableJson(undefined)).toBeUndefined();
    });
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
            if (!row) continue;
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

describe('cloud contract: a client-rejected coord row cannot land (finding #7775)', () => {
    // Inverse of the outbox contract: a row normalizeVisit drops must also 400
    // at validateTripRow, so an authenticated PUT/import cannot persist coords
    // the client would never render.
    const rejected = [
        ['destLat 91', { destLat: 91 }],
        ['startLat -91', { startLat: -91 }],
        ['startLng 200', { startLng: 200 }],
        ['destLng -181', { destLng: -181 }],
        ['NaN destLat', { destLat: NaN }],
        ['Infinity startLng', { startLng: Infinity }],
        ['NaN distance', { distance: NaN }],
        ['negative distance', { distance: -1 }],
    ];

    test.each(rejected)('%s', (_label, over) => {
        const input = baseRow(over);
        expect(globalThis.normalizeVisit(input, NOW)).toBeNull();
        expect(validateTripRow(input.id, 'alice', input)).toHaveProperty('error');
    });
});
