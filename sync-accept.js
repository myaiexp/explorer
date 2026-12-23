// Cloud-backup account creation — create an account and upload this device.
// accept() is the one-time handoff from anonymous to accepted: POST /accounts,
// repair the stored rows (sync-repair.js), then import all four local sections
// before the account counts as bound.
//
// It holds the mutations made during that import and no account state — the host
// injects an authenticated apiFetch, the shared consent record, and the two auth
// setters, so the auth triple (_state/_username/_token) keeps a single owner in sync.js.
//
// Load order: sync-sections.js + sync-repair.js BEFORE this (both are read off
// globalThis at construction); this BEFORE sync.js.

(function () {
    'use strict';

    // The import carries every stored polyline (up to 5 MiB), which a slow mobile
    // uplink cannot send inside fetchWithTimeout's default ceiling.
    var IMPORT_TIMEOUT_MS = 120000;

    // deps:
    //   apiFetch(method, segments, body, ms) → Promise<Response>, Bearer-authenticated
    //   consent                          the shared record, from sync-consent.js
    //   setAuth(state, username, token)  replace the whole auth triple
    //   setToken(token)                  set the token alone — the import below
    //                                    needs it, and a failed import rolls it back
    //   enqueue(mutation)                queue a mutation for the bound account
    //   fireStateChange()
    // Returns:
    //   accept()       Promise of { skipped }, resolved once the account is bound;
    //                  skipped counts the local rows the backup could not take. A
    //                  failed import rejects with an Error whose .status is the HTTP
    //                  status, if there was one. When another tab has bound the
    //                  device, now or by the end of the import, it binds to that
    //                  account and resolves with 0.
    //   isAccepting()  true while accept() is setting the auth triple
    //   hold(mutation) true when it took a mutation made during the import, which
    //                  is then queued on success and noted as missed on failure.
    globalThis.createSyncAccept = function (deps) {
        var apiFetch = deps.apiFetch;
        var consent = deps.consent;
        var setAuth = deps.setAuth;
        var setToken = deps.setToken;
        var fireStateChange = deps.fireStateChange;
        var enqueue = deps.enqueue;
        var Sections = globalThis.SyncSections;
        var Repair = globalThis.SyncRepair;

        // The mutations made since the import payload was read, or null when no
        // import is in flight. They are in neither that payload nor the outbox, and
        // no later merge uploads them. Kept in memory because the outbox outlives
        // the page: closing it mid-import abandons this account, and entries left
        // behind would be replayed into the next one.
        var _held = null;
        var _accepting = false;

        function hold(mutation) {
            if (_held === null) { return false; }
            _held.push(mutation);
            return true;
        }

        function takeHeld() {
            var held = _held || [];
            _held = null;
            return held;
        }

        // The import payload, plus how many rows it leaves out. Repaired ids are
        // stored first: a later edit or delete has to name the row the cloud holds.
        function preparePayload() {
            var payload = {};
            var skipped = 0;
            Sections.DATA_SECTIONS.forEach(function (section) {
                var rows = Repair.prepareRows(section, Sections.readSection(section));
                if (rows.changed && !Sections.writeSection(section, rows.local)) {
                    throw new Error('Could not store the repaired ids of ' + section);
                }
                payload[section] = rows.upload;
                skipped += rows.skipped;
            });
            return { payload: payload, skipped: skipped };
        }

        // Resolves to the number of rows left out. async, so a throw while reading or
        // rewriting local data rejects and is rolled back like a failed request.
        async function uploadSections(username) {
            var prepared = preparePayload();
            // Same tick as the read above, so no mutation falls between the two.
            _held = [];
            var res = await apiFetch('POST', [username, 'import'], prepared.payload, IMPORT_TIMEOUT_MS);
            if (!res.ok) {
                var err = new Error('POST /import failed: ' + res.status);
                err.status = res.status;
                throw err;
            }
            return prepared.skipped;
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

        function createAccount(onCreated) {
            return apiFetch('POST', ['accounts']).then(function (res) {
                if (!res.ok) { throw new Error('POST /accounts failed: ' + res.status); }
                return res.json();
            }).then(function (body) {
                var username = body.username;
                var token = body.token;
                onCreated(username);
                // Set the token before the import below — that request is now authenticated.
                setToken(token);

                return uploadSections(username).then(function (skipped) {
                    // Another tab enabled backup during the import. Its record is the
                    // only copy of that token, so this account is the one to give up.
                    if (consent.account()) { throw new Error('Another tab enabled cloud backup first'); }
                    consent.write({ state: 'accepted', username: username, token: token, created: true });
                    return skipped;
                }).catch(function (e) {
                    takeHeld().forEach(consent.miss);
                    discardAccount(username);
                    throw e;
                }).then(function (skipped) {
                    // Past the rollback: the record is stored, so an error from here on
                    // must not delete the account it names.
                    setAuth('accepted', username, token);
                    takeHeld().forEach(enqueue);
                    // Carry the secret in the fragment so the link itself is the credential.
                    history.replaceState(null, '', '/wander/' + username + '#t=' + token);
                    fireStateChange();
                    return { skipped: skipped };
                });
            });
        }

        function accept() {
            consent.follow();
            if (consent.account()) { return Promise.resolve({ skipped: 0 }); }
            var created = null;
            _accepting = true;
            return createAccount(function (username) { created = username; }).then(function (result) {
                _accepting = false;
                consent.forgetMissed();   // the import carried them
                consent.follow();
                return result;
            }, function (e) {
                _accepting = false;
                consent.follow();
                // Backed up after all, by another tab's account.
                if (consent.boundElsewhere(created)) { return { skipped: 0 }; }
                throw e;
            });
        }

        return { accept: accept, hold: hold, isAccepting: function () { return _accepting; } };
    };
}());
