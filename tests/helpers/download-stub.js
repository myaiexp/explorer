// Captures the file export.js's triggerDownload hands to the browser.
import { vi } from 'vitest';

/**
 * Stub what a download needs from the browser: jsdom has no URL.createObjectURL,
 * and following a clicked link is a navigation it does not implement. Returns
 * { name, blob }, the saved file's name and its contents, both null until a
 * download happens. Call it in beforeEach, after vi.restoreAllMocks(), which would
 * remove the click spy.
 */
export function installDownloadStub() {
    const download = { name: null, blob: null };
    URL.createObjectURL = vi.fn((blob) => {
        download.blob = blob;
        return 'blob:stub';
    });
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function () {
        download.name = this.download;
    });
    return download;
}
