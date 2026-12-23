// Cloud-backup sync engine — the auth triple + public API. It owns the
// account/consent state and the authenticated transport; the data-heavy
// sub-concerns live in sibling modules this file composes:
//   • sync-flush.js    — the single-flight backoff flush worker, over the durable
//                        outbox (sync-outbox.js) and the hold for puts refused
//                        while storage is full (sync-quota-hold.js)
//   • sync-sections.js — read/merge/normalize/write of the four synced sections
//   • sync-consent.js  — the stored consent record all tabs share, and following a
//                        change another tab made to it
//   • sync-init.js     — the load-time consent/URL state machine (Cases 1–5)
//   • sync-accept.js   — account creation + the first upload of this device, with
//                        its stored rows repaired by sync-repair.js
//
// Consent-toast hook contract:
//   Register: window.WanderSyncUI = { showConsentToast: function() { return Promise<'accepted'|'declined'> } }
//   showConsentToast() must return a Promise that resolves to 'accepted' or 'declined'.
//   If window.WanderSyncUI?.showConsentToast is not set, requestConsent() falls back to window.confirm().
//
// Load order: net.js (for fetchWithTimeout) + sync-outbox.js + sync-quota-hold.js
// + sync-flush.js + sync-sections.js + sync-consent.js + sync-init.js + sync-repair.js
// + sync-accept.js BEFORE this; this BEFORE app.js.

(function () {
    'use strict';

    var USERNAME_RE = /^[a-z]+-[a-z]+-\d{1,2}$/;
    // One absolute constant, deliberately NOT derived from location.pathname:
    // a page served at /explorer/… calling /wander/api is same-origin, so the
    // CSP's connect-src 'self' already permits it, and one constant cannot
    // drift out of sync with the prefix it was loaded under. nginx keeps an
    // /explorer/api/ proxy anyway, for pages loaded before the rename.
    var API_BASE = '/wander/api';

    // ── Internal state ──────────────────────────────────────────────────────────

    var _state = 'anonymous';   // 'anonymous' | 'accepted' | 'declined'
    var _username = null;
    var _token = null;          // per-account secret; sent as Bearer on every request
    var _holdFlush = false;     // pump parked while init() settles — see there

    // ── Helpers ─────────────────────────────────────────────────────────────────

    // This file is the auth triple's one owner; siblings set it through these two.
    // setToken alone is the tentative-credential step: an adopt sets the token
    // before the download that might yet roll it back, leaving state/username
    // untouched until the account has actually landed.
    function setAuth(state, username, token) {
        _state = state;
        _username = username;
        _token = token;
    }

    function setToken(token) {
        _token = token;
    }

    function fireStateChange() {
        try {
            window.dispatchEvent(new CustomEvent('wander-sync-state-change'));
        } catch (e) {
            // ignore in envs without CustomEvent
        }
    }

    // ── Fetch helpers ────────────────────────────────────────────────────────────

    // Every request path is built from SEGMENTS, never a string the caller
    // concatenated: a segment can carry user-supplied text — an imported visit's
    // id (importVisits takes ids verbatim from an uploaded backup file), or a
    // username read straight out of the URL — and a raw '/' or '..' inside one is
    // normalized by the browser before the request leaves, silently redirecting
    // an authenticated (Bearer-token) write to a different endpoint. Encoding
    // here rather than at each call site is what makes that impossible to forget
    // when a new endpoint is added.
    function apiPath(segments) {
        var encoded = [];
        for (var i = 0; i < segments.length; i++) {
            encoded.push(encodeURIComponent(String(segments[i])));
        }
        return '/' + encoded.join('/');
    }

    // `ms` overrides fetchWithTimeout's default ceiling for a large upload.
    function apiFetch(method, segments, body, ms) {
        var headers = { 'Content-Type': 'application/json' };
        if (_token) { headers['Authorization'] = 'Bearer ' + _token; }
        var opts = {
            method: method,
            headers: headers
        };
        if (body !== undefined) {
            opts.body = JSON.stringify(body);
        }
        // Timeout so a stalled request rejects instead of wedging the flush pump
        // (a hung apiFetch would keep _flushing = true and freeze the outbox).
        // The flush worker's .catch already treats a rejection as a retryable
        // failure, so the abort just triggers its normal backoff-and-retry.
        return fetchWithTimeout(API_BASE + apiPath(segments), opts, ms);
    }

    // ── Consent record ───────────────────────────────────────────────────────────

    var consent = globalThis.createSyncConsent({
        getAuth: function () { return { state: _state, username: _username, token: _token }; },
        setAuth: setAuth,
        isBusy: function () { return _holdFlush || accountCreator.isAccepting(); },
        enqueue: function (entry) { flushWorker.enqueue(entry); },
        onChange: function () {
            if (_state === 'accepted') { flushWorker.resume(); }
            fireStateChange();
        }
    });

    // ── Load-time state machine ──────────────────────────────────────────────────

    // The consent/URL cases live in sync-init.js. It owns no state either: it
    // reads the consent record and the URL, downloads the account, and reports
    // the outcome back through setAuth/setToken.
    var initMachine = globalThis.createSyncInit({
        apiFetch: apiFetch,
        readConsentRecord: consent.read,
        writeConsentRecord: consent.write,
        restoreFromConsent: consent.restore,
        boundElsewhere: consent.boundElsewhere,
        setAuth: setAuth,
        setToken: setToken,
        fireStateChange: fireStateChange,
        readOutbox: function () { return flushWorker.peek(); },
        usernamePattern: USERNAME_RE
    });

    // ── Account creation ─────────────────────────────────────────────────────────

    var accountCreator = globalThis.createSyncAccept({
        apiFetch: apiFetch,
        consent: consent,
        setAuth: setAuth,
        setToken: setToken,
        enqueue: function (entry) { flushWorker.enqueue(entry); },
        fireStateChange: fireStateChange
    });

    // ── Flush worker ─────────────────────────────────────────────────────────────

    // The backoff pump lives in sync-flush.js. It reads none of this
    // module's state directly: getUsername() gates flushing on accepted + a bound
    // username + no init() in progress, and apiFetch carries the Bearer token. It
    // follows the record first: the queue is shared, so after a switch in another
    // tab its entries are no longer for the account this tab remembers.
    var flushWorker = globalThis.createSyncFlushWorker({
        apiFetch: apiFetch,
        getUsername: function () {
            consent.follow();
            return (_state === 'accepted' && !_holdFlush) ? _username : null;
        }
    });

    // ── Online listener ──────────────────────────────────────────────────────────

    // Named rather than inline so _destroy() below can detach it. The page keeps
    // this listener for its whole lifetime; only a test realm — which re-runs this
    // IIFE on one shared window — ever needs to take it back off.
    function handleOnline() { flushWorker.onOnline(); }
    window.addEventListener('online', handleOnline);

    // ── Public API ───────────────────────────────────────────────────────────────

    var WanderSync = {

        // The consent/URL state machine, in sync-init.js. Kept on the public
        // object because init() below wraps it and the tests drive the five cases
        // through it directly.
        _runInit: function () {
            return initMachine.run();
        },

        init: function () {
            var bound = consent.account();
            var previous = bound ? bound.username : null;
            // Hold the pump across the state machine. The Case 2 merge tells stale
            // server rows by what is still queued, and its GET can predate a
            // mutation made while it was in flight; an entry flushed in that window
            // would leave the queue first and the merge would put its row back.
            _holdFlush = true;
            return WanderSync._runInit().finally(function () {
                _holdFlush = false;
            }).then(function (result) {
                // Outbox entries have no owner; flushNext builds the path from the
                // current username. Clear only after a successful bind to a
                // different account. A failed or cancelled switch rolls _username
                // back, so previous === _username and that account's queue stays.
                if (_state === 'accepted' && _username && _username !== previous) {
                    if (previous) { flushWorker.clear(); }
                    consent.forgetMissed();
                } else if (_state === 'accepted' && !consent.boundElsewhere(previous)) {
                    // Changes made while the failed switch was downloading.
                    consent.replayMissed();
                }
                consent.follow();
                // A queue that survived the reload is otherwise pumped only by the
                // next mutation or 'online' event. resume(), not scheduleFlush(0):
                // it also clears a 401/403 stop now that the token is known good.
                if (_state === 'accepted') { flushWorker.resume(); }
                return result;
            });
        },

        getState: function () {
            return {
                state: _state,
                username: _username,
                token: _token,
                // Full private link (with the secret in the fragment) for cross-device access.
                link: (_state === 'accepted' && _username && _token)
                    ? location.origin + '/wander/' + _username + '#t=' + _token
                    : null,
                outboxLength: flushWorker.length()
            };
        },

        requestConsent: function () {
            consent.follow();
            if (_state === 'accepted') { return Promise.resolve('accepted'); }
            if (window.WanderSyncUI && typeof window.WanderSyncUI.showConsentToast === 'function') {
                return window.WanderSyncUI.showConsentToast();
            }
            // Fallback when no WanderSyncUI.showConsentToast hook is registered
            var ok = window.confirm(
                'Save your walks to the cloud?\n\n' +
                'Your visits, favourites, and saved locations will be backed up ' +
                'and accessible on any device via a private link.\n\n' +
                'OK = Back up  |  Cancel = No thanks'
            );
            if (ok) {
                return WanderSync.accept().then(function () { return 'accepted'; });
            } else {
                WanderSync.decline();
                return Promise.resolve('declined');
            }
        },

        accept: function () {
            return accountCreator.accept();
        },

        decline: function () {
            consent.follow();
            if (consent.account()) { return; }
            consent.write({ state: 'declined' });
            _state = 'declined';
            fireStateChange();
        },

        deleteAccount: function () {
            if (!_username) { return Promise.resolve(); }
            var usernameToDelete = _username;
            return apiFetch('DELETE', [usernameToDelete]).then(function (res) {
                if (!res.ok) { throw new Error('DELETE account failed: ' + res.status); }
                // Another tab can have switched accounts during the request, and
                // the record then holds the only copy of that account's token.
                if (consent.boundElsewhere(usernameToDelete)) { consent.follow(); return; }
                consent.clear();
                flushWorker.clear();
                setAuth('anonymous', null, null);
                history.replaceState(null, '', '/wander/');
                fireStateChange();
            });
        },

        mutate: function (section, op, id, data) {
            var entry = { section: section, op: op, id: id, data: data };
            if (accountCreator.hold(entry)) { return; }
            consent.follow();
            // Bound elsewhere here means init() is running, when follow() has to wait.
            if (_state !== 'accepted' || consent.boundElsewhere(_username)) { consent.miss(entry); return; }
            flushWorker.enqueue(entry);
        },

        // Test/inspection hook onto the flush worker's outbox. whenDrained()
        // waits for the queue to empty; it does not itself do the draining.
        _outbox: {
            peek: flushWorker.peek,
            whenDrained: flushWorker.whenDrained
        },

        // Retire this instance: detach the window listeners and make the flush
        // worker inert. Only the test harness calls it — reloading this script in
        // a shared realm otherwise strands every prior instance's 'online' handler
        // and backoff timer on the window, all still pumping the one shared outbox
        // key with their own stale username/token.
        _destroy: function () {
            window.removeEventListener('online', handleOnline);
            consent.destroy();
            flushWorker.destroy();
        }
    };

    window.WanderSync = WanderSync;

}());
