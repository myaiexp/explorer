// @vitest-environment node
/**
 * Tests for sync-repair.js — SyncRepair.prepareRows(section, rows), which makes a
 * stored section acceptable to POST /import, and settleRows(section, sent, rows),
 * which gives the stored rows the uploaded ids and finds what changed since. The server rejects the whole import
 * over one bad row, so every uploaded row is checked against the real server
 * validators here, not against a copy of their rules.
 */
import { describe, test, expect, beforeAll } from 'vitest';
import { loadScripts } from './helpers/load.js';
import { baseRow } from './helpers/visit-row.js';
import {
    validateFavoriteRow, validateSavedLocationRow, validateTripRow, validateVisitRow,
} from '../server/src/lib/validate-rows.ts';
import { MAX_FAVORITE_PAYLOAD_DEPTH, MAX_FAVORITE_PAYLOAD_LEN } from '../server/src/lib/limits.ts';
import { MAX_LABEL_LEN } from '../server/src/lib/validate-fields.ts';

const VALIDATORS = {
    visits: validateVisitRow,
    favorites: validateFavoriteRow,
    savedLocations: validateSavedLocationRow,
    history: validateTripRow,
};
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

beforeAll(() => { loadScripts('sync-repair'); });

const prepareRows = (section, rows) => globalThis.SyncRepair.prepareRows(section, rows);
const settleRows = (section, sent, rows) => globalThis.SyncRepair.settleRows(section, sent, rows);

// Upload rows and settle them unchanged: there is never anything more to send.
function prepare(section, rows) {
    const { upload, sent, skipped } = prepareRows(section, rows);
    const { local, changed, puts, deletes } = settleRows(section, sent, rows);
    expect({ puts, deletes }).toEqual({ puts: [], deletes: [] });
    return { upload, skipped, local, changed };
}

// What import.ts requires of a section: each row valid, ids unique.
function expectServerAccepts(section, upload) {
    for (const row of upload) {
        const result = VALIDATORS[section](row.id, 'alice', row);
        expect(result, JSON.stringify(result).slice(0, 200)).toHaveProperty('row');
    }
    expect(new Set(upload.map((r) => r.id)).size).toBe(upload.length);
}

// One good row, the same row under every id problem, and rows of junk.
const GOOD = {
    visits: baseRow(),
    favorites: { id: 'v1', destLat: 62.3, destLng: 25.3, destName: 'Lake' },
    savedLocations: { id: 'v1', label: 'home', value: 'Home St 1' },
    history: baseRow(),
};

describe.each(Object.keys(GOOD))('prepareRows(%s)', (section) => {
    const good = GOOD[section];

    test('leaves a section with nothing wrong unchanged', () => {
        const out = prepare(section, [good]);
        expect(out).toMatchObject({ upload: [good], local: [good], changed: false, skipped: 0 });
        expectServerAccepts(section, out.upload);
    });

    test('gives every row a valid unique id, the same one locally and in the upload', () => {
        const { id, ...idless } = good;
        const rows = [
            { ...good, id: 17 }, { ...good, id: '17' }, good, good,
            idless, { ...good, id: null }, { ...good, id: '../x' }, { ...good, id: 'a'.repeat(129) },
        ];
        const out = prepare(section, rows);
        expect(out).toMatchObject({ changed: true, skipped: 0 });
        expect(out.upload).toHaveLength(rows.length);
        expectServerAccepts(section, out.upload);
        expect(out.local.map((r) => r.id)).toEqual(out.upload.map((r) => r.id));
        expect(out.local[0].id).toBe('17');
        expect(out.local[2].id).toBe(id);
        for (const i of [1, 3, 4, 5, 6, 7]) expect(out.local[i].id).toMatch(UUID);
    });

    test('leaves out rows that are not objects, and keeps them locally', () => {
        const junk = [null, 'walk', 7, []];
        const out = prepare(section, [...junk, good]);
        expect(out.upload).toMatchObject([good]);
        expect(out.local).toEqual([...junk, good]);
        expect(out.skipped).toBe(junk.length);
    });

    test('does not modify the rows it was given', () => {
        const row = { ...good, id: 5 };
        prepare(section, [row]);
        expect(row).toEqual({ ...good, id: 5 });
    });
});

describe('row contents', () => {
    test.each(['visits', 'history'])('%s: repairs a legacy walk for the upload only', (section) => {
        const tooLong = Array.from({ length: 5001 }, () => [62.2, 25.7]);
        const legacy = baseRow({ date: 'last tuesday', startLat: '62.24', startLabel: 'x'.repeat(501), routeCoords: tooLong });
        const out = prepare(section, [legacy]);
        expect(out.upload).toHaveLength(1);
        expectServerAccepts(section, out.upload);
        // The device keeps the geometry the server would not take.
        expect(out.local).toEqual([legacy]);
        expect(out.changed).toBe(false);
    });

    test.each(['visits', 'history'])('%s: skips a walk with no usable destination but gives it an id', (section) => {
        const bad = baseRow({ id: undefined, destLat: null });
        const out = prepare(section, [bad, baseRow()]);
        expect(out.upload.map((r) => r.id)).toEqual(['v1']);
        expect(out.skipped).toBe(1);
        // mergeSection drops an id-less local row, so an unusable one needs an id to survive.
        expect(out.local[0]).toEqual({ ...bad, id: expect.stringMatching(UUID) });
    });

    test('favorites: skips a malformed or oversized payload', () => {
        const rows = [
            { id: 'null', payload: null },
            { id: 'list', payload: [] },
            { id: 'text', payload: 'x' },
            { id: 'big', destName: 'x'.repeat(MAX_FAVORITE_PAYLOAD_LEN) },
            { id: 'wrapped', payload: { destLat: 62.3 } },
        ];
        const out = prepare('favorites', rows);
        expect(out.upload.map((r) => r.id)).toEqual(['wrapped']);
        expect(out.skipped).toBe(4);
        expectServerAccepts('favorites', out.upload);
    });

    test('favorites: an unnamed place, saved with null fields, is uploaded', () => {
        const row = { id: 'v1', destLat: 62.3, destLng: 25.3, destName: null, routeCoords: null };
        const out = prepare('favorites', [row]);
        expect(out).toMatchObject({ upload: [row], skipped: 0 });
        expectServerAccepts('favorites', out.upload);
    });

    test('favorites: a payload exactly at the size cap is uploaded', () => {
        const row = { id: 'f', destName: '' };
        row.destName = 'x'.repeat(MAX_FAVORITE_PAYLOAD_LEN - JSON.stringify(row).length);
        expect(prepare('favorites', [row]).upload).toHaveLength(1);
        expectServerAccepts('favorites', [row]);
    });

    test('favorites: a payload at the nesting cap is uploaded, one level more is skipped', () => {
        // The row itself is the payload, so it is the first level.
        const nested = (levels) => {
            let value = {};
            for (let i = 1; i < levels; i++) value = { a: value };
            return value;
        };
        const atCap = { id: 'at', ...nested(MAX_FAVORITE_PAYLOAD_DEPTH) };
        const past = { id: 'past', ...nested(MAX_FAVORITE_PAYLOAD_DEPTH + 1) };
        const out = prepare('favorites', [atCap, past]);
        expect(out.upload).toEqual([atCap]);
        expect(out.skipped).toBe(1);
        expectServerAccepts('favorites', out.upload);
        expect(validateFavoriteRow('past', 'alice', past)).toHaveProperty('error');
    });

    test('savedLocations: repairs the label, skips a place with no usable address', () => {
        const long = 'x'.repeat(MAX_LABEL_LEN + 1);
        const out = prepare('savedLocations', [
            { id: 'a', value: 'Home St 1' },
            { id: 'b', label: long, value: 'Work St 2' },
            { id: 'c', label: 'no address' },
            { id: 'd', label: 'long', value: long },
            { id: 'e', label: 'longest', value: long.slice(1) },
        ]);
        expect(out.upload).toEqual([
            { id: 'a', label: 'Home St 1', value: 'Home St 1' },
            { id: 'b', label: long.slice(1), value: 'Work St 2' },
            { id: 'e', label: 'longest', value: long.slice(1) },
        ]);
        expect(out.skipped).toBe(2);
        expectServerAccepts('savedLocations', out.upload);
    });

    test.each([
        ['visits', baseRow({ destName: 'a\0b' }), { destName: 'ab' }],
        ['history', baseRow({ startLabel: 'a\0b' }), { startLabel: 'ab' }],
        ['favorites', { id: 'v1', destName: 'a\0b', 'k\0': ['\ud800'] }, { destName: 'ab', k: [''] }],
        ['favorites', { id: 'v1', payload: { destName: 'a\0b' } }, { payload: { destName: 'ab' } }],
        ['savedLocations', { id: 'v1', label: 'a\0b', value: 'St\0 1' }, { label: 'ab', value: 'St 1' }],
    ])('%s: text the server cannot store is repaired for the upload only', (section, row, repaired) => {
        const out = prepare(section, [row]);
        expect(out.upload).toMatchObject([repaired]);
        expect(out).toMatchObject({ local: [row], changed: false, skipped: 0 });
        expectServerAccepts(section, out.upload);
    });
});

describe('settleRows after a change', () => {
    const place = (value, over) => ({ label: 'x', value, ...over });
    // `edit` gets a copy of the rows and returns what is stored by the end of the upload.
    function change(rows, edit, section = 'savedLocations') {
        const { sent } = prepareRows(section, rows);
        const now = edit(rows.map((row) => ({ ...row })));
        const out = settleRows(section, sent, now);
        for (const row of out.puts) expect(out.local).toContain(row);
        return { ids: sent.map((row) => row.id), now, ...out, puts: out.puts.map((row) => row.id) };
    }

    test('an added row is put, a removed one deleted, and nothing else is touched', () => {
        const out = change([place('A', { id: 'a' }), place('B', { id: 'b' })],
            ([a]) => [a, place('C', { id: 'c' })]);
        expect(out).toMatchObject({ puts: ['c'], deletes: ['b'], changed: false });
        expect(out.local).toEqual(out.now);
    });

    test('an edited row keeps its id, numeric or not', () => {
        const out = change([place('A', { id: 'a' }), place('B', { id: 7 })],
            (rows) => rows.map((row) => ({ ...row, label: 'edited' })));
        expect(out).toMatchObject({ puts: ['a', '7'], deletes: [] });
        expect(out.local.map((row) => row.id)).toEqual(['a', '7']);
    });

    test('an edited row that never had an id replaces the uploaded one', () => {
        const out = change([place('A')], ([a]) => [{ ...a, label: 'edited' }]);
        expect(out.deletes).toEqual(out.ids);
        expect(out.puts).toEqual([out.local[0].id]);
        expect(out.local[0].id).toMatch(UUID);
        expect(out.local[0].id).not.toBe(out.ids[0]);
    });

    test('of two rows sharing an id, editing the first leaves the second its own', () => {
        const out = change([place('A', { id: 'a' }), place('B', { id: 'a' })],
            ([a, b]) => [{ ...a, label: 'edited' }, b]);
        expect(out.local.map((row) => row.id)).toEqual(['a', out.ids[1]]);
        expect(out).toMatchObject({ puts: ['a'], deletes: [] });
    });

    test('a second copy of an uploaded row is put under an id of its own', () => {
        const out = change([place('A', { id: 'a' })], ([a]) => [a, { ...a }]);
        expect(out.local.map((row) => row.id)).toEqual(['a', expect.stringMatching(UUID)]);
        expect(out).toMatchObject({ puts: [out.local[1].id], deletes: [] });
    });

    test('removing one of two identical rows deletes one', () => {
        const out = change([place('A', { id: 'a' }), place('A', { id: 'a' })], ([a]) => [a]);
        expect(out).toMatchObject({ puts: [], deletes: [out.ids[1]], local: [{ id: 'a' }] });
    });

    test('a removed row that was never uploaded is not deleted from the cloud', () => {
        expect(change([place(null, { id: 'bad' })], () => [])).toMatchObject({ puts: [], deletes: [] });
    });

    test('only a visit may lose its geometry without that being a change', () => {
        const drawn = baseRow({ routeCoords: [[62, 25], [63, 26]] });
        const trim = ([row]) => [{ ...row, routeCoords: null }];
        expect(change([drawn], trim, 'visits')).toMatchObject({ puts: [], changed: false });
        expect(change([drawn], trim, 'history')).toMatchObject({ puts: ['v1'] });
    });
});
