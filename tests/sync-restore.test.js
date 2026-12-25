/**
 * Tests for undoing an account adopt that could not be completed.
 *
 * Two ways in: setItem throws while putting the snapshot back (restoreSections
 * returns false and the data-loss toast fires), and the sections land but the
 * consent record cannot be written. The section-overflow switch whose restore
 * succeeds is in sync-apply-failure.test.js.
 */
import { describe, test, expect, vi } from 'vitest';
import {
    installSyncLifecycle, setLocalStorage, serverTrip, seedSync, accountBody, switchPage,
} from './helpers/sync-harness.js';
import { failSetItem } from './helpers/storage-faults.js';
import { installToastStubs } from './helpers/toast-stubs.js';

installSyncLifecycle();

const SECTION_KEYS = ['walk_visits', 'walk_favorites', 'walk_saved_locations', 'walk_history'];

describe('restoreSections failure', () => {
    test('returns false when setItem throws', () => {
        setLocalStorage({ walk_visits: JSON.stringify([{ id: 'local-v' }]) });
        const snap = globalThis.SyncSections.snapshotSections();
        failSetItem((k) => k === 'walk_visits');
        expect(globalThis.SyncSections.restoreSections(snap)).toBe(false);
    });

    test('account switch: restore setItem throw surfaces the data-loss toast', async () => {
        // Same Case 4/5 setup as the successful-rollback test in
        // sync-apply-failure.test.js, but every section write throws — apply fails
        // (so the wipe must roll back) AND restoreSections's raw setItem fails
        // too. That is the remaining data-loss path.
        vi.spyOn(window, 'confirm').mockReturnValue(true);
        const { errors } = installToastStubs();
        seedSync(switchPage({ reply: accountBody({ visits: [{ id: 'server-v' }] }) }));

        const restoreSpy = vi.spyOn(globalThis.SyncSections, 'restoreSections');
        failSetItem((k) => SECTION_KEYS.includes(k));

        await window.WanderSync.init();

        expect(restoreSpy).toHaveReturnedWith(false);
        expect(errors).toContainEqual(
            expect.stringContaining('some local data could not be restored'),
        );
        // onFail → rollbackAdopt: the tentative mossy-fern token is dropped,
        // device stays on the account the (now unrestorable) data belonged to.
        expect(window.WanderSync.getState()).toMatchObject({
            state: 'accepted', username: 'rugged-pine-42', token: 'tok-rp42',
        });
    });
});

describe('consent record cannot be written after the sections landed', () => {
    const LINKED = {
        visits: [serverTrip({ id: 'server-v' })], favorites: [], savedLocations: [],
        history: [serverTrip({ id: 'server-h' })],
    };

    async function adoptWithFailingConsentWrite(page) {
        vi.spyOn(window, 'confirm').mockReturnValue(true);
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const { errors } = installToastStubs();
        seedSync(page);

        const setItem = failSetItem((k) => k === 'walk_cloud_backup');
        await window.WanderSync.init();

        // The download really was applied before the bind failed.
        expect(setItem.mock.calls).toContainEqual(['walk_visits', expect.stringContaining('server-v')]);
        return errors;
    }

    test('account switch puts the previous rows and account back', async () => {
        const page = switchPage({ reply: LINKED });
        const errors = await adoptWithFailingConsentWrite(page);

        expect(localStorage.getItem('walk_visits')).toBe(page.stored.walk_visits);
        expect(localStorage.getItem('walk_history')).toBe(page.stored.walk_history);
        expect(window.WanderSync.getState()).toMatchObject({
            state: 'accepted', username: 'rugged-pine-42', token: 'tok-rp42',
        });
        expect(errors).toContainEqual(expect.stringContaining('your previous data was restored'));
    });

    test('adopt on an empty device leaves it empty and unbound', async () => {
        await adoptWithFailingConsentWrite({ ...switchPage({ reply: LINKED }), stored: {} });

        for (const key of SECTION_KEYS) expect(localStorage.getItem(key)).toBeNull();
        expect(window.WanderSync.getState()).toMatchObject({ state: 'anonymous', username: null, token: null });
    });
});
