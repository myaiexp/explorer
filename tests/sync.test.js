/**
 * Tests for sync.js — the consent/URL state machine and public API.
 *
 * Scope: init's five cases, decline/deleteAccount/requestConsent, and mutate's
 * accepted-state gate. The sibling modules sync.js composes have their own
 * suites — sync-accept.test.js (account creation + first upload), sync-tabs.test.js
 * (deleteAccount racing another tab),
 * sync-flush.test.js (durable outbox + backoff pump) and sync-sections.test.js
 * (merge/normalize/wipe) — so a change to one has one obvious place to look. Realm bootstrap lives in helpers/sync-harness.js.
 */

import { describe, test, expect, vi } from 'vitest';
import {
    installSyncLifecycle, mockFetch, drainFlushPump, setupAnonymous, setupAccepted, serverTrip,
    seedSync, initSync, setLocation, acceptedRecord, accountBody,
} from './helpers/sync-harness.js';
import { jsonResponse } from './helpers/fetch-stub.js';
installSyncLifecycle();

// ── WanderSync.init ─────────────────────────────────────────────────────────

describe('WanderSync.init', () => {
    test('anonymous when no flag and no URL segment', async () => {
        await initSync();
        expect(window.WanderSync.getState().state).toBe('anonymous');
    });

    test('accepted when flag matches URL segment and merges server data', async () => {
        await initSync({
            path: '/wander/rugged-pine-42',
            stored: { walk_cloud_backup: acceptedRecord('rugged-pine-42', 'tok-rp42') },
            routes: { '/wander/api/rugged-pine-42': accountBody() },
        });
        expect(window.WanderSync.getState()).toMatchObject({ state: 'accepted', username: 'rugged-pine-42' });
    });

    test('URL segment + token fragment with empty localStorage loads after consent', async () => {
        // Adopting a URL-sourced account binds this browser to it, so it requires
        // explicit consent even on an empty device (shared-link hijack guard).
        const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
        await initSync({
            path: '/wander/rugged-pine-42',
            hash: '#t=tok-rp42',
            routes: {
                '/wander/api/rugged-pine-42': accountBody({
                    visits: [serverTrip({ updatedAt: '2024-01-01T00:00:00Z' })],
                }),
            },
        });
        expect(confirmSpy).toHaveBeenCalled();
        expect(confirmSpy.mock.calls[0][0]).toContain('Load shared backup account rugged-pine-42');
        expect(JSON.parse(localStorage.getItem('walk_visits'))).toHaveLength(1);
        expect(window.WanderSync.getState().state).toBe('accepted');
        // The token from the fragment is captured and persisted to the record.
        expect(window.WanderSync.getState().token).toBe('tok-rp42');
        expect(JSON.parse(localStorage.getItem('walk_cloud_backup')).token).toBe('tok-rp42');
    });

    test('URL segment + token on a fresh device: declining consent stays anonymous and uploads nothing', async () => {
        // Security regression (audit): opening someone else's shared link must not
        // silently bind a fresh browser to their account. Declining the prompt
        // issues no request, strips the URL, and leaves the browser anonymous so
        // no future mutation can sync to the link owner's account.
        const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
        const replaceSpy = vi.spyOn(history, 'replaceState');
        const fetchSpy = vi.fn();
        global.fetch = fetchSpy;
        await initSync({ path: '/wander/evil-acct-1', hash: '#t=tok-evil' });
        expect(confirmSpy).toHaveBeenCalled();
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(replaceSpy).toHaveBeenCalledWith(null, '', '/wander/');
        expect(window.WanderSync.getState()).toMatchObject({ state: 'anonymous', username: null, token: null });
        expect(localStorage.getItem('walk_visits')).toBeNull();
        expect(localStorage.getItem('walk_cloud_backup')).toBeNull();
    });

    test('URL segment WITHOUT token fragment on a fresh device does NOT auto-load', async () => {
        // No flag, empty localStorage, bare link (no #t=) → no credential, so the
        // app cannot fetch the account. It must stay anonymous and issue no request.
        const fetchSpy = vi.fn();
        global.fetch = fetchSpy;
        await initSync({ path: '/wander/rugged-pine-42' });
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(window.WanderSync.getState().state).toBe('anonymous');
        expect(localStorage.getItem('walk_visits')).toBeNull();
    });

    test('malformed percent-encoded token fragment does not throw; falls through to no-token path', async () => {
        // #t=% / #t=%ZZ throw URIError from decodeURIComponent unless caught —
        // that used to abort WanderSync.init and skip first paint (finding #6222).
        const fetchSpy = vi.fn();
        global.fetch = fetchSpy;
        await expect(initSync({ path: '/wander/rugged-pine-42', hash: '#t=%' })).resolves.toBeUndefined();
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(window.WanderSync.getState().state).toBe('anonymous');
        expect(window.WanderSync.getState().token).toBeNull();
    });

    test('corrupt walk_cloud_backup JSON stays anonymous without throwing or fetching', async () => {
        // Truncated or hand-edited consent blob: JSON.parse throws, readConsentRecord
        // returns null, and init treats the device as anonymous (finding #7927).
        // settings.test.js / storage.test.js pin the same '{not json' shape for
        // their keys; without this, a parse throw here would skip first paint.
        const fetchSpy = vi.fn();
        global.fetch = fetchSpy;
        await expect(initSync({ stored: { walk_cloud_backup: '{not json' } })).resolves.toBeUndefined();
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(window.WanderSync.getState()).toMatchObject({
            state: 'anonymous', username: null, token: null,
        });
    });

    test('URL segment with non-empty localStorage prompts confirm; cancel strips URL', async () => {
        const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
        const replaceSpy = vi.spyOn(history, 'replaceState');
        await initSync({
            path: '/wander/rugged-pine-42',
            hash: '#t=tok-rp42',
            stored: { walk_visits: '[{"id":"old"}]' },
        });
        expect(confirmSpy).toHaveBeenCalled();
        expect(replaceSpy).toHaveBeenCalledWith(null, '', '/wander/');
        expect(JSON.parse(localStorage.getItem('walk_visits'))).toEqual([{ id: 'old' }]);
        expect(window.WanderSync.getState().state).toBe('anonymous');
    });

    test('URL segment with non-empty localStorage prompts confirm; accept loads server data', async () => {
        vi.spyOn(window, 'confirm').mockReturnValue(true);
        await initSync({
            path: '/wander/rugged-pine-42',
            hash: '#t=tok-rp42',
            stored: { walk_visits: '[{"id":"old"}]' },
            routes: {
                '/wander/api/rugged-pine-42': accountBody({ visits: [serverTrip({ id: 'server-1' })] }),
            },
        });
        expect(window.WanderSync.getState().state).toBe('accepted');
        expect(JSON.parse(localStorage.getItem('walk_visits')).map((v) => v.id)).toEqual(['server-1']);
    });

    test('declined flag with no URL segment stays declined', async () => {
        await initSync({ stored: { walk_cloud_backup: JSON.stringify({ state: 'declined' }) } });
        expect(window.WanderSync.getState().state).toBe('declined');
    });

    // init Case 1: accepted flag + no URL segment → silently restore
    // accepted state/username/token with NO network call.
    test('accepted flag with no URL segment restores state and username without fetching', async () => {
        const fetchSpy = vi.fn();
        global.fetch = fetchSpy;
        await initSync({
            stored: { walk_cloud_backup: acceptedRecord('rugged-pine-42', 'tok-rp42') },
        });
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(window.WanderSync.getState()).toMatchObject({
            state: 'accepted', username: 'rugged-pine-42', token: 'tok-rp42',
        });
    });

    // init Case 2 (URL matches stored user) — server returns 500. State is set
    // BEFORE the fetch, so a non-ok GET must leave it 'accepted', skip the merge,
    // and not throw.
    test('Case 2: server 500 during merge keeps accepted state and leaves local data untouched', async () => {
        await expect(initSync({
            path: '/wander/rugged-pine-42',
            stored: {
                walk_cloud_backup: acceptedRecord('rugged-pine-42', 'tok-rp42'),
                walk_visits: JSON.stringify([{ id: 'local-1' }]),
            },
            routes: { '/wander/api/rugged-pine-42': { status: 500 } },
        })).resolves.toBeUndefined();
        expect(window.WanderSync.getState()).toMatchObject({ state: 'accepted', username: 'rugged-pine-42' });
        // merge runs only inside the res.ok branch → local row survives unchanged
        expect(JSON.parse(localStorage.getItem('walk_visits'))).toEqual([{ id: 'local-1' }]);
    });

    // init Case 3 (no flag, empty storage, URL + token) — server 500. _token is
    // set before the fetch; a non-ok GET must reset it to null, stay anonymous,
    // populate nothing, and not throw.
    test('Case 3: server 500 after the confirm resets token, stays anonymous, populates nothing', async () => {
        vi.spyOn(window, 'confirm').mockReturnValue(true);   // consent to adopt, then fetch 500s
        await expect(initSync({
            path: '/wander/rugged-pine-42',
            hash: '#t=tok-rp42',
            routes: { '/wander/api/rugged-pine-42': { status: 500 } },
        })).resolves.toBeUndefined();
        expect(window.WanderSync.getState()).toMatchObject({ state: 'anonymous', username: null, token: null });
        expect(localStorage.getItem('walk_visits')).toBeNull();
        expect(localStorage.getItem('walk_cloud_backup')).toBeNull();
    });

    // init Case 4/5 with a DIFFERENT stored user builds the 'Switching to account
    // X from Y' confirm message. The accept variant is covered by the account-switch
    // wipe test in sync-sections.test.js; this pins the message via the
    // (otherwise-untested) cancel path.
    test('Case 4/5: switching accounts shows both usernames; cancel strips URL and loads nothing', async () => {
        const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
        const replaceSpy = vi.spyOn(history, 'replaceState');
        const fetchSpy = vi.fn();
        global.fetch = fetchSpy;
        await initSync({
            path: '/wander/mossy-fern-7',
            hash: '#t=tok-mf7',
            stored: {
                walk_cloud_backup: acceptedRecord('rugged-pine-42', 'tok-rp42'),
                walk_visits: JSON.stringify([{ id: 'local-v' }]),
            },
        });
        expect(confirmSpy).toHaveBeenCalled();
        expect(confirmSpy.mock.calls[0][0]).toContain('Switching to account mossy-fern-7 from rugged-pine-42');
        // cancel: URL reset, no GET issued, local data preserved
        expect(replaceSpy).toHaveBeenCalledWith(null, '', '/wander/');
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(JSON.parse(localStorage.getItem('walk_visits'))).toEqual([{ id: 'local-v' }]);
        // …and the device stays bound to the account it already owned. Dropping to
        // 'anonymous' here (audit #5426) desynced the session from localStorage,
        // which still said accepted/rugged-pine-42.
        expect(window.WanderSync.getState()).toMatchObject({
            state: 'accepted', username: 'rugged-pine-42', token: 'tok-rp42',
        });
    });

    // Every prompt that can bind this browser to a link's account has to say what
    // binding does: later walks upload there, readable by anyone with the link.
    const localVisits = JSON.stringify([{ id: 'local-v' }]);
    test.each([
        ['an empty device', {}],
        ['local data and no record', { walk_visits: localVisits }],
        ['a declined record and empty storage', { walk_cloud_backup: JSON.stringify({ state: 'declined' }) }],
        ['a switch from another account', {
            walk_cloud_backup: acceptedRecord('rugged-pine-42', 'tok-rp42'), walk_visits: localVisits,
        }],
    ])('adopt prompt discloses the upload and who can read it: %s', async (_name, stored) => {
        const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
        await initSync({ path: '/wander/mossy-fern-7', hash: '#t=tok-mf7', stored });
        expect(confirmSpy).toHaveBeenCalledOnce();
        expect(confirmSpy.mock.calls[0][0]).toContain(
            'Your walks, favourites, and saved locations on this device will be backed up ' +
            'to this account, which anyone holding its link can read.'
        );
    });

    test('Case 4/5 confirm onto a different account drops the previous outbox', async () => {
        vi.spyOn(window, 'confirm').mockReturnValue(true);
        await initSync({
            path: '/wander/mossy-fern-7',
            hash: '#t=tok-mf7',
            stored: {
                walk_cloud_backup: acceptedRecord('rugged-pine-42', 'tok-rp42'),
                walk_visits: JSON.stringify([{ id: 'local-v' }]),
                walk_sync_outbox: JSON.stringify([
                    { section: 'visits', op: 'put', id: 'local-v', data: { id: 'local-v' } },
                ]),
            },
            routes: { '/wander/api/mossy-fern-7': accountBody() },
        });
        await drainFlushPump();
        expect(window.WanderSync.getState()).toMatchObject({
            state: 'accepted', username: 'mossy-fern-7',
        });
        expect(localStorage.getItem('walk_sync_outbox')).toBeNull();
        const urls = global.fetch.mock.calls.map((c) => String(c[0]));
        expect(urls.some((u) => u.includes('/mossy-fern-7/visits/local-v'))).toBe(false);
    });

    // The user-visible consequence of that state drop: mutate() gates on
    // _state === 'accepted', so a cancelled switch used to silently stop backing
    // up the account the device still owns — for the rest of the session, with no
    // UI signal. Pins the behaviour, not just the state fields.
    test('Case 4/5 cancel: the still-bound account keeps queueing mutations', async () => {
        vi.spyOn(window, 'confirm').mockReturnValue(false);
        await initSync({
            path: '/wander/mossy-fern-7',
            hash: '#t=tok-mf7',
            stored: { walk_cloud_backup: acceptedRecord('rugged-pine-42', 'tok-rp42') },
            routes: {},
        });
        window.WanderSync.mutate('visits', 'put', 'v1', { id: 'v1' });
        // Synchronous assertion: enqueue schedules the flush on a microtask, so
        // the entry is still queued here regardless of what the pump does next.
        expect(window.WanderSync.getState().outboxLength).toBe(1);
    });

    // Same rule for a device whose stored decision is 'declined': cancelling a
    // link-sourced switch must leave it declined, not silently anonymous (which
    // would let maybeRequestConsent re-prompt someone who already said no).
    test('Case 4/5 cancel with a declined record stays declined', async () => {
        vi.spyOn(window, 'confirm').mockReturnValue(false);
        await initSync({
            path: '/wander/mossy-fern-7',
            hash: '#t=tok-mf7',
            stored: {
                walk_cloud_backup: JSON.stringify({ state: 'declined' }),
                walk_visits: JSON.stringify([{ id: 'local-v' }]),
            },
        });
        expect(window.WanderSync.getState()).toMatchObject({
            state: 'declined', username: null, token: null,
        });
    });
});

// ── restored backup invisible until reload (audit) ────────────────────────────
// init Case 2's own-device merge rewrites localStorage but historically fired no
// wander-sync-state-change event, so app.js never re-rendered the merged rows —
// a restored backup stayed invisible until a manual reload. The merge path now
// fires the event on success (via loadAccount's onSuccess = fireStateChange) so
// the app.js refreshDataViews hook runs; a failed GET must NOT fire it.

describe('init Case 2 merge fires state-change so the UI re-renders', () => {
    function loadCase2(fetchConfig) {
        return initSync({
            path: '/wander/rugged-pine-42',
            stored: { walk_cloud_backup: acceptedRecord('rugged-pine-42', 'tok-rp42') },
            routes: { '/wander/api/rugged-pine-42': fetchConfig },
        });
    }

    test('own-device merge dispatches wander-sync-state-change on success', async () => {
        const eventSpy = vi.fn();
        window.addEventListener('wander-sync-state-change', eventSpy);
        await loadCase2(accountBody({
            visits: [serverTrip({ id: 'server-1', updatedAt: '2024-06-01T00:00:00Z' })],
        }));
        expect(eventSpy).toHaveBeenCalled();
        window.removeEventListener('wander-sync-state-change', eventSpy);
    });

    test('a failed merge GET does NOT fire state-change (fires only on success)', async () => {
        const eventSpy = vi.fn();
        window.addEventListener('wander-sync-state-change', eventSpy);
        await loadCase2({ status: 500 });
        expect(eventSpy).not.toHaveBeenCalled();
        window.removeEventListener('wander-sync-state-change', eventSpy);
    });
});

// ── WanderSync.mutate — the accepted-state gate ─────────────────────────────
// mutate's only job in this module is the gate; everything past it belongs to the
// flush worker and is covered in sync-flush.test.js.

describe('WanderSync.mutate gating', () => {
    test('no-op when anonymous', async () => {
        setupAnonymous();
        const fetchSpy = vi.fn();
        global.fetch = fetchSpy;
        window.WanderSync.mutate('visits', 'put', 'uuid-1', { id: 'uuid-1' });
        await drainFlushPump();
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(localStorage.getItem('walk_sync_outbox')).toBeNull();
    });

    test('no-op when declined', async () => {
        await initSync({ stored: { walk_cloud_backup: JSON.stringify({ state: 'declined' }) } });
        const fetchSpy = vi.fn();
        global.fetch = fetchSpy;
        window.WanderSync.mutate('visits', 'put', 'uuid-1', { id: 'uuid-1' });
        await drainFlushPump();
        expect(fetchSpy).not.toHaveBeenCalled();
    });
});

// ── WanderSync.decline ─────────────────────────────────────────────────────

describe('WanderSync.decline', () => {
    test('sets declined flag and fires state-change event', () => {
        seedSync();
        const eventSpy = vi.fn();
        window.addEventListener('wander-sync-state-change', eventSpy);
        window.WanderSync.decline();
        expect(window.WanderSync.getState().state).toBe('declined');
        expect(JSON.parse(localStorage.getItem('walk_cloud_backup'))).toEqual({ state: 'declined' });
        expect(eventSpy).toHaveBeenCalled();
        window.removeEventListener('wander-sync-state-change', eventSpy);
    });
});

// ── WanderSync.deleteAccount ───────────────────────────────────────────────

describe('WanderSync.deleteAccount', () => {
    test('clears flag, outbox, strips URL, fires state-change', async () => {
        await setupAccepted('rugged-pine-42');
        localStorage.setItem('walk_sync_outbox', JSON.stringify([{ section: 'visits', op: 'put', id: 'x' }]));
        mockFetch({ 'DELETE /wander/api/rugged-pine-42': { status: 204 } });
        const replaceSpy = vi.spyOn(history, 'replaceState');
        const eventSpy = vi.fn();
        window.addEventListener('wander-sync-state-change', eventSpy);
        await expect(window.WanderSync.deleteAccount()).resolves.toBe('deleted');
        expect(window.WanderSync.getState()).toMatchObject({ state: 'anonymous', username: null, token: null });
        expect(localStorage.getItem('walk_cloud_backup')).toBeNull();
        expect(localStorage.getItem('walk_sync_outbox')).toBeNull();
        expect(replaceSpy).toHaveBeenCalledWith(null, '', '/wander/');
        expect(eventSpy).toHaveBeenCalled();
        window.removeEventListener('wander-sync-state-change', eventSpy);
    });

    test('rejects on server 500 and does not clear local state', async () => {
        await setupAccepted('rugged-pine-42');
        mockFetch({ 'DELETE /wander/api/rugged-pine-42': { status: 500 } });
        await expect(window.WanderSync.deleteAccount()).rejects.toThrow();
        expect(localStorage.getItem('walk_cloud_backup')).not.toBeNull();
        expect(window.WanderSync.getState()).toMatchObject({ state: 'accepted', username: 'rugged-pine-42' });
    });

    test('a 401 unbinds this device, keeps its walks, and reports it as disconnected', async () => {
        await setupAccepted('rugged-pine-42');
        const visits = JSON.stringify([serverTrip({ id: 'mine' })]);
        localStorage.setItem('walk_visits', visits);
        localStorage.setItem('walk_sync_outbox', JSON.stringify([{ section: 'visits', op: 'put', id: 'mine' }]));
        mockFetch({ 'DELETE /wander/api/rugged-pine-42': { status: 401 } });
        const replaceSpy = vi.spyOn(history, 'replaceState');
        await expect(window.WanderSync.deleteAccount()).resolves.toBe('disconnected');
        expect(window.WanderSync.getState()).toMatchObject({ state: 'anonymous', username: null, token: null });
        expect(localStorage.getItem('walk_cloud_backup')).toBeNull();
        expect(localStorage.getItem('walk_sync_outbox')).toBeNull();
        expect(localStorage.getItem('walk_visits')).toBe(visits);
        expect(replaceSpy).toHaveBeenCalledWith(null, '', '/wander/');
    });

    test('a 401 to the token of a link still being loaded keeps the stored account', async () => {
        // An account switch holds the new link's token while it downloads, so the
        // refusal says nothing about the account in the record.
        const stored = acceptedRecord('quiet-lake-7', 'tok-ql7');
        await initSync({
            stored: { walk_cloud_backup: stored },
        });
        setLocation('/wander/rugged-pine-42', '#t=tok-rp42');
        vi.spyOn(window, 'confirm').mockReturnValue(true);
        let answerDownload;
        global.fetch = vi.fn((url, opts) => (opts.method === 'GET'
            ? new Promise((resolve) => { answerDownload = resolve; })
            : Promise.resolve(jsonResponse({}, { status: 401 }))));
        const switching = window.WanderSync.init();
        await expect(window.WanderSync.deleteAccount()).rejects.toThrow(/401/);
        expect(localStorage.getItem('walk_cloud_backup')).toBe(stored);
        answerDownload(jsonResponse({}, { status: 401 }));
        await switching;
        expect(window.WanderSync.getState()).toMatchObject({
            state: 'accepted', username: 'quiet-lake-7', token: 'tok-ql7',
        });
    });

    test('resolves without fetching when anonymous', async () => {
        setupAnonymous();
        const fetchSpy = vi.fn();
        global.fetch = fetchSpy;
        await expect(window.WanderSync.deleteAccount()).resolves.toBeUndefined();
        expect(fetchSpy).not.toHaveBeenCalled();
    });
});

// ── WanderSync.requestConsent ──────────────────────────────────────────────

describe('WanderSync.requestConsent', () => {
    test('falls back to window.confirm when no WanderSyncUI hook', async () => {
        seedSync({
            routes: {
                'POST /wander/api/accounts': { username: 'rugged-pine-42', token: 'tok-rp42' },
                'POST /wander/api/rugged-pine-42/import': { status: 204 },
            },
        });
        vi.spyOn(window, 'confirm').mockReturnValue(true);
        const result = await window.WanderSync.requestConsent();
        expect(result).toBe('accepted');
    });

    test('uses WanderSyncUI.showConsentToast when registered', async () => {
        seedSync();
        window.WanderSyncUI = {
            showConsentToast: vi.fn(() => Promise.resolve('declined')),
        };
        const result = await window.WanderSync.requestConsent();
        expect(window.WanderSyncUI.showConsentToast).toHaveBeenCalled();
        expect(result).toBe('declined');
    });
});

// ── The dual-URL policy ──────────────────────────────────────────────────────

// The app was renamed explorer → wander, and /explorer stays live permanently:
// a cloud-backup bearer travels between devices as /explorer/<username>#t=<token>,
// so a link handed out before the rename has to keep working forever. The rule
// is read either prefix, write only /wander/ — these pin both halves.
describe('legacy /explorer URLs', () => {
    test('an old /explorer account link is still read as an account', async () => {
        // This is how a bearer token reaches a device that has not loaded since
        // the rename. Stop reading the old prefix and the page still loads but
        // silently ignores the account link.
        vi.spyOn(window, 'confirm').mockReturnValue(true);
        await initSync({
            path: '/explorer/rugged-pine-42',
            hash: '#t=tok-rp42',
            routes: { '/wander/api/rugged-pine-42': accountBody() },
        });
        expect(window.WanderSync.getState()).toMatchObject({
            state: 'accepted', username: 'rugged-pine-42', token: 'tok-rp42',
        });
    });

    test('a /wander account link is read as an account', async () => {
        vi.spyOn(window, 'confirm').mockReturnValue(true);
        await initSync({
            path: '/wander/rugged-pine-42',
            hash: '#t=tok-rp42',
            routes: { '/wander/api/rugged-pine-42': accountBody() },
        });
        expect(window.WanderSync.getState()).toMatchObject({
            state: 'accepted', username: 'rugged-pine-42', token: 'tok-rp42',
        });
    });

    test('the address bar is canonicalised to /wander on arrival from /explorer', async () => {
        vi.spyOn(window, 'confirm').mockReturnValue(true);
        const replaceSpy = vi.spyOn(history, 'replaceState');
        await initSync({
            path: '/explorer/rugged-pine-42',
            hash: '#t=tok-rp42',
            routes: { '/wander/api/rugged-pine-42': accountBody() },
        });
        expect(replaceSpy).toHaveBeenCalledWith(null, '', '/wander/rugged-pine-42#t=tok-rp42');
    });

    test('canonicalising rewrites the path only — the hash keeps the token AND any share-link route', async () => {
        // The fragment is not just the credential: share-link.js encodes the
        // whole route into it. Rebuilding the hash from the token alone would
        // destroy a shared route the moment the page loaded.
        vi.spyOn(window, 'confirm').mockReturnValue(true);
        const replaceSpy = vi.spyOn(history, 'replaceState');
        await initSync({
            path: '/explorer/rugged-pine-42',
            hash: '#r=abc123&t=tok-rp42',
            routes: { '/wander/api/rugged-pine-42': accountBody() },
        });
        expect(replaceSpy).toHaveBeenCalledWith(null, '', '/wander/rugged-pine-42#r=abc123&t=tok-rp42');
    });

    test('a /wander arrival is not rewritten', async () => {
        vi.spyOn(window, 'confirm').mockReturnValue(true);
        const replaceSpy = vi.spyOn(history, 'replaceState');
        await initSync({
            path: '/wander/rugged-pine-42',
            hash: '#t=tok-rp42',
            routes: { '/wander/api/rugged-pine-42': accountBody() },
        });
        expect(replaceSpy).not.toHaveBeenCalled();
    });

    test('a shareable account link is always built on /wander', async () => {
        vi.spyOn(window, 'confirm').mockReturnValue(true);
        await initSync({
            path: '/explorer/rugged-pine-42',
            hash: '#t=tok-rp42',
            routes: { '/wander/api/rugged-pine-42': accountBody() },
        });
        // Arrived on the old prefix; the link handed onward is the new one.
        expect(window.WanderSync.getState().link)
            .toBe('https://mase.fi/wander/rugged-pine-42#t=tok-rp42');
    });

    test.each(['/explorers/rugged-pine-42', '/wanderlust/rugged-pine-42'])(
        'the prefix regex does not match the lookalike path %s',
        async (path) => {
            // The alternation needs its slashes — a bare substring test would
            // read both of these as account links and prompt to adopt.
            const confirmSpy = vi.spyOn(window, 'confirm');
            const fetchSpy = vi.fn();
            global.fetch = fetchSpy;
            await initSync({ path, hash: '#t=tok-rp42' });
            expect(confirmSpy).not.toHaveBeenCalled();
            expect(fetchSpy).not.toHaveBeenCalled();
            expect(window.WanderSync.getState().state).toBe('anonymous');
        }
    );

    // The token is in the hash on purpose. A valid username with a token prompts
    // to adopt; these segments fail USERNAME_RE and must not. Dropping the
    // .test() in parseUrlAccount would make every one of them a Case 3 adopt.
    test.each([
        '/wander/ADMIN',
        '/wander/rugged-pine-100',
        '/explorer/..',
    ])(
        'a segment that fails USERNAME_RE is not an account link (%s)',
        async (path) => {
            const confirmSpy = vi.spyOn(window, 'confirm');
            const fetchSpy = vi.fn();
            global.fetch = fetchSpy;
            await initSync({ path, hash: '#t=tok' });
            expect(confirmSpy).not.toHaveBeenCalled();
            expect(fetchSpy).not.toHaveBeenCalled();
            expect(window.WanderSync.getState().state).toBe('anonymous');
        },
    );
});
