/**
 * Tests for the order cloud-synced history is stored in.
 *
 * renderHistorySection shows the first three stored rows as the recent routes, in
 * stored order, so the synced-down section has to be written newest-first. Driven
 * through the init paths that write it: Case 2 merges into local rows, Case 3 into none.
 */

import { describe, test, expect, vi } from 'vitest';
import {
    installSyncLifecycle, serverTrip, initSync, accountBody, boundPage, storedSection,
} from './helpers/sync-harness.js';
import { loadScripts } from './helpers/load.js';

installSyncLifecycle();

const walk = (id, day) => serverTrip({ id, destName: id, date: `2026-05-${day}T10:00:00.000Z` });

const storedIds = () => storedSection('walk_history').map((h) => h.id);

const mergeInto = (local, server) => initSync(boundPage({
    stored: { walk_history: JSON.stringify(local) },
    reply: accountBody({ history: server }),
}));

describe('synced history is stored newest-first', () => {
    test('a merge puts a newer server-only walk above older local ones', async () => {
        await mergeInto(
            [walk('local-04', '04'), walk('local-02', '02')],
            [walk('server-03', '03'), walk('server-05', '05')],
        );
        expect(storedIds()).toEqual(['server-05', 'local-04', 'server-03', 'local-02']);
    });

    test('the merged newest walk is the first recent route, and its row restores it', async () => {
        document.body.innerHTML =
            '<div id="historySection"><ul id="historyList"></ul><button id="historyMoreBtn"></button></div>';
        loadScripts('list-item', 'history');
        globalThis.restoreResult = vi.fn();
        const render = () => window.renderHistorySection();
        window.addEventListener('wander-sync-state-change', render);
        try {
            await mergeInto(
                [walk('local-03', '03'), walk('local-02', '02'), walk('local-01', '01')],
                [walk('server-05', '05')],
            );
            const names = [...document.querySelectorAll('.history-item-name')];
            expect(names.map((n) => n.textContent)).toEqual(['server-05', 'local-03', 'local-02']);
            names[0].click();
            expect(globalThis.restoreResult).toHaveBeenCalledWith(
                expect.objectContaining({ id: 'server-05' }),
            );
        } finally {
            window.removeEventListener('wander-sync-state-change', render);
            delete globalThis.restoreResult;
        }
    });

    test('a local row with an unusable date sorts last instead of scrambling the order', async () => {
        await mergeInto(
            [{ ...walk('undated', '01'), date: undefined }, walk('local-02', '02')],
            [walk('server-03', '03')],
        );
        expect(storedIds()).toEqual(['server-03', 'local-02', 'undated']);
    });

    test('adopting an account on an empty device stores its history newest-first', async () => {
        vi.spyOn(window, 'confirm').mockReturnValue(true);
        const history = [walk('server-01', '01'), walk('server-03', '03'), walk('server-02', '02')];
        await initSync({
            path: '/wander/rugged-pine-42',
            hash: '#t=tok-rp42',
            routes: { '/wander/api/rugged-pine-42': accountBody({ history }) },
        });
        expect(storedIds()).toEqual(['server-03', 'server-02', 'server-01']);
    });
});
