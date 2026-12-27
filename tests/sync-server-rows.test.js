/**
 * Tests for sync-sections.js — the shape server rows are stored in: favorites
 * unwrapped from their payload, and trip rows gated through normalizeVisit.
 */

import { describe, test, expect, vi } from 'vitest';
import {
    installSyncLifecycle, serverTrip, initSync, accountBody, boundPage, switchPage,
    storedSection,
} from './helpers/sync-harness.js';

installSyncLifecycle();

// ── Favorites round-trip through cloud sync ────────────────────────────
// The server stores favorites as {id, username, payload, updatedAt} where payload is
// the flat favorite blob (unlike visits/history/savedLocations, which have typed
// columns and come back already-flat). On sync-down the client must UNWRAP payload
// back to the flat shape the renderer reads (f.destLat, f.destName, …) — writing the
// raw row verbatim leaves favorites as {id, payload:{…}}, so f.destLat is undefined.
// The list renderer now skips that row instead of throwing, but the star
// button still needs the flat shape to match.

describe('favorites round-trip (sync-down unwraps payload)', () => {
    const serverFavRow = {
        id: 'fav-1',
        username: 'rugged-pine-42',
        payload: { id: 'fav-1', destLat: 60.1, destLng: 24.9, destName: 'Park', distance: 3 },
        updatedAt: '2024-06-01T00:00:00Z',
    };

    test('init Case 2 merge: favorites are stored flat, not payload-wrapped', async () => {
        await initSync(boundPage({ reply: accountBody({ favorites: [serverFavRow] }) }));
        const stored = storedSection('walk_favorites');
        expect(stored).toHaveLength(1);
        // Flat shape the renderer reads — NOT {payload:{…}}
        expect(stored[0].destLat).toBe(60.1);
        expect(stored[0].destName).toBe('Park');
        expect(stored[0].id).toBe('fav-1');
        expect(stored[0].payload).toBeUndefined();
        // updatedAt preserved so future merges can do last-write-wins
        expect(stored[0].updatedAt).toBe('2024-06-01T00:00:00Z');
    });

    test('init Case 4/5 populate: favorites from a switched account are stored flat', async () => {
        vi.spyOn(window, 'confirm').mockReturnValue(true);
        await initSync(switchPage({
            reply: accountBody({ favorites: [{ ...serverFavRow, username: 'mossy-fern-7' }] }),
        }));
        const stored = storedSection('walk_favorites');
        expect(stored).toHaveLength(1);
        expect(stored[0].destLat).toBe(60.1);
        expect(stored[0].payload).toBeUndefined();
    });

    test('non-favorite sections (visits) keep their flat fields — no payload unwrap', async () => {
        // Visits arrive flat (typed columns), so the payload unwrap must not
        // touch them. They do go through normalizeVisit, which is a
        // field-level gate and leaves a valid row's values as they are.
        await initSync(boundPage({
            reply: accountBody({
                visits: [serverTrip({ id: 'v1', destLat: 61.0, updatedAt: '2024-06-01T00:00:00Z' })],
            }),
        }));
        const stored = storedSection('walk_visits');
        expect(stored[0]).toMatchObject({ id: 'v1', destLat: 61.0 });
        expect(stored[0].payload).toBeUndefined();
    });
});

// ── Trip rows land normalized, never raw ─────────────────────────────
// visit-shape.js owns what a usable trip row looks like, and importVisits
// (visits-io.js) gates an uploaded backup file through it. The sync-down path
// had no such gate: server rows went straight to writeStoredArray. Rows written
// before server/src/lib/validate-rows.ts existed can therefore still land
// malformed in localStorage. The map and the visited counter both skip a row
// visitRenderParts rejects; other readers still see the stored row, which is
// why the sync-down gate exists.

describe('cloud-synced trip rows go through normalizeVisit', () => {
    // boundPage is init Case 2: GET → mergeSection per section. Local storage is empty of trip rows, so what
    // lands in walk_visits / walk_history is exactly the normalized server rows.


    // The harness fixture plus what only a real GET row carries: the username
    // column (server-side bookkeeping, not app data) and updatedAt.
    function cloudTrip(over) {
        return serverTrip({
            id: 'v1',
            username: 'rugged-pine-42',
            updatedAt: '2024-06-01T00:00:00Z',
            ...over,
        });
    }

    test('an unrenderable legacy row is dropped, not stored', async () => {
        // destLat 999 predates parseCoord's WGS-84 bounds. visitRenderParts
        // returns null for it, so it can never be drawn — but it used to sit in
        // walk_visits inflating the counter forever.
        await initSync(boundPage({
            reply: accountBody({
                visits: [cloudTrip({ id: 'bad', destLat: 999 }), cloudTrip()],
            }),
        }));
        const visits = storedSection('walk_visits');
        expect(visits.map((v) => v.id)).toEqual(['v1']);
    });

    test('a repairable row lands normalized, keeping id and updatedAt', async () => {
        await initSync(boundPage({
            reply: accountBody({
                // Coords as strings: normalizeVisit repairs rather than rejects, so
                // the walk survives. `username` is a server column that has no
                // business in localStorage (quota is finite).
                visits: [cloudTrip({ startLat: '62.0', destLat: '62.01' })],
            }),
        }));
        const visits = storedSection('walk_visits');
        expect(visits).toHaveLength(1);
        expect(visits[0].startLat).toBe(62.0);
        expect(visits[0].destLat).toBe(62.01);
        expect(visits[0].username).toBeUndefined();
        // updatedAt is not part of normalizeVisit's shape but drives
        // mergeSection's last-write-wins — dropping it would make every
        // synced-down row look like epoch 0 on the next merge.
        expect(visits[0].updatedAt).toBe('2024-06-01T00:00:00Z');
        expect(visits[0].id).toBe('v1');
    });

    test('a visit keeps the kind of place it was to', async () => {
        await initSync(boundPage({ reply: accountBody({ visits: [cloudTrip({ poiCategory: 'nature' })] }) }));
        expect(storedSection('walk_visits')[0].poiCategory).toBe('nature');
    });

    test('history gets the same gate, without a grafted poiCategory', async () => {
        await initSync(boundPage({
            reply: accountBody({
                history: [cloudTrip({ id: 'bad', startLng: 'not a number' }), cloudTrip({ id: 'h1' })],
            }),
        }));
        const history = storedSection('walk_history');
        expect(history.map((h) => h.id)).toEqual(['h1']);
        // history rows are snapshotSession's shape with no poiCategory —
        // normalizeVisit's visits-only key must not be grafted onto them.
        expect('poiCategory' in history[0]).toBe(false);
    });

    test('favorites and savedLocations are untouched by the trip gate', async () => {
        // A favorite needs only a destination to be usable, so the gate's start
        // and distance requirement must not apply to it. A saved location is
        // {label, value}, so normalizeVisit would reject every one.
        await initSync(boundPage({
            reply: accountBody({
                favorites: [{ id: 'f1', payload: { destLat: 62, destLng: 25, destName: 'Lake' } }],
                savedLocations: [{ id: 's1', label: 'Home', value: '62,25' }],
            }),
        }));
        expect(storedSection('walk_favorites')).toHaveLength(1);
        expect(storedSection('walk_saved_locations')).toHaveLength(1);
    });
});
