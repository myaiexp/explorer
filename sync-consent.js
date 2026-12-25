// Cloud-backup consent record — the one record every tab shares, and how a tab
// follows a change another tab made to it.
//
// walk_cloud_backup in localStorage is { state: 'accepted'|'declined', username?,
// token?, created? }: the user's backup decision plus the account it is bound to.
// It is the only copy of the token (the server issues it once and keeps a hash),
// while the auth triple in sync.js is per-tab memory. So a tab re-reads the record
// before acting on that memory, and never overwrites an account it did not know of.
// `created` marks an account made from this device's own rows, as opposed to one
// loaded from a link.
//
// Load order: sync-sections.js BEFORE this (read off globalThis at construction);
// this BEFORE sync.js.

(function () {
    'use strict';

    // Origin-scoped on https://mase.fi, not path-scoped. XSS anywhere on this
    // origin can read the bearer — accepted same-origin trust: the client must
    // hold plaintext so share-links can put it in the fragment (the API stores
    // only a hash). See server/README.md "Client contract".
    var BACKUP_KEY = 'walk_cloud_backup';

    // deps:
    //   getAuth() → { state, username, token }
    //   setAuth(state, username, token)
    //   isBusy()         true while init() or accept() is settling the auth triple;
    //                    the host calls follow() once it is done
    //   enqueue(mutation)
    //   onChange()       the tab is now bound differently
    globalThis.createSyncConsent = function (deps) {
        var getAuth = deps.getAuth;
        var setAuth = deps.setAuth;
        var isBusy = deps.isBusy;
        var enqueue = deps.enqueue;
        var onChange = deps.onChange;
        var Sections = globalThis.SyncSections;

        // Rows changed while this tab had no account to queue them for, as
        // section → Set of ids. Another tab's accept() uploads the rows as they were
        // when it began, and no later merge uploads local-only rows, so a change made
        // here during that upload has to be queued. That accept() queues what it finds
        // changed in storage when it binds, even by a tab closed since. This covers what
        // it cannot see: a change made later, while this tab was busy and not following.
        var _missed = new Map();

        function read() {
            try {
                var raw = localStorage.getItem(BACKUP_KEY);
                return raw ? JSON.parse(raw) : null;
            } catch (e) {
                return null;
            }
        }

        function write(record) {
            localStorage.setItem(BACKUP_KEY, JSON.stringify(record));
        }

        // For a record whose account has just received this device's rows: when storage
        // is full, trims old routes to make room. False when that is not enough.
        function writeMakingRoom(record) {
            return globalThis.safeSetItem(BACKUP_KEY, JSON.stringify(record));
        }

        function clear() {
            localStorage.removeItem(BACKUP_KEY);
        }

        // The stored record if it binds this device to an account, else null.
        function account() {
            var record = read();
            return record && record.state === 'accepted' && record.username ? record : null;
        }

        // True when the record binds this device to an account other than username.
        function boundElsewhere(username) {
            var record = account();
            return !!record && record.username !== username;
        }

        // Set the auth triple from a consent record. An accepted record must stay
        // accepted: dropping it to anonymous makes mutate() no-op for the rest of
        // the session, so walks stop syncing with no UI signal.
        function restore(record) {
            if (record && record.state === 'accepted') {
                setAuth('accepted', record.username, record.token || null);
                return;
            }
            setAuth((record && record.state === 'declined') ? 'declined' : 'anonymous', null, null);
        }

        function matches(auth, record) {
            if (!record || record.state !== 'accepted') {
                return auth.state === (record && record.state === 'declined' ? 'declined' : 'anonymous');
            }
            // A record without a token says nothing about the one init() took from the link.
            return auth.state === 'accepted' && auth.username === record.username &&
                (!record.token || auth.token === record.token);
        }

        function miss(mutation) {
            if (!_missed.has(mutation.section)) { _missed.set(mutation.section, new Set()); }
            _missed.get(mutation.section).add(String(mutation.id));
        }

        function forgetMissed() { _missed = new Map(); }

        // The missed rows as they are now. The puts carry no data: the outbox reads the
        // local row when it sends one.
        function missedChanges() {
            var changes = [];
            _missed.forEach(function (ids, section) {
                var stored = new Set(Sections.readSection(section).map(function (row) {
                    return row && String(row.id);
                }));
                ids.forEach(function (id) {
                    changes.push({ section: section, op: stored.has(id) ? 'put' : 'delete', id: id });
                });
            });
            return changes;
        }

        function replayMissed() {
            var changes = missedChanges();
            forgetMissed();
            changes.forEach(enqueue);
        }

        // For a device that was empty when it began loading an account from a link:
        // what the account has to be sent once bound. While nothing is bound that is
        // every stored row, whichever tab saved it. Once another tab has loaded the
        // link, storage holds the account's own rows, and that tab queues its changes.
        function unsentChanges() {
            if (account()) { return missedChanges(); }
            return Sections.DATA_SECTIONS.flatMap(function (section) {
                return Sections.readSection(section).filter(function (row) {
                    return row && row.id;
                }).map(function (row) {
                    return { section: section, op: 'put', id: row.id, data: row };
                });
            });
        }

        // Bind this tab to what the stored record says now. A no-op when it already is.
        function follow() {
            if (isBusy()) { return; }
            var auth = getAuth();
            var record = read();
            if (matches(auth, record)) { return; }
            restore(record);
            // The address bar may still name the account this tab was bound to, and a
            // reload there would offer to switch back to it.
            if (auth.username && auth.username !== getAuth().username) {
                history.replaceState(null, '', '/wander/');
            }
            if (getAuth().state === 'accepted') {
                // After a link load the local rows are the cloud's own, some without
                // their geometry; sending those back would erase it there.
                if (record.created) { replayMissed(); } else { forgetMissed(); }
            }
            onChange();
        }

        // key is null when the whole of localStorage was cleared.
        function onStorage(e) {
            if (e.key === BACKUP_KEY || e.key === null) { follow(); }
        }
        window.addEventListener('storage', onStorage);

        return {
            read: read,
            write: write,
            writeMakingRoom: writeMakingRoom,
            clear: clear,
            account: account,
            boundElsewhere: boundElsewhere,
            restore: restore,
            follow: follow,
            miss: miss,
            forgetMissed: forgetMissed,
            replayMissed: replayMissed,
            unsentChanges: unsentChanges,
            destroy: function () { window.removeEventListener('storage', onStorage); }
        };
    };
}());
