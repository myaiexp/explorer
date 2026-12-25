// Cloud-backup account creation — create an account and upload this device.
// accept() is the one-time handoff from anonymous to accepted: POST /accounts,
// import all four local sections with their rows repaired (sync-repair.js), then store
// the repaired ids with the consent record and queue what changed during the import.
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
        // import has succeeded nothing else has a copy of them.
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

        // What changed on this device during the import, for each section still stored.
        // Read off storage, which every tab writes, rather than collected as the changes
        // are made: the tab that made one may be closed by now.
        function changesSince(sent) {
            return Sections.DATA_SECTIONS.flatMap(function (section) {
                var stored = Sections.storedSection(section);
                return stored === null ? [] : [Object.assign({ section: section },
                    Repair.settleRows(section, sent[section], stored))];
            });
        }

        // Store the ids the cloud knows the rows by, and the record that binds this
        // device: both or neither. Bound with rows still missing their ids, the next
        // load's merge would drop those rows. Either write may trim old routes to make
        // room, so a failure puts every section back as it was.
        function bindDevice(changes, record) {
            var before = Sections.snapshotSections();
            var stored = changes.every(function (rows) {
                return !rows.changed || Sections.writeSection(rows.section, rows.local);
            });
            if (stored && consent.writeMakingRoom(record)) { return; }
            if (!Sections.restoreSections(before)) {
                console.warn('[sync] could not put back the rows of an abandoned backup');
            }
            throw new Error('Storage is full');
        }

        // No later merge uploads a local-only row, so the changes go through the queue.
        // A put carries its row, as read before anything was trimmed to make room.
        function queueChanges(changes) {
            changes.forEach(function (rows) {
                rows.puts.forEach(function (row) {
                    enqueue({ section: rows.section, op: 'put', id: row.id, data: row });
                });
                rows.deletes.forEach(function (id) {
                    enqueue({ section: rows.section, op: 'delete', id: id });
                });
            });
            consent.forgetMissed();   // the import or the queue has them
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
                    var changes = changesSince(uploaded.sent);
                    bindDevice(changes, record);
                    return { changes: changes, skipped: uploaded.skipped };
                }).catch(function (e) {
                    discardAccount(username);
                    throw e;
                }).then(function (bound) {
                    // Past the rollback: the record is stored, so an error from here on
                    // must not delete the account it names.
                    setAuth('accepted', username, token);
                    queueChanges(bound.changes);
                    // Carry the secret in the fragment so the link itself is the credential.
                    history.replaceState(null, '', '/wander/' + username + '#t=' + token);
                    fireStateChange();
                    return { skipped: bound.skipped };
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
