/**
 * Tests for opening an account link that carries no usable token.
 *
 * Without the token there is no account to load, so the page must neither fetch
 * nor ask the user to replace what this device holds. confirm() answers yes here:
 * jsdom's own returns undefined, which reads as "declined" and would let a prompt
 * go unnoticed.
 */
import { describe, test, expect, beforeEach, vi } from 'vitest';
import { installSyncLifecycle, initSync, acceptedRecord } from './helpers/sync-harness.js';

installSyncLifecycle();

let confirmSpy;
let fetchSpy;

beforeEach(() => {
    confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    fetchSpy = vi.fn();
    global.fetch = fetchSpy;
});

// '#t=%' is bad percent-encoding: decodeURIComponent throws on it, and an uncaught
// throw in init would skip first paint.
describe.each([
    ['no token fragment', undefined],
    ['a malformed token fragment', '#t=%'],
])('an account link with %s', (_name, hash) => {
    test('on a fresh device: no prompt, no request, stays anonymous', async () => {
        await initSync({ path: '/wander/rugged-pine-42', hash });

        expect(confirmSpy).not.toHaveBeenCalled();
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(window.WanderSync.getState()).toMatchObject({ state: 'anonymous', token: null });
        expect(localStorage.getItem('walk_visits')).toBeNull();
    });

    test('on a device bound to another account: no prompt, no request, stays bound', async () => {
        const visits = JSON.stringify([{ id: 'local-v' }]);
        await initSync({
            path: '/wander/rugged-pine-42',
            hash,
            stored: { walk_cloud_backup: acceptedRecord('mossy-fern-7', 'tok-mf7'), walk_visits: visits },
        });

        expect(confirmSpy).not.toHaveBeenCalled();
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(window.WanderSync.getState()).toMatchObject({
            state: 'accepted', username: 'mossy-fern-7', token: 'tok-mf7',
        });
        expect(localStorage.getItem('walk_visits')).toBe(visits);
    });
});

test('a bound device whose record has no token offers no link to copy', async () => {
    await initSync({ stored: { walk_cloud_backup: JSON.stringify({ state: 'accepted', username: 'rugged-pine-42' }) } });

    // A link ending in #t=null would open nothing on the other device.
    expect(window.WanderSync.getState()).toMatchObject({
        state: 'accepted', username: 'rugged-pine-42', token: null, link: null,
    });
});
