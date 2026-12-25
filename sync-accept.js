// Cloud-backup account creation — create an account and upload this device.
// accept() is the one-time handoff from anonymous to accepted: POST /accounts,
// import all four local sections with their rows repaired (sync-repair.js), and once
// the account is bound, bring storage and account back in line (settle()).
//
// It holds no account state — the host injects an authenticated apiFetch, the shared
// consent record, and the two auth setters, so the auth triple
// (_state/_username/_token) keeps a single owner in sync.js.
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
    globalThis.createSyncAccept = function (deps) {
        var apiFetch = deps.apiFetch;
        var consent = deps.consent;
        var setAuth = deps.setAuth;
        var setToken = deps.setToken;
        var fireStateChange = deps.fireStateChange;
        var enqueue = deps.enqueue;
        var Sections = globalThis.SyncSections;
        var Repair = globalThis.SyncRepair;

        var _accepting = false;

        // The import payload, how many rows it leaves out, and what each section held.
        // Writes nothing here: at a full quota a write trims old routes, and until the
        // import has succeeded this device has the only copy of them.
        function preparePayload() {
            var out = { payload: {}, skipped: 0, sent: {} };
            Sections.DATA_SECTIONS.forEach(function (section) {
                var rows = Repair.prepareRows(section, Sections.readSection(section));
                out.payload[section] = rows.upload;
                out.sent[section] = rows.sent;
                out.skipped += rows.skipped;
            });
            return out;
        }

        // Once bound: store the ids the cloud knows the rows by, and queue what changed
        // during the import. No later merge uploads a local-only row. The changes are
        // read off storage, which every tab writes, rather than collected as they are
        // made: the tab that made one may be closed by now.
        function settle(sent) {
            Sections.DATA_SECTIONS.forEach(function (section) {
                var stored = Sections.storedSection(section);
                if (stored === null) { return; }
                var rows = Repair.settleRows(section, sent[section], stored);
                // Not fatal: the next load's merge brings the cloud's ids.
                if (rows.changed && !Sections.writeSection(section, rows.local)) {
                    console.warn('[sync] could not store the repaired ids of ' + section);
                }
                // The puts carry no data: the outbox reads the local row when it sends one.
                rows.puts.forEach(function (id) { enqueue({ section: section, op: 'put', id: id }); });
                rows.deletes.forEach(function (id) { enqueue({ section: section, op: 'delete', id: id }); });
            });
            consent.forgetMissed();   // all of them are in the import or the queue
        }

        // Resolves to what preparePayload returned. async, so a throw while reading
        // local data rejects and is rolled back like a failed request.
        async function uploadSections(username) {
            var prepared = preparePayload();
            var res = await apiFetch('POST', [username, 'import'], prepared.payload, IMPORT_TIMEOUT_MS);
            if (!res.ok) {
                var err = new Error('POST /import failed: ' + res.status);
                err.status = res.status;
                throw err;
            }
            return prepared;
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

                return uploadSections(username).then(function (uploaded) {
                    // Another tab enabled backup during the import. Its record is the
                    // only copy of that token, so this account is the one to give up.
                    if (consent.account()) { throw new Error('Another tab enabled cloud backup first'); }
                    var record = { state: 'accepted', username: username, token: token, created: true };
                    if (!consent.writeMakingRoom(record)) { throw new Error('Storage is full'); }
                    return uploaded;
                }).catch(function (e) {
                    discardAccount(username);
                    throw e;
                }).then(function (uploaded) {
                    // Past the rollback: the record is stored, so an error from here on
                    // must not delete the account it names.
                    setAuth('accepted', username, token);
                    settle(uploaded.sent);
                    // Carry the secret in the fragment so the link itself is the credential.
                    history.replaceState(null, '', '/wander/' + username + '#t=' + token);
                    fireStateChange();
                    return { skipped: uploaded.skipped };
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

        return { accept: accept, isAccepting: function () { return _accepting; } };
    };
}());
