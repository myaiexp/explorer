/**
 * Tests for cloud-backup-ui.js overflow-menu sync controls. updateSyncMenu is
 * what shows or hides Enable / Copy backup link / Delete cloud data.
 */
import { describe, test, expect, vi } from 'vitest';
import { stubClipboard } from './helpers/clipboard-stub.js';
import { mockFetch, setupAccepted, consentRecord } from './helpers/sync-harness.js';
import {
    installCloudBackupUiSuite, errors, successes, warnings, expectAcceptedMenu,
    expectAnonymousMenu,
} from './helpers/cloud-backup-ui-suite.js';

installCloudBackupUiSuite();

test('Enable closes the menu and asks for consent in the toast', () => {
    globalThis.enableCloudBackup();
    expect(globalThis.closeOverflowMenuIfOpen).toHaveBeenCalled();
    expect(document.getElementById('cloudConsentToast')).not.toBeNull();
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
        stubState('anonymous');
        updateSyncMenu();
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
