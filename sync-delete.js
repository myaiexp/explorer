// Cloud-backup account removal — delete the account, unbind this device.
//
// It holds no state of its own: the host injects an authenticated apiFetch, the
// shared consent record and the auth accessors, so the auth triple
// (_state/_username/_token) keeps a single owner in sync.js.
//
// Load order: this BEFORE sync.js.

(function () {
    'use strict';

    // deps:
    //   apiFetch(method, segments) → Promise<Response>, Bearer-authenticated
    //   consent          the shared record, from sync-consent.js
    //   getAuth() → { state, username, token }
    //   setAuth(state, username, token)
    //   clearOutbox()
    //   fireStateChange()
    // Returns a function that resolves to
    //   'deleted'       the server removed the account
    //   'disconnected'  the server refused this device's credential (401), so only
    //                   the binding was removed: the account is already gone, or the
    //                   token is wrong. The API answers both alike.
    //   undefined       there was no account
    // and rejects, leaving the binding in place, on any other answer. Local rows are
    // never touched.
    globalThis.createSyncDelete = function (deps) {
        var apiFetch = deps.apiFetch;
        var consent = deps.consent;
        var getAuth = deps.getAuth;
        var setAuth = deps.setAuth;
        var clearOutbox = deps.clearOutbox;
        var fireStateChange = deps.fireStateChange;

        function unbind() {
            consent.clear();
            clearOutbox();
            setAuth('anonymous', null, null);
            history.replaceState(null, '', '/wander/');
            fireStateChange();
        }

        // True when the record holds a credential other than the one the server
        // refused: another tab stored it during the request, or init() is loading a
        // link and has set that link's token. The record is the only copy of its
        // token, so a refusal of a different one must not clear it.
        function refusedAnother(sent) {
            var record = consent.account();
            return consent.boundElsewhere(sent.username) ||
                !!(record && record.token && record.token !== sent.token);
        }

        return function deleteAccount() {
            var sent = getAuth();
            if (!sent.username) { return Promise.resolve(); }
            return apiFetch('DELETE', [sent.username]).then(function (res) {
                var refused = res.status === 401;
                if (!res.ok && !(refused && !refusedAnother(sent))) {
                    if (refused) { consent.follow(); }
                    throw new Error('DELETE account failed: ' + res.status);
                }
                // Another tab can have switched accounts during the request, and
                // the record then holds the only copy of that account's token.
                if (consent.boundElsewhere(sent.username)) { consent.follow(); } else { unbind(); }
                return refused ? 'disconnected' : 'deleted';
            });
        };
    };
}());
