/**
 * Tests for how sync.js reads an account link from the URL — the /wander and
 * legacy /explorer prefixes, the rewrite to /wander, and the paths that are not
 * account links.
 */

import { describe, test, expect, vi } from 'vitest';
import { installSyncLifecycle, initSync, accountBody } from './helpers/sync-harness.js';

installSyncLifecycle();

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
