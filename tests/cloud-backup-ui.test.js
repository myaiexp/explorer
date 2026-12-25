/**
 * Tests for cloud-backup-ui.js — consent toast and overflow-menu sync controls.
 * WanderSync is real (sync harness); the toasts and
 * closeOverflowMenuIfOpen are faked. updateSyncMenu is what shows or hides
 * Enable / Copy backup link / Delete cloud data.
 */
import { describe, test, expect, beforeAll, beforeEach, vi } from 'vitest';
import { stubClipboard } from './helpers/clipboard-stub.js';
import { loadScripts } from './helpers/load.js';
import {
    installSyncLifecycle, mockFetch, setupAccepted, createAccountRoutes,
} from './helpers/sync-harness.js';
import { installToastStubs } from './helpers/toast-stubs.js';

installSyncLifecycle();

beforeAll(() => {
    loadScripts('cloud-backup-ui');
});

// Enabling backup puts the account's token in the address bar.
const SHARE_REMINDER = ' Share walks with the route’s link button, not this page’s address.';

let errors;
let successes;
let warnings;

beforeEach(() => {
    ({ errors, successes, warnings } = installToastStubs());
    // Match index.html: all three controls start hidden so a missed
    // updateSyncMenu cannot pass as "copy already visible".
    document.body.innerHTML =
        '<div id="syncStatus" style="display:none"><span id="syncUsername"></span></div>' +
        '<button id="enableCloudBackupBtn" style="display:none"></button>' +
        '<button id="copyBackupLinkBtn" style="display:none"></button>' +
        '<button id="deleteCloudDataBtn" style="display:none"></button>';
    globalThis.closeOverflowMenuIfOpen = vi.fn();
    // harness deletes WanderSyncUI each test so the toast hook doesn't
    // intercept requestConsent in other suites; re-bind the real one.
    window.WanderSyncUI = { showConsentToast: globalThis.showConsentToast };
    vi.useFakeTimers();
});

function consentRecord() {
    const raw = localStorage.getItem('walk_cloud_backup');
    return raw ? JSON.parse(raw) : null;
}

function toastEl() {
    return document.getElementById('cloudConsentToast');
}

function button(label) {
    return [...toastEl().querySelectorAll('button')].find((b) => b.textContent === label);
}

function syncMenu() {
    const display = (id) => document.getElementById(id).style.display;
    return {
        status: display('syncStatus'),
        username: document.getElementById('syncUsername').textContent,
        enable: display('enableCloudBackupBtn'),
        copy: display('copyBackupLinkBtn'),
        del: display('deleteCloudDataBtn'),
    };
}

function expectAcceptedMenu(username) {
    expect(syncMenu()).toEqual({
        status: '', username, enable: 'none', copy: '', del: '',
    });
}

function expectAnonymousMenu() {
    expect(syncMenu()).toEqual({
        status: 'none', username: '', enable: '', copy: 'none', del: 'none',
    });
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
        let resolveAccept;
        const decline = vi.spyOn(window.WanderSync, 'decline');
        vi.spyOn(window.WanderSync, 'accept').mockImplementation(
            () => new Promise((resolve) => { resolveAccept = resolve; }),
        );
        const pending = globalThis.showConsentToast();
        const acceptBtn = button('Accept');
        acceptBtn.click();
        expect(acceptBtn.textContent).toBe('Saving…');
        await vi.advanceTimersByTimeAsync(30000);
        expect(decline).not.toHaveBeenCalled();
        expect(toastEl()).not.toBeNull();
        resolveAccept();
        await expect(pending).resolves.toBe('accepted');
        expect(successes).toEqual([`Cloud backup enabled.${SHARE_REMINDER}`]);
        expect(consentRecord()).toBeNull(); // accept() was mocked, so no persist
    });
});

// ── toast answered in another tab ────────────────────────────────────────────

describe('consent answered in another tab while the toast is open', () => {
    const OTHER = { state: 'accepted', username: 'rugged-pine-42', token: 'tok-rp42', created: true };
    function otherTabStores(record) {
        localStorage.setItem('walk_cloud_backup', JSON.stringify(record));
        window.dispatchEvent(new StorageEvent('storage', { key: 'walk_cloud_backup' }));
    }

    test.each([['accepted', OTHER], ['declined', { state: 'declined' }]])(
        '%s closes it, and its timer leaves the record alone', async (state, record) => {
            const pending = globalThis.showConsentToast();
            otherTabStores(record);
            await expect(pending).resolves.toBe(state);
            expect(toastEl()).toBeNull();
            vi.advanceTimersByTime(30000);
            expect(consentRecord()).toEqual(record);
        });

    test('the timer firing before the event arrives keeps the account', async () => {
        const pending = globalThis.showConsentToast();
        localStorage.setItem('walk_cloud_backup', JSON.stringify(OTHER));
        vi.advanceTimersByTime(30000);
        await expect(pending).resolves.toBe('accepted');
        expect(consentRecord()).toEqual(OTHER);
        expectAcceptedMenu('rugged-pine-42');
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

// ── copyBackupLink ───────────────────────────────────────────────────────────

describe('copyBackupLink', () => {
    test('with a link copies the secret-token URL', async () => {
        await setupAccepted('rugged-pine-42');
        const writeText = vi.fn(() => Promise.resolve());
        stubClipboard(writeText);
        globalThis.copyBackupLink();
        expect(globalThis.closeOverflowMenuIfOpen).toHaveBeenCalled();
        expect(writeText).toHaveBeenCalledWith(
            'https://mase.fi/wander/rugged-pine-42#t=tok-rugged-pine-42',
        );
        await writeText.mock.results[0].value;
        expect(successes).toEqual([
            'Backup link copied — open it on any device to restore your data.',
        ]);
    });

    test('without a link toasts an error and does not touch the clipboard', () => {
        const writeText = vi.fn();
        stubClipboard(writeText);
        globalThis.copyBackupLink();
        expect(globalThis.closeOverflowMenuIfOpen).toHaveBeenCalled();
        expect(writeText).not.toHaveBeenCalled();
        expect(errors).toEqual(['No backup link available.']);
    });

    test('clipboard rejection toasts a copy-failed error', async () => {
        await setupAccepted('rugged-pine-42');
        const writeText = vi.fn(() => Promise.reject(new Error('denied')));
        stubClipboard(writeText);
        globalThis.copyBackupLink();
        await writeText.mock.results[0].value.catch(() => {});
        expect(errors).toEqual(['Failed to copy link.']);
    });
});

// ── confirmDeleteCloudData ───────────────────────────────────────────────────

describe('confirmDeleteCloudData', () => {
    test('cancel leaves the account in place', async () => {
        await setupAccepted('rugged-pine-42');
        vi.spyOn(window, 'confirm').mockReturnValue(false);
        const del = vi.spyOn(window.WanderSync, 'deleteAccount');
        globalThis.confirmDeleteCloudData();
        expect(globalThis.closeOverflowMenuIfOpen).toHaveBeenCalled();
        expect(del).not.toHaveBeenCalled();
        expect(window.WanderSync.getState().state).toBe('accepted');
    });

    test('confirm calls deleteAccount and toasts success', async () => {
        await setupAccepted('rugged-pine-42');
        vi.spyOn(window, 'confirm').mockReturnValue(true);
        mockFetch({ 'DELETE /wander/api/rugged-pine-42': { status: 204 } });
        const del = vi.spyOn(window.WanderSync, 'deleteAccount');
        globalThis.confirmDeleteCloudData();
        expect(del).toHaveBeenCalledTimes(1);
        await del.mock.results[0].value;
        expect(window.WanderSync.getState().state).toBe('anonymous');
        expect(consentRecord()).toBeNull();
        expect(successes).toEqual(['Cloud data deleted.']);
        expectAnonymousMenu();
    });

    test('a DELETE that returns 401 says the device was disconnected and offers Enable', async () => {
        await setupAccepted('rugged-pine-42');
        vi.spyOn(window, 'confirm').mockReturnValue(true);
        mockFetch({ 'DELETE /wander/api/rugged-pine-42': { status: 401 } });
        const del = vi.spyOn(window.WanderSync, 'deleteAccount');
        globalThis.confirmDeleteCloudData();
        await del.mock.results[0].value;
        expect(successes).toEqual([]);
        expect(errors).toEqual([]);
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toMatch(/disconnected/i);
        expect(warnings[0]).not.toMatch(/deleted/i);
        expect(consentRecord()).toBeNull();
        expectAnonymousMenu();
    });

    test('a DELETE that returns 500 toasts the failure and keeps the account', async () => {
        await setupAccepted('rugged-pine-42');
        vi.spyOn(window, 'confirm').mockReturnValue(true);
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        mockFetch({ 'DELETE /wander/api/rugged-pine-42': { status: 500 } });
        const del = vi.spyOn(window.WanderSync, 'deleteAccount');
        globalThis.confirmDeleteCloudData();
        await expect(del.mock.results[0].value).rejects.toThrow(/DELETE account failed: 500/);
        expect(errors).toEqual(['Could not delete cloud data. Try again later.']);
        expect(successes).toEqual([]);
        expect(window.WanderSync.getState().state).toBe('accepted');
    });
});

// ── updateSyncMenu ───────────────────────────────────────────────────────────

describe('updateSyncMenu', () => {
    function stubState(state, username = null) {
        vi.spyOn(window.WanderSync, 'getState').mockReturnValue({
            state, username, token: null, link: null,
        });
    }

    test('accepted shows copy-link and delete, hides enable, paints username', () => {
        stubState('accepted', 'rugged-pine-42');
        updateSyncMenu();
        expectAcceptedMenu('rugged-pine-42');
    });

    test.each(['anonymous', 'declined'])(
        '%s hides copy-link and delete, shows enable, clears username',
        (state) => {
            stubState(state, 'stale-user');
            updateSyncMenu();
            expectAnonymousMenu();
        },
    );
});
