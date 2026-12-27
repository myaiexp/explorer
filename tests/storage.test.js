// @vitest-environment jsdom
/**
 * Tests for storage.js — the array-backed read/write accessors. jsdom supplies
 * localStorage; storage.js is a non-module browser script, loaded via
 * helpers/load.js's loadScripts('storage'), exposing its helpers on globalThis.
 * Focus: the read/write round-trip symmetry that lets sync-helpers.js's
 * syncedPut/syncedDelete keep the persist-and-mirror invariant in one place.
 */
import { describe, test, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { loadScripts } from './helpers/load.js';
import { failSetItem, quotaError } from './helpers/storage-faults.js';
import { installToastStubs } from './helpers/toast-stubs.js';

beforeAll(() => {
    loadScripts('storage');
});

beforeEach(() => localStorage.clear());
afterEach(() => vi.restoreAllMocks());

// Build N visits, newest last by ISO date, each carrying full route geometry.
function visitsWithGeometry(n) {
    return Array.from({ length: n }, (_, i) => ({
        id: 'v' + i,
        date: `2024-01-01T00:00:${String(i).padStart(2, '0')}Z`,
        routeCoords: [[1, 2], [3, 4]],
        returnRouteCoords: [[5, 6]],
    }));
}

describe('writeStoredArray / readStoredArray', () => {
    test('round-trips an array through localStorage', () => {
        const rows = [{ id: 'a', v: 1 }, { id: 'b', v: 2 }];
        globalThis.writeStoredArray('k', rows);
        expect(localStorage.getItem('k')).toBe(JSON.stringify(rows));
        expect(globalThis.readStoredArray('k')).toEqual(rows);
    });

    test('writing an empty array reads back as empty (not the missing-key default)', () => {
        globalThis.writeStoredArray('k', []);
        expect(globalThis.readStoredArray('k')).toEqual([]);
    });

    test('readStoredArray returns [] for a missing or corrupt key', () => {
        expect(globalThis.readStoredArray('absent')).toEqual([]);
        localStorage.setItem('bad', '{not json');
        expect(globalThis.readStoredArray('bad')).toEqual([]);
    });

    test.each(['null', '{}', '5', '"x"'])('readStoredArray returns [] for valid JSON that is not an array: %s', (raw) => {
        localStorage.setItem('k', raw);
        expect(globalThis.readStoredArray('k')).toEqual([]);
    });
});

describe('writeStoredArray quota handling', () => {
    // Throw QuotaExceededError on the first setItem only, then behave normally —
    // simulates a full store that has room again after the reclaim frees space.
    function throwQuotaOnce() {
        let writes = 0;
        failSetItem(() => ++writes === 1);
    }

    test('writing the visits array compacts it in place when quota is hit', () => {
        const toasts = installToastStubs();
        throwQuotaOnce();
        const ok = globalThis.writeStoredArray('walk_visits', visitsWithGeometry(60));
        expect(ok).toBe(true);
        const after = globalThis.readStoredArray('walk_visits');
        // Newest 50 keep geometry; the 10 oldest are trimmed to metadata-only.
        expect(after.filter(v => v.routeCoords !== null)).toHaveLength(50);
        expect(after.filter(v => v.routeCoords === null)).toHaveLength(10);
        expect(after.find(v => v.id === 'v59').routeCoords).toEqual([[1, 2], [3, 4]]);
        expect(after.find(v => v.id === 'v0').routeCoords).toBeNull();
        expect(after.find(v => v.id === 'v0').returnRouteCoords).toBeNull();
        expect(toasts).toEqual({
            errors: [], warnings: [expect.stringContaining('trimmed old route details')], successes: [],
        });
    });

    test('a full unrelated write (outbox) reclaims space from persisted visits and retries', () => {
        // Persisted visits are the space hog; the outbox write is what overflows.
        localStorage.setItem('walk_visits', JSON.stringify(visitsWithGeometry(60)));
        throwQuotaOnce();
        const ok = globalThis.writeStoredArray('walk_sync_outbox', [{ id: 'x' }]);
        expect(ok).toBe(true);
        expect(globalThis.readStoredArray('walk_sync_outbox')).toEqual([{ id: 'x' }]);
        const after = globalThis.readStoredArray('walk_visits');
        expect(after.filter(v => v.routeCoords === null)).toHaveLength(10);
        expect(after.filter(v => v.routeCoords !== null)).toHaveLength(50);
    });

    test('local trim of persisted visits is not a synced mutation (raw write only)', () => {
        // reclaimVisitGeometry must write straight to localStorage, never through a
        // synced path, so the cloud copy keeps full geometry. The WanderSync mock
        // is here to prove that mutate is never called.
        localStorage.setItem('walk_visits', JSON.stringify(visitsWithGeometry(55)));
        globalThis.WanderSync = { mutate: vi.fn() };
        throwQuotaOnce();
        globalThis.writeStoredArray('walk_sync_outbox', [{ id: 'x' }]);
        expect(globalThis.WanderSync.mutate).not.toHaveBeenCalled();
        delete globalThis.WanderSync;
    });

    test('surfaces an error toast and returns false when quota cannot be reclaimed', () => {
        const { errors } = installToastStubs();
        // Fewer than the keep-threshold of visits → nothing to trim, no recovery.
        localStorage.setItem('walk_visits', JSON.stringify(visitsWithGeometry(3)));
        failSetItem(() => true);
        const ok = globalThis.writeStoredArray('walk_visits', visitsWithGeometry(3));
        expect(ok).toBe(false);
        expect(errors).toHaveLength(1);
    });

    // Trimming freed something, but the one retry overflows too. Callers mirror
    // to the cloud on a true return, so a trim alone must not read as success.
    test.each([
        ['the visits array itself', 'walk_visits', visitsWithGeometry(60)],
        ['another key', 'walk_sync_outbox', [{ id: 'x' }]],
    ])('still full after trimming, writing %s → error toast and false', (_label, key, rows) => {
        const toasts = installToastStubs();
        localStorage.setItem('walk_visits', JSON.stringify(visitsWithGeometry(60)));
        const setItem = failSetItem((k) => k === key);

        expect(globalThis.writeStoredArray(key, rows)).toBe(false);

        expect(setItem.mock.calls.filter(([k]) => k === key)).toHaveLength(2);
        expect(toasts).toEqual({
            errors: [expect.stringContaining('Storage is full')], warnings: [], successes: [],
        });
    });

    // Browsers name a full store differently: Firefox by its own name, older
    // engines only by the legacy DOMException code.
    test.each([
        { name: 'NS_ERROR_DOM_QUOTA_REACHED' },
        { code: 22 },
        { code: 1014 },
    ])('recognises %o as a full store', (form) => {
        const { errors } = installToastStubs();
        failSetItem(() => true, () => Object.assign(new Error('full'), form));
        expect(globalThis.writeStoredArray('k', [1])).toBe(false);
        expect(errors).toEqual([expect.stringContaining('Storage is full')]);
    });

    test('rethrows non-quota setItem errors', () => {
        failSetItem(() => true, () => new Error('disk on fire'));
        expect(() => globalThis.writeStoredArray('k', [1])).toThrow('disk on fire');
    });

    test('rethrows a non-quota error from the retry after trimming, without calling the store full', () => {
        const toasts = installToastStubs();
        let failures = 0;
        failSetItem(() => true, () => (++failures === 1 ? quotaError() : new Error('disk on fire')));
        expect(() => globalThis.writeStoredArray('walk_visits', visitsWithGeometry(60))).toThrow('disk on fire');
        expect(failures).toBe(2);
        expect(toasts).toEqual({ errors: [], warnings: [], successes: [] });
    });
});
