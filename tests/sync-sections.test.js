/**
 * Tests for sync-sections.js — merging the four synced collections into what is
 * already on the device, the account-switch wipe, and isLocalStorageEmpty.
 *
 * The module is pure local-data shaping with no network of its own. What each
 * test asserts is the section layer's output in localStorage; the state machine
 * around it lives in sync.test.js.
 */

import { describe, test, expect, vi } from 'vitest';
import {
    installSyncLifecycle, setLocalStorage, serverTrip, initSync, accountBody, boundPage,
    linkPage, switchPage, storedSection,
} from './helpers/sync-harness.js';

installSyncLifecycle();

// ── mergeSection last-write-wins + account-switch wipe ─────────────────
// init calls mergeSection from Case 2 (URL matches the stored accepted username →
// GET → merge per section by updatedAt) and from Case 3 (a link adopted onto an
// empty device, merged with the rows saved while it downloads —
// sync-adopt-changes.test.js). These tests drive it through Case 2. Case 4/5
// (another account's link, or local data without an account) never merges:
// confirm → wipe + populate.

describe('mergeSection last-write-wins', () => {
    // Drive a single visits row through init Case 2 with a colliding id, varying
    // only the server row's updatedAt relative to the local row's.
    async function initCase2WithServerVisit(serverVisit) {
        await initSync(boundPage({
            stored: {
                walk_visits: JSON.stringify([
                    { id: '1', updatedAt: '2024-06-01T00:00:00Z', destName: 'local' },
                ]),
            },
            reply: accountBody({ visits: [serverVisit] }),
        }));
        return storedSection('walk_visits');
    }

    test('Branch A: server row older than local → local wins', async () => {
        const merged = await initCase2WithServerVisit(
            serverTrip({ updatedAt: '2024-01-01T00:00:00Z', destName: 'server' }), // older
        );
        expect(merged).toHaveLength(1);
        expect(merged[0].destName).toBe('local');
    });

    test('Branch B: server row updatedAt EQUAL to local → server wins (pins `>=`)', async () => {
        const merged = await initCase2WithServerVisit(
            serverTrip({ updatedAt: '2024-06-01T00:00:00Z', destName: 'server' }), // equal
        );
        // PIN current behavior: mergeSection compares `rowTs >= existingTs`, so a server
        // row with an EQUAL timestamp overwrites the local row (server wins ties).
        // Mutating `>=` → `>` makes this assertion RED.
        expect(merged[0].destName).toBe('server');
    });

    test('Branch C: server row missing updatedAt → treated as epoch 0, local wins', async () => {
        const merged = await initCase2WithServerVisit(
            serverTrip({ destName: 'server' }), // no updatedAt → epoch 0, older than local
        );
        expect(merged[0].destName).toBe('local');
    });

    test.each([
        ['without durations', {}, { routeDuration: 600, returnRouteDuration: 700 }],
        ['with durations of its own', { routeDuration: 61, returnRouteDuration: 71 },
            { routeDuration: 61, returnRouteDuration: 71 }],
    ])('geometry-omitted server row %s does not wipe local polylines', async (_name, serverDurations, kept) => {
        // GET /:username returns metadata-only for old walks. Last-write-wins
        // on the whole row would replace local coords with null on every load.
        const coords = [[60, 25], [60.1, 25.1]];
        const ret = [[60.1, 25.1], [60, 25]];
        await initSync(boundPage({
            stored: {
                walk_visits: JSON.stringify([{
                    id: '1',
                    updatedAt: '2024-06-01T00:00:00Z',
                    destName: 'local',
                    routeCoords: coords,
                    returnRouteCoords: ret,
                    routeDuration: 600,
                    returnRouteDuration: 700,
                }]),
            },
            reply: accountBody({
                visits: [serverTrip({ updatedAt: '2024-06-01T00:00:00Z', destName: 'server', ...serverDurations })],
            }),
        }));
        const merged = storedSection('walk_visits');
        expect(merged[0].destName).toBe('server');
        expect(merged[0].routeCoords).toEqual(coords);
        expect(merged[0].returnRouteCoords).toEqual(ret);
        expect(merged[0]).toMatchObject(kept);
    });

    test('light favorite payload does not wipe local polylines', async () => {
        // GET /:username returns bookmark-sized payloads for old favorites
        // (dest coords, no routeCoords). Last-write-wins on the whole row
        // would drop the route this device still has.
        const coords = [[60, 25], [60.1, 25.1]];
        await initSync(boundPage({
            stored: {
                walk_favorites: JSON.stringify([{
                    id: '1',
                    updatedAt: '2024-06-01T00:00:00Z',
                    destName: 'local',
                    destLat: 60,
                    destLng: 25,
                    routeCoords: coords,
                }]),
            },
            reply: accountBody({
                favorites: [{
                    id: '1',
                    updatedAt: '2024-06-01T00:00:00Z',
                    payload: { destName: 'server', destLat: 60, destLng: 25 },
                }],
            }),
        }));
        const merged = storedSection('walk_favorites');
        expect(merged[0].destName).toBe('server');
        expect(merged[0].routeCoords).toEqual(coords);
    });

    test('server polylines restore a locally-trimmed visit (cloud archive)', async () => {
        const coords = [[60, 25], [60.1, 25.1]];
        await initSync(boundPage({
            stored: {
                walk_visits: JSON.stringify([{
                    id: '1',
                    updatedAt: '2024-06-01T00:00:00Z',
                    destName: 'local',
                    routeCoords: null,
                    returnRouteCoords: null,
                }]),
            },
            reply: accountBody({
                visits: [serverTrip({
                    updatedAt: '2024-06-01T00:00:00Z',
                    destName: 'server',
                    routeCoords: coords,
                    returnRouteCoords: coords,
                })],
            }),
        }));
        const merged = storedSection('walk_visits');
        expect(merged[0].destName).toBe('server');
        expect(merged[0].routeCoords).toEqual(coords);
        expect(merged[0].returnRouteCoords).toEqual(coords);
    });

    test('a newer server route replaces the local one, both legs', async () => {
        const local = [[60, 25], [60.1, 25.1]];
        const server = { routeCoords: [[61, 26], [61.1, 26.1]], returnRouteCoords: [[61.1, 26.1], [61, 26]] };
        await initSync(boundPage({
            stored: {
                walk_visits: JSON.stringify([{
                    id: '1', updatedAt: '2024-06-01T00:00:00Z', routeCoords: local, returnRouteCoords: local,
                }]),
            },
            reply: accountBody({ visits: [serverTrip({ updatedAt: '2024-06-02T00:00:00Z', ...server })] }),
        }));
        expect(storedSection('walk_visits')).toMatchObject([server]);
    });

    test('account switch: different stored username wipes local sections before load', async () => {
        const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
        await initSync(switchPage({
            // Server response deliberately OMITS `history`. If wipeSections() runs
            // before populate, walk_history disappears; if it were skipped, the stale
            // local history row would survive — making this test the wipe discriminator.
            reply: {
                visits: [serverTrip({ id: 'server-v' })], favorites: [], savedLocations: [],
            },
        }));

        expect(confirmSpy).toHaveBeenCalled();
        expect(confirmSpy.mock.calls[0][0]).toContain('Switching to account mossy-fern-7 from rugged-pine-42');
        expect(storedSection('walk_visits').map((v) => v.id)).toEqual(['server-v']);
        // wiped by wipeSections() and never repopulated (server omitted `history`)
        expect(localStorage.getItem('walk_history')).toBeNull();
        expect(window.WanderSync.getState()).toMatchObject({ state: 'accepted', username: 'mossy-fern-7' });
    });
});

describe('mergeSection with junk in local storage', () => {
    // accept() leaves a row it cannot repair on the device, so a null can still be
    // there on the first merge after backup is enabled.
    test('a null local row does not stop the section from merging', () => {
        const local = { id: 'a', label: 'home', value: 'Home St 1' };
        const server = { id: 'b', label: 'work', value: 'Work St 2' };
        setLocalStorage({ walk_saved_locations: JSON.stringify([null, local]) });
        window.SyncSections.mergeSection('savedLocations', [server], []);
        expect(storedSection('walk_saved_locations')).toEqual([local, server]);
    });
});

describe('mergeSection with an id that names an Object.prototype member', () => {
    // SAFE_ID accepts these, so a hand-edited import file can carry them.
    test.each(['__proto__', 'constructor'])('a local row with id %s survives the merge', (id) => {
        const local = { id, destName: 'local' };
        setLocalStorage({ walk_visits: JSON.stringify([local]) });
        window.SyncSections.mergeSection('visits', [], []);
        expect(storedSection('walk_visits')).toEqual([local]);
    });

    test.each(['__proto__', 'constructor'])('a server row with id %s is stored', (id) => {
        const server = { id, label: 'work', value: 'Work St 2' };
        window.SyncSections.mergeSection('savedLocations', [server], []);
        expect(storedSection('walk_saved_locations')).toEqual([server]);
    });
});

// ── isLocalStorageEmpty ───────────────────────────────────────────────────────

describe('isLocalStorageEmpty', () => {
    test('treats a corrupt-JSON section as empty → Case 3 loads the account once confirmed', async () => {
        vi.spyOn(window, 'confirm').mockReturnValue(true);   // Case 3 is consent-gated
        await initSync(linkPage({
            stored: { walk_visits: '{ not valid json' },
            reply: accountBody({ visits: [serverTrip({ id: 'server-1' })] }),
        }));
        expect(window.WanderSync.getState().state).toBe('accepted');
        expect(storedSection('walk_visits').map((v) => v.id)).toEqual(['server-1']);
    });
});
