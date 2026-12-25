// Cloud-backup account download — fetch an account's four sections and write them
// to this device, putting the previous rows back when that cannot be completed.
// sync-init.js decides which account, and whether its rows are merged or replace
// the local ones; it says so through the hooks.
//
// Load order: sync-sections.js BEFORE this (read off globalThis at construction);
// this BEFORE sync.js.

(function () {
    'use strict';

    // deps:
    //   apiFetch(method, segments, body) → Promise<Response>, Bearer-authenticated
    // Returns loadAccount(username, hooks) → Promise, resolved once the load has
    // succeeded or been rolled back; it does not reject.
    globalThis.createSyncLoad = function (deps) {
        var apiFetch = deps.apiFetch;
        var Sections = globalThis.SyncSections;

        // Guarded toast — this module owns no DOM of its own and toast.js may not
        // be loaded (unit tests, or before the deferred script runs), so resolve the
        // helper off globalThis at call time and no-op if it isn't there.
        function notifyError(message) {
            if (typeof globalThis.showError === 'function') { globalThis.showError(message); }
        }

        // hooks:
        //   applySection(section, rows) → false on a write that didn't land. Required.
        //   beforeApply()  runs once the download has SUCCEEDED and before any section
        //                  is written.
        //   wipeFirst      remove the local rows after beforeApply. Not done sooner, so
        //                  a failed fetch can't destroy the user's walks before the
        //                  replacement has actually arrived.
        //   onSuccess()    after a successful download (bind + persist consent).
        //   onFail()       on a non-ok response, a network error, an apply that could
        //                  not be completed after a wipe, or an onSuccess that
        //                  threw — roll back the tentative auth state.
        function loadAccount(username, hooks) {
            var applySection = hooks.applySection;
            var beforeApply = hooks.beforeApply;
            var wipeFirst = hooks.wipeFirst;
            var onSuccess = hooks.onSuccess;
            var onFail = hooks.onFail;

            return apiFetch('GET', [username]).then(function (res) {
                if (!res.ok) { if (onFail) { onFail(); } return; }
                return res.json().then(function (data) {
                    // What this device held before the wipe and the writes below, so
                    // a load that fails after this point can be undone.
                    var snapshot = Sections.snapshotSections();
                    function undoApply() {
                        var restored = Sections.restoreSections(snapshot);
                        notifyError(restored
                            ? 'Could not load that account — your previous data was restored.'
                            : 'Could not load that account, and some local data could not be restored.');
                        if (onFail) { onFail(); }
                    }
                    if (beforeApply) { beforeApply(); }
                    if (wipeFirst) { Sections.wipeSections(); }

                    // Apply every section even when one fails. A section that overflows
                    // quota returns false (storage.js has already trimmed what it can and
                    // toasted); aborting the loop there would strand the remaining
                    // sections for no benefit.
                    var applied = true;
                    Sections.DATA_SECTIONS.forEach(function (s) {
                        if (!Array.isArray(data[s])) { return; }
                        try {
                            if (applySection(s, data[s]) === false) { applied = false; }
                        } catch (e) {
                            applied = false;
                            console.warn('[sync] could not apply section ' + s, e);
                        }
                    });

                    // The wipe already ran, so a partial apply here IS data loss.
                    if (!applied && wipeFirst) { undoApply(); return; }
                    if (!applied) {
                        // Nothing was wiped, so a failed write leaves that section's
                        // previous value in place — degraded, not lost. storage.js has
                        // already toasted; carry on so the sections that did land render.
                        console.warn('[sync] account ' + username + ' applied only partially (storage full)');
                    }
                    // Binding writes the consent record, which can hit a full quota.
                    // Unbound, the device must not keep the other account's rows.
                    try {
                        if (onSuccess) { onSuccess(); }
                    } catch (e) {
                        console.warn('[sync] could not bind account ' + username, e);
                        undoApply();
                    }
                });
            }).catch(function (e) {
                // Fetch/JSON failures only — apply and bind errors are handled above, so
                // this does not swallow a data-loss bug as if it were a network blip.
                console.warn('[sync] could not load account ' + username, e);
                if (onFail) { onFail(); }
            });
        }

        return loadAccount;
    };
}());
