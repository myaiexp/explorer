/**
 * Tests for cloud-backup-ui.js — the consent toast, answered here or in another
 * tab. The overflow-menu controls are in cloud-backup-ui-menu.test.js.
 */
import { describe, test, expect, vi } from 'vitest';
import { mockFetch, createAccountRoutes, consentRecord } from './helpers/sync-harness.js';
import {
    installCloudBackupUiSuite, errors, successes, warnings, syncMenu, expectAcceptedMenu,
    expectAnonymousMenu,
} from './helpers/cloud-backup-ui-suite.js';
import { CONSENT_KEY, CREATED_RECORD_JSON, otherTabStores } from './helpers/sync-tabs-suite.js';

installCloudBackupUiSuite();

// Enabling backup puts the account's token in the address bar.
const SHARE_REMINDER = ' Share walks with the route’s link button, not this page’s address.';

function toastEl() {
    return document.getElementById('cloudConsentToast');
}

function button(label) {
    return [...toastEl().querySelectorAll('button')].find((b) => b.textContent === label);
}

// ── showConsentToast ─────────────────────────────────────────────────────────

describe('showConsentToast', () => {
    test('load registers WanderSyncUI.showConsentToast', () => {
        expect(window.WanderSyncUI.showConsentToast).toBe(globalThis.showConsentToast);
    });

    test('second call while the toast is open resolves declined without a second node', async () => {
        const first = globalThis.showConsentToast();
        expect(document.querySelectorAll('#cloudConsentToast')).toHaveLength(1);
        await expect(globalThis.showConsentToast()).resolves.toBe('declined');
        expect(document.querySelectorAll('.toast-consent')).toHaveLength(1);
        expect(consentRecord()).toBeNull();
        // First toast still owns the session — Decline it so the timer doesn't leak.
        button('Decline').click();
        await expect(first).resolves.toBe('declined');
    });

    test('says before the choice that the page address will open the backup', async () => {
        const pending = globalThis.showConsentToast();
        expect(toastEl().querySelector('.toast-consent-message').textContent).toContain(
            'This page’s address then becomes the private key to that backup: ' +
            'anyone you send it to can read, change, or delete it.',
        );
        button('Decline').click();
        await pending;
    });

    test('Decline calls WanderSync.decline() and persists declined', async () => {
        const decline = vi.spyOn(window.WanderSync, 'decline');
        const pending = globalThis.showConsentToast();
        button('Decline').click();
        await expect(pending).resolves.toBe('declined');
        expect(decline).toHaveBeenCalledTimes(1);
        expect(consentRecord()).toEqual({ state: 'declined' });
        expect(window.WanderSync.getState().state).toBe('declined');
        expect(toastEl()).toBeNull();
        expectAnonymousMenu();
    });

    test('30s auto-timer calls decline() and persists declined', async () => {
        const decline = vi.spyOn(window.WanderSync, 'decline');
        const pending = globalThis.showConsentToast();
        vi.advanceTimersByTime(29999);
        expect(toastEl()).not.toBeNull();
        expect(decline).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1);
        await expect(pending).resolves.toBe('declined');
        expect(decline).toHaveBeenCalledTimes(1);
        expect(consentRecord()).toEqual({ state: 'declined' });
        expect(toastEl()).toBeNull();
    });

    test('Accept success settles accepted and does not persist declined', async () => {
        mockFetch(createAccountRoutes());
        const decline = vi.spyOn(window.WanderSync, 'decline');
        const pending = globalThis.showConsentToast();
        const acceptBtn = button('Accept');
        const declineBtn = button('Decline');
        acceptBtn.click();
        expect(acceptBtn.textContent).toBe('Saving…');
        expect(acceptBtn.disabled).toBe(true);
        expect(declineBtn.disabled).toBe(true);
        await expect(pending).resolves.toBe('accepted');
        expect(decline).not.toHaveBeenCalled();
        expect(consentRecord()).toMatchObject({
            state: 'accepted', username: 'rugged-pine-42', token: 'tok-rp42',
        });
        expect(successes).toEqual([`Cloud backup enabled.${SHARE_REMINDER}`]);
        expect(toastEl()).toBeNull();
        expectAcceptedMenu('rugged-pine-42');

        // Timer must not fire decline() after a successful Accept.
        vi.advanceTimersByTime(30000);
        expect(decline).not.toHaveBeenCalled();
        expect(window.WanderSync.getState().state).toBe('accepted');
        expectAcceptedMenu('rugged-pine-42');
    });

    test('Accept failure settles declined without calling WanderSync.decline()', async () => {
        mockFetch(createAccountRoutes({ createReply: { status: 500 } }));
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const decline = vi.spyOn(window.WanderSync, 'decline');
        const pending = globalThis.showConsentToast();
        button('Accept').click();
        await expect(pending).resolves.toBe('declined');
        expect(decline).not.toHaveBeenCalled();
        expect(consentRecord()).toBeNull();
        expect(window.WanderSync.getState().state).toBe('anonymous');
        expect(errors).toEqual(['Could not enable cloud backup. Try again later.']);
        expect(toastEl()).toBeNull();
        // Accept-failure never fires a state change (state stays anonymous),
        // so the menu stays at its initial hidden controls — copy/delete
        // must not appear just because the toast settled.
        expect(syncMenu().copy).toBe('none');
        expect(syncMenu().del).toBe('none');
    });

    test('an upload over the size limit says so instead of promising a retry', async () => {
        mockFetch({
            ...createAccountRoutes({ importReply: { status: 413 } }),
            'DELETE /wander/api/rugged-pine-42': { status: 204 },
        });
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const pending = globalThis.showConsentToast();
        button('Accept').click();
        await expect(pending).resolves.toBe('declined');
        expect(errors).toHaveLength(1);
        expect(errors[0]).toMatch(/too large/i);
        expect(errors[0]).not.toMatch(/try again later/i);
    });

    test.each([
        [1, 'Cloud backup enabled. 1 damaged entry could not be backed up and is on this device only.'],
        [2, 'Cloud backup enabled. 2 damaged entries could not be backed up and are on this device only.'],
    ])('says how many rows were left out of the backup (%i)', async (count, message) => {
        localStorage.setItem('walk_visits', JSON.stringify(Array(count).fill({ destName: 'no coordinates' })));
        mockFetch(createAccountRoutes());
        const pending = globalThis.showConsentToast();
        button('Accept').click();
        await expect(pending).resolves.toBe('accepted');
        expect(warnings).toEqual([message + SHARE_REMINDER]);
        expect(successes).toEqual([]);
    });

    test('timer does not decline() while Accept is in flight', async () => {
        const accepting = Promise.withResolvers();
        const decline = vi.spyOn(window.WanderSync, 'decline');
        vi.spyOn(window.WanderSync, 'accept').mockReturnValue(accepting.promise);
        const pending = globalThis.showConsentToast();
        const acceptBtn = button('Accept');
        acceptBtn.click();
        expect(acceptBtn.textContent).toBe('Saving…');
        await vi.advanceTimersByTimeAsync(30000);
        expect(decline).not.toHaveBeenCalled();
        expect(toastEl()).not.toBeNull();
        accepting.resolve();
        await expect(pending).resolves.toBe('accepted');
        expect(successes).toEqual([`Cloud backup enabled.${SHARE_REMINDER}`]);
        expect(consentRecord()).toBeNull(); // accept() was mocked, so no persist
    });
});

// ── toast answered in another tab ────────────────────────────────────────────

describe('consent answered in another tab while the toast is open', () => {
    test.each([['accepted', CREATED_RECORD_JSON], ['declined', JSON.stringify({ state: 'declined' })]])(
        '%s closes it, and its timer leaves the record alone', async (state, record) => {
            const pending = globalThis.showConsentToast();
            otherTabStores(record);
            await expect(pending).resolves.toBe(state);
            expect(toastEl()).toBeNull();
            vi.advanceTimersByTime(30000);
            expect(localStorage.getItem(CONSENT_KEY)).toBe(record);
        });

    test('the timer firing before the event arrives keeps the account', async () => {
        const pending = globalThis.showConsentToast();
        otherTabStores(CREATED_RECORD_JSON, { announce: false });
        vi.advanceTimersByTime(30000);
        await expect(pending).resolves.toBe('accepted');
        expect(localStorage.getItem(CONSENT_KEY)).toBe(CREATED_RECORD_JSON);
        expectAcceptedMenu('rugged-pine-42');
    });

    test('a state change that answers nothing leaves the question open', async () => {
        const pending = globalThis.showConsentToast();
        window.dispatchEvent(new CustomEvent('wander-sync-state-change'));
        expect(toastEl()).not.toBeNull();
        button('Decline').click();
        await expect(pending).resolves.toBe('declined');
    });

    // The record already says declined, so the timer's decline() changes nothing
    // that would close the toast.
    test('reopened after a decline and left alone, it closes as declined', async () => {
        window.WanderSync.decline();
        const pending = globalThis.showConsentToast();
        vi.advanceTimersByTime(30000);
        expect(toastEl()).toBeNull();
        await expect(pending).resolves.toBe('declined');
    });

    test('reopened from the menu after a decline, it stays open until answered', async () => {
        window.WanderSync.decline();
        const pending = globalThis.showConsentToast();
        window.dispatchEvent(new CustomEvent('wander-sync-state-change'));
        expect(toastEl()).not.toBeNull();
        button('Decline').click();
        await expect(pending).resolves.toBe('declined');
    });
});
