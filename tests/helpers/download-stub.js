// Captures the file export.js's triggerDownload hands to the browser.
import { vi } from 'vitest';

/**
 * Stub what a download needs from the browser: jsdom has no URL.createObjectURL,
 * and following a clicked link is a navigation it does not implement. Returns
 * { name, blob }, the saved file's name and the contents the clicked link points
 * at, both null until a download happens. Call it in beforeEach, after vi.restoreAllMocks(), which would
 * remove the click spy.
 */
export function installDownloadStub() {
    const download = { name: null, blob: null };
    let created = null;
    URL.createObjectURL = vi.fn((blob) => {
        created = blob;
        return 'blob:stub';
    });
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function () {
        download.name = this.download;
        download.blob = this.href === 'blob:stub' ? created : null;
    });
    return download;
}
