/**
 * Shared setup for the cloud-backup-ui.js suites (cloud-backup-ui.test.js and
 * cloud-backup-ui-menu.test.js). WanderSync is real (sync harness); the toasts
 * and closeOverflowMenuIfOpen are faked. The three message logs are live
 * bindings, replaced before each test.
 */
import { expect, beforeAll, beforeEach, vi } from 'vitest';
import { loadScripts } from './load.js';
import { installSyncLifecycle } from './sync-harness.js';
import { installToastStubs } from './toast-stubs.js';

export let errors;
export let successes;
export let warnings;

/** Register the sync lifecycle, load the UI script and seed the menu per test. */
export function installCloudBackupUiSuite() {
    installSyncLifecycle();

    let registered;
    beforeAll(() => {
        delete window.WanderSyncUI;
        loadScripts('cloud-backup-ui');
        registered = window.WanderSyncUI;
    });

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
        // intercept requestConsent in other suites; put back what the script registered.
        window.WanderSyncUI = registered;
        vi.useFakeTimers();
    });
}

export function syncMenu() {
    const display = (id) => document.getElementById(id).style.display;
    return {
        status: display('syncStatus'),
        username: document.getElementById('syncUsername').textContent,
        enable: display('enableCloudBackupBtn'),
        copy: display('copyBackupLinkBtn'),
        del: display('deleteCloudDataBtn'),
    };
}

export function expectAcceptedMenu(username) {
    expect(syncMenu()).toEqual({
        status: '', username, enable: 'none', copy: '', del: '',
    });
}

export function expectAnonymousMenu() {
    expect(syncMenu()).toEqual({
        status: 'none', username: '', enable: '', copy: 'none', del: 'none',
    });
}
