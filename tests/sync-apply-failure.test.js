/**
 * Tests for sync-sections.js when a sync-down cannot be applied — a failed
 * account download, a full or refusing store, and the snapshot/restore that
 * keeps the device's data through an account switch.
 */

import { describe, test, expect, vi } from 'vitest';
import {
    installSyncLifecycle, setLocalStorage, serverTrip, seedSync, accountBody, initSync,
    boundPage, switchPage, storedSection, consentRecord,
} from './helpers/sync-harness.js';
import { failSetItem } from './helpers/storage-faults.js';
import { installToastStubs } from './helpers/toast-stubs.js';

installSyncLifecycle();

// ── account-switch data-loss guard ────────────────────────────────────
// Case 4/5 confirms, then downloads the new account and wipes+populates local
// storage. The wipe is deferred into loadAccount's success path, so a GET that
// fails AFTER the user confirmed (network error or non-ok) must leave the
// device's existing walks/favourites/history exactly as they were — a single
// transient failure must never be permanent data loss. Sibling of the
// success-path wipe test in sync-sections.test.js; this pins the failure path.

describe('account switch: a failed download after confirm preserves local data', () => {

    function expectLocalDataSurvived() {
        // The wipe never ran — both local sections are byte-for-byte intact.
        expect(storedSection('walk_visits')).toEqual([{ id: 'local-v' }]);
        expect(storedSection('walk_history')).toEqual([{ id: 'local-h' }]);
        // The failed switch rolls back to the account this device was already
        // bound to — the one the surviving local data belongs to. No foreign
        // account is bound, and the stored consent record is untouched. (It used
        // to only null the token, leaving the session 'anonymous' while
        // localStorage still said accepted, the same defect the cancel path had.)
        expect(window.WanderSync.getState()).toMatchObject({
            state: 'accepted', username: 'rugged-pine-42', token: 'tok-rp42',
        });
        expect(consentRecord().username).toBe('rugged-pine-42');
    }

    test('non-ok response (500) after confirm: local sections survive, token rolled back', async () => {
        vi.spyOn(window, 'confirm').mockReturnValue(true);
        await initSync(switchPage({ reply: { status: 500 } }));
        expectLocalDataSurvived();
    });

    test('network error after confirm: local sections survive, token rolled back', async () => {
        vi.spyOn(window, 'confirm').mockReturnValue(true);
        await initSync(switchPage({ reply: 'OFFLINE' }));
        expectLocalDataSurvived();
    });
});

// ── section writes are quota-aware ─────────────────────
// mergeSection/populateSection used to call localStorage.setItem raw, skipping
// storage.js's safeSetItem. That made a sync-down — the largest write the app
// ever makes, since the cloud copy retains the full route geometry storage.js
// trims locally — throw straight out of loadAccount's DATA_SECTIONS.forEach,
// where the trailing .catch swallowed it. Both appliers now delegate to
// writeStoredArray, so quota is recovered-or-reported instead of thrown.

describe('quota-full sync-down', () => {
    const SECTION_KEYS = ['walk_visits', 'walk_favorites', 'walk_saved_locations', 'walk_history'];

    // A store with room for the small rows already on the device but not for the
    // fatter server payload: a section write over `limit` bytes throws. This is the
    // shape that matters — a blanket "every write throws" would also block the
    // rollback, which in reality re-writes bytes that demonstrably just fit.
    function quotaCeiling(limit) {
        failSetItem((k, v) => SECTION_KEYS.includes(k) && String(v).length > limit);
    }

    // Server rows padded well past the ceiling; local rows stay far under it.
    // The padding rides on destName, a field normalizeVisit keeps (truncating
    // only past MAX_NAME_LEN) — a junk key would be stripped on the way in and
    // the row would never reach the ceiling.
    const fatVisit = serverTrip({ id: 'server-v', destName: 'x'.repeat(400) });

    test('Case 2 merge: a section that overflows quota is reported, not thrown', async () => {
        const { errors } = installToastStubs();
        seedSync(boundPage({
            stored: { walk_visits: JSON.stringify([{ id: 'local-v' }]) },
            reply: accountBody({ visits: [fatVisit] }),
        }));
        quotaCeiling(200);

        const rendered = vi.fn();
        window.addEventListener('wander-sync-state-change', rendered);
        // A raw setItem would reject this await with QuotaExceededError.
        await expect(window.WanderSync.init()).resolves.toBeUndefined();
        window.removeEventListener('wander-sync-state-change', rendered);

        // storage.js surfaced the full-storage toast rather than failing silently.
        expect(errors).not.toHaveLength(0);
        // Nothing was wiped on this path, so the failed write left the prior value
        // in place — degraded, not lost.
        expect(storedSection('walk_visits')).toEqual([{ id: 'local-v' }]);
        // Still 'accepted', and the UI is still told to re-render: the sections that
        // did land must not be stranded behind a missing state-change event.
        expect(window.WanderSync.getState().state).toBe('accepted');
        expect(rendered).toHaveBeenCalled();
    });

    test('account switch: an apply that overflows quota rolls the wipe back', async () => {
        vi.spyOn(window, 'confirm').mockReturnValue(true);
        const { errors } = installToastStubs();
        seedSync(switchPage({ reply: accountBody({ visits: [fatVisit] }) }));
        quotaCeiling(200);

        await window.WanderSync.init();

        // wipeSections() ran before the failed populate; without the rollback the
        // device would be left erased holding only part of the new account.
        expect(storedSection('walk_visits')).toEqual([{ id: 'local-v' }]);
        expect(storedSection('walk_history')).toEqual([{ id: 'local-h' }]);
        // The switch did not happen: no foreign account is bound, and the device
        // is rolled back onto the account its restored data belongs to.
        expect(window.WanderSync.getState()).toMatchObject({
            state: 'accepted', username: 'rugged-pine-42', token: 'tok-rp42',
        });
        expect(errors).toContainEqual(
            expect.stringContaining('your previous data was restored'),
        );
    });

    test('account switch: an apply that throws rolls the wipe back', async () => {
        vi.spyOn(window, 'confirm').mockReturnValue(true);
        const { errors } = installToastStubs();
        seedSync(switchPage({ reply: accountBody({ visits: [serverTrip({ id: 'server-v' })] }) }));
        failSetItem(
            (k, v) => k === 'walk_visits' && String(v).includes('server-v'),
            () => new DOMException('denied', 'SecurityError'),
        );

        await window.WanderSync.init();

        expect(storedSection('walk_visits')).toEqual([{ id: 'local-v' }]);
        expect(storedSection('walk_history')).toEqual([{ id: 'local-h' }]);
        expect(window.WanderSync.getState()).toMatchObject({
            state: 'accepted', username: 'rugged-pine-42', token: 'tok-rp42',
        });
        expect(errors).toContainEqual(
            expect.stringContaining('your previous data was restored'),
        );
    });

    test('restoreSections puts an absent section back as absent, not as []', () => {
        setLocalStorage({ walk_visits: JSON.stringify([{ id: 'local-v' }]) });
        const snap = globalThis.SyncSections.snapshotSections();
        globalThis.SyncSections.populateSection('history', [{ id: 'server-h' }]);
        expect(globalThis.SyncSections.restoreSections(snap)).toBe(true);
        expect(storedSection('walk_visits')).toEqual([{ id: 'local-v' }]);
        expect(localStorage.getItem('walk_history')).toBeNull();
    });
});
