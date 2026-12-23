// Cloud-backup account creation — create an account and upload this device.
// accept() is the one-time handoff from anonymous to accepted: POST /accounts,
// give any id-less saved location a UUID, then import all four local sections
// before the account counts as bound. Nothing else in sync.js calls into it.
//
// Like sync-init.js it holds no state of its own — the host injects an
// authenticated apiFetch, the consent-record writer, and the two auth setters,
// so the auth triple (_state/_username/_token) keeps a single owner in sync.js.
//
// Load order: sync-sections.js BEFORE this (the section helpers are read off
// globalThis.SyncSections at construction); this BEFORE sync.js.

(function () {
    'use strict';

    // The import carries every stored polyline (up to 5 MiB), which a slow mobile
    // uplink cannot send inside fetchWithTimeout's default ceiling.
    var IMPORT_TIMEOUT_MS = 120000;

    // deps:
    //   apiFetch(method, segments, body, ms) → Promise<Response>, Bearer-authenticated
    //   writeConsentRecord(obj)
    //   setAuth(state, username, token)  replace the whole auth triple
    //   setToken(token)                  set the token alone — the import below
    //                                    needs it, and a failed import rolls it back
    //   fireStateChange()
    // Returns accept(): Promise that resolves once the account is bound. A failed
    // import rejects with an Error whose .status is the HTTP status, if there was one.
    globalThis.createSyncAccept = function (deps) {
        var apiFetch = deps.apiFetch;
        var writeConsentRecord = deps.writeConsentRecord;
        var setAuth = deps.setAuth;
        var setToken = deps.setToken;
        var fireStateChange = deps.fireStateChange;
        var Sections = globalThis.SyncSections;

        // async, so a throw while reading or rewriting local data rejects and is
        // rolled back like a failed request.
        async function uploadSections(username) {
            // Assign missing UUIDs to savedLocations
            var locs = Sections.readSection('savedLocations');
            var changed = false;
            locs.forEach(function (loc) {
                if (!loc.id) {
                    loc.id = crypto.randomUUID();
                    changed = true;
                }
            });
            if (changed) {
                Sections.writeSection('savedLocations', locs);
            }

            var res = await apiFetch('POST', [username, 'import'], {
                visits: Sections.readSection('visits'),
                favorites: Sections.readSection('favorites'),
                savedLocations: Sections.readSection('savedLocations'),
                history: Sections.readSection('history')
            }, IMPORT_TIMEOUT_MS);
            if (!res.ok) {
                var err = new Error('POST /import failed: ' + res.status);
                err.status = res.status;
                throw err;
            }
        }

        // The token is issued once and never recorded on a failed accept, so the
        // account would be an unreachable row. Best effort, not awaited: the caller
        // should hear about the import failure now, not after a second timeout.
        // apiFetch reads the token when called, so clearing it afterwards is safe.
        function discardAccount(username) {
            apiFetch('DELETE', [username]).then(function (res) {
                if (!res.ok) { throw new Error('DELETE account failed: ' + res.status); }
            }).catch(function (e) {
                console.warn('Could not remove the unused backup account', e);
            });
            setToken(null);
        }

        return function accept() {
            return apiFetch('POST', ['accounts']).then(function (res) {
                if (!res.ok) { throw new Error('POST /accounts failed: ' + res.status); }
                return res.json();
            }).then(function (body) {
                var username = body.username;
                var token = body.token;
                // Set the token before the import below — that request is now authenticated.
                setToken(token);

                return uploadSections(username).then(function () {
                    writeConsentRecord({ state: 'accepted', username: username, token: token });
                }).catch(function (e) {
                    discardAccount(username);
                    throw e;
                }).then(function () {
                    // Past the rollback: the record is stored, so an error from here on
                    // must not delete the account it names.
                    setAuth('accepted', username, token);
                    // Carry the secret in the fragment so the link itself is the credential.
                    history.replaceState(null, '', '/wander/' + username + '#t=' + token);
                    fireStateChange();
                });
            });
        };
    };
}());
