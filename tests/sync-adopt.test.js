/**
 * Tests for sync.js init when the URL names an account this device is not bound
 * to — the consent prompt, what confirming loads, and what cancelling or a failed
 * download leaves behind.
 */

import { describe, test, expect, vi } from 'vitest';
import {
    installSyncLifecycle, drainFlushPump, serverTrip, initSync, acceptedRecord, accountBody,
    OTHER_ACCOUNT, OUTBOX_KEY, outboxOf, linkPage, switchPage, sentRoutes, storedSection, consentRecord, onStateChange,
} from './helpers/sync-harness.js';

installSyncLifecycle();

// ── WanderSync.init ─────────────────────────────────────────────────────────

describe('WanderSync.init', () => {
    test('URL segment + token fragment with empty localStorage loads after consent', async () => {
        // Adopting a URL-sourced account binds this browser to it, so it requires
        // explicit consent even on an empty device (shared-link hijack guard).
        const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
        await initSync(linkPage({
            reply: accountBody({ visits: [serverTrip({ updatedAt: '2024-01-01T00:00:00Z' })] }),
        }));
        expect(confirmSpy).toHaveBeenCalled();
        expect(confirmSpy.mock.calls[0][0]).toContain('Load shared backup account rugged-pine-42');
        expect(storedSection('walk_visits')).toHaveLength(1);
        expect(window.WanderSync.getState().state).toBe('accepted');
        // The token from the fragment is captured and persisted to the record.
        expect(window.WanderSync.getState().token).toBe('tok-rp42');
        expect(consentRecord().token).toBe('tok-rp42');
    });

    test('URL segment + token on a fresh device: declining consent stays anonymous and uploads nothing', async () => {
        // Security regression: opening someone else's shared link must not
        // silently bind a fresh browser to their account. Declining the prompt
        // issues no request, strips the URL, and leaves the browser anonymous so
        // no future mutation can sync to the link owner's account.
        const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
        const replaceSpy = vi.spyOn(history, 'replaceState');
        await initSync(linkPage({ account: { username: 'evil-acct-1', token: 'tok-evil' } }));
        expect(confirmSpy).toHaveBeenCalled();
        expect(sentRoutes()).toEqual([]);
        expect(replaceSpy).toHaveBeenCalledWith(null, '', '/wander/');
        expect(window.WanderSync.getState()).toMatchObject({ state: 'anonymous', username: null, token: null });
        expect(localStorage.getItem('walk_visits')).toBeNull();
        expect(localStorage.getItem('walk_cloud_backup')).toBeNull();
    });

    test('URL segment with non-empty localStorage prompts confirm; cancel strips URL', async () => {
        const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
        const replaceSpy = vi.spyOn(history, 'replaceState');
        await initSync(linkPage({ stored: { walk_visits: '[{"id":"old"}]' } }));
        expect(confirmSpy).toHaveBeenCalled();
        expect(replaceSpy).toHaveBeenCalledWith(null, '', '/wander/');
        expect(storedSection('walk_visits')).toEqual([{ id: 'old' }]);
        expect(window.WanderSync.getState().state).toBe('anonymous');
    });

    test('URL segment with non-empty localStorage prompts confirm; accept loads server data', async () => {
        vi.spyOn(window, 'confirm').mockReturnValue(true);
        await initSync(linkPage({
            stored: { walk_visits: '[{"id":"old"}]' },
            reply: accountBody({ visits: [serverTrip({ id: 'server-1' })] }),
        }));
        expect(window.WanderSync.getState().state).toBe('accepted');
        expect(storedSection('walk_visits').map((v) => v.id)).toEqual(['server-1']);
    });

    // init Case 3 (no flag, empty storage, URL + token) with a failing GET. _token is
    // set before the fetch; the failure must reset it to null, stay anonymous,
    // populate nothing, and not throw.
    test.each([[{ status: 500 }], ['OFFLINE']])('Case 3: %o after the confirm resets token, stays anonymous, populates nothing', async (reply) => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.spyOn(window, 'confirm').mockReturnValue(true);   // consent to adopt, then the fetch fails
        await expect(initSync(linkPage({ reply }))).resolves.toBeUndefined();
        expect(window.WanderSync.getState()).toMatchObject({ state: 'anonymous', username: null, token: null });
        expect(localStorage.getItem('walk_visits')).toBeNull();
        expect(localStorage.getItem('walk_cloud_backup')).toBeNull();
    });

    // init Case 4/5 with a DIFFERENT stored user builds the 'Switching to account
    // X from Y' confirm message. The accept variant is covered by the account-switch
    // wipe test in sync-sections.test.js; this pins the message,
    // and that cancelling changes nothing on the device but the URL.
    test('Case 4/5: switching accounts shows both usernames; cancel strips URL and loads nothing', async () => {
        const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
        const replaceSpy = vi.spyOn(history, 'replaceState');
        await initSync(switchPage());
        expect(confirmSpy).toHaveBeenCalled();
        expect(confirmSpy.mock.calls[0][0]).toContain('Switching to account mossy-fern-7 from rugged-pine-42');
        // cancel: URL reset, no GET issued, local data preserved
        expect(replaceSpy).toHaveBeenCalledWith(null, '', '/wander/');
        expect(sentRoutes()).toEqual([]);
        expect(storedSection('walk_visits')).toEqual([{ id: 'local-v' }]);
        // …and the device stays bound to the account it already owned. Dropping to
        // 'anonymous' here desynced the session from localStorage,
        // which still said accepted/rugged-pine-42.
        expect(window.WanderSync.getState()).toMatchObject({
            state: 'accepted', username: 'rugged-pine-42', token: 'tok-rp42',
        });
    });

    test('a bound device with no walks is told which account it would leave', async () => {
        const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
        await initSync(switchPage({ stored: { walk_visits: '[]', walk_history: '[]' } }));
        expect(confirmSpy.mock.calls[0][0]).toContain('Switching to account mossy-fern-7 from rugged-pine-42');
    });

    test.each([
        ['an empty device', linkPage],
        ['a device bound to another account', switchPage],
    ])('%s redraws once the account\'s rows are stored', async (_name, page) => {
        vi.spyOn(window, 'confirm').mockReturnValue(true);
        const drawn = [];
        onStateChange(() => drawn.push(storedSection('walk_visits').map(v => v.id)));
        await initSync(page({ reply: accountBody({ visits: [serverTrip({ id: 'server-1' })] }) }));
        expect(drawn).toContainEqual(['server-1']);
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
    ])('adopt prompt discloses the upload and that the page address opens the account: %s', async (_name, stored) => {
        const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
        await initSync(linkPage({ account: OTHER_ACCOUNT, stored }));
        expect(confirmSpy).toHaveBeenCalledOnce();
        expect(confirmSpy.mock.calls[0][0]).toContain(
            'Your walks, favourites, and saved locations on this device will be backed up ' +
            'to this account. Anyone holding its link can read, change, or delete them, and ' +
            'this page’s address is that link, so do not share it.'
        );
    });

    test('Case 4/5 confirm onto a different account drops the previous outbox', async () => {
        vi.spyOn(window, 'confirm').mockReturnValue(true);
        await initSync(switchPage({
            stored: { [OUTBOX_KEY]: outboxOf(['visits', 'put', 'local-v', { id: 'local-v' }]) },
        }));
        await drainFlushPump();
        expect(window.WanderSync.getState()).toMatchObject({
            state: 'accepted', username: 'mossy-fern-7',
        });
        expect(localStorage.getItem(OUTBOX_KEY)).toBeNull();
        expect(sentRoutes()).toEqual(['GET /wander/api/mossy-fern-7']);
    });

    // The user-visible consequence of that state drop: mutate() gates on
    // _state === 'accepted', so a cancelled switch used to silently stop backing
    // up the account the device still owns — for the rest of the session, with no
    // UI signal. Pins the behaviour, not just the state fields.
    test('Case 4/5 cancel: the still-bound account keeps queueing mutations', async () => {
        vi.spyOn(window, 'confirm').mockReturnValue(false);
        await initSync(switchPage());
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
        await initSync(linkPage({
            account: OTHER_ACCOUNT,
            stored: {
                walk_cloud_backup: JSON.stringify({ state: 'declined' }),
                walk_visits: JSON.stringify([{ id: 'local-v' }]),
            },
        }));
        expect(window.WanderSync.getState()).toMatchObject({
            state: 'declined', username: null, token: null,
        });
    });
});
