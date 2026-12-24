// Flush pump for cloud-backup mutations — a single-flight worker with exponential
// backoff that sends the entries sync-outbox.js stores. It holds no account/consent
// state of its own — the host injects an authenticated apiFetch and a getUsername()
// accessor (null ⇒ not syncable yet), so the worker reads nothing of sync.js's
// internals.
//
// Load order: sync-outbox.js + sync-quota-hold.js BEFORE this; this BEFORE sync.js — sync.js's IIFE builds
// the worker at load time (to wire the 'online' listener to it).

(function () {
    'use strict';

    var BACKOFF_STEPS = [1000, 2000, 4000, 8000, 16000, 60000];

    var RETRY_AFTER_DEFAULT_S = 5;
    var RETRY_AFTER_MAX_S = 3600;

    var Outbox = globalThis.SyncOutbox;

    // The URL segment for a section. Mapped at send time, not at enqueue, so an
    // entry already sitting in a durable queue reaches the right route too.
    function sectionRoute(section) {
        return section === 'savedLocations' ? 'saved-locations' : section;
    }

    function nextBackoff(current) {
        for (var i = 0; i < BACKOFF_STEPS.length; i++) {
            if (current < BACKOFF_STEPS[i]) { return BACKOFF_STEPS[i]; }
        }
        return BACKOFF_STEPS[BACKOFF_STEPS.length - 1];
    }

    // The wait after a 429. A header that is not a positive number of seconds (an
    // HTTP-date, 0) gets the default, and a huge one is capped: scheduleFlush
    // retries at once on NaN or 0, as setTimeout does past 2^31-1 ms.
    function retryAfterMs(header) {
        var seconds = parseInt(header, 10);
        if (!(seconds > 0)) { seconds = RETRY_AFTER_DEFAULT_S; }
        return Math.min(seconds, RETRY_AFTER_MAX_S) * 1000;
    }

    // deps:
    //   apiFetch(method, segments, body) → Promise<Response>  (Bearer token; encodes
    //                                                          each path segment)
    //   getUsername() → string | null                         (null when not accepted)
    function createSyncFlushWorker(deps) {
        var apiFetch = deps.apiFetch;
        var getUsername = deps.getUsername;

        var _flushing = false;
        var _backoffMs = 0;
        var _backoffTimer = null;
        var _flushWaiters = [];   // resolve callbacks awaiting a fully-drained outbox
        var _destroyed = false;   // retired instance — see destroy()
        // Auth hard-stop (401/403): leave the queue intact, stop scheduling, and
        // toast once until the host rebinds consent and calls resume().
        var _authBlocked = false;
        var _authNotified = false;
        var quota = globalThis.createSyncQuotaHold();

        // The pump's only entry point: run flushNext after delayMs (0 ⇒ next
        // microtask). Every caller — enqueue, the post-request reschedule, the
        // online handler, the host's load-time nudge — goes through this, so
        // there is one place where a flush can start. An auth block freezes the
        // pump without dropping entries.
        function scheduleFlush(delayMs) {
            if (_destroyed || _authBlocked) { return; }
            if (_backoffTimer !== null) { return; }
            if (delayMs > 0) {
                _backoffTimer = setTimeout(function () {
                    _backoffTimer = null;
                    flushNext();
                }, delayMs);
            } else {
                // Use a microtask so callers finish before we start
                Promise.resolve().then(flushNext);
            }
        }

        // Clear an auth hard-stop and re-arm the pump. Called by the host after
        // consent is re-bound (fresh token / re-init to accepted); also the
        // right entry for a load-time drain once auth is known good.
        function resume() {
            if (_destroyed) { return; }
            _authBlocked = false;
            _authNotified = false;
            scheduleFlush(0);
        }

        // Resolve any pending whenDrained() promises once the queue is fully
        // drained and no request is in flight. This is the event-based completion signal.
        function settleFlushWaiters() {
            if (_flushing) { return; }
            if (Outbox.read().length > 0) { return; }
            var waiters = _flushWaiters;
            _flushWaiters = [];
            for (var i = 0; i < waiters.length; i++) { waiters[i](); }
        }

        // Remove the entry just processed, then either reschedule for the next one
        // or signal flush completion. landed ⇒ the server applied it, which also
        // retires any held put for the same row.
        function finishEntry(entry, landed) {
            // If the removal can't be persisted, localStorage still holds the
            // processed entry. Back off rather than scheduleFlush(0): a tight
            // retry would re-send the same entry forever (HTTP succeeds, removal
            // fails, re-arm) and OOM the page. PUT/DELETE are idempotent so a
            // later attempt is safe; waiters stay pending until the removal lands.
            if (!Outbox.remove(entry, landed)) { retryLater(); return; }
            if (Outbox.read().length > 0) {
                scheduleFlush(0);
            } else {
                quota.drained();
            }
            settleFlushWaiters();
        }

        // Send exactly ONE entry and reschedule for the next one on completion.
        // Calling it twice concurrently is a no-op by the _flushing guard.
        function flushNext() {
            if (_destroyed || _flushing || _authBlocked) { return; }
            if (!getUsername() || !quota.next()) { settleFlushWaiters(); return; }
            _flushing = true;
            var sending = Outbox.withLock(sendNext);
            if (sending) { sending.catch(retryLater); }
        }

        function retryLater() {
            _flushing = false;
            _backoffMs = nextBackoff(_backoffMs);
            scheduleFlush(_backoffMs);
        }

        // Runs with the flush lock held. Username and entry are read here because
        // the wait for the lock can outlast either of them.
        function sendNext() {
            var username = _destroyed ? null : getUsername();
            var entry = username ? quota.next() : undefined;
            if (!entry) {
                _flushing = false;
                settleFlushWaiters();
                return undefined;
            }

            var isDelete = entry.op === 'delete';
            var body = isDelete ? undefined : Outbox.payloadOf(entry);
            if (!isDelete && body === undefined) {
                _flushing = false;
                finishEntry(entry, false);
                return undefined;
            }

            // Segments, not a concatenated path: apiFetch encodes each one. An
            // entry.id can carry user-supplied text (importVisits takes ids
            // verbatim from an uploaded backup file), and a raw '/' or '..' in
            // it would redirect this authenticated write to another endpoint.
            var segments = [username, sectionRoute(entry.section), entry.id];
            var method = isDelete ? 'DELETE' : 'PUT';

            return apiFetch(method, segments, body).then(function (res) {
                _flushing = false;

                // Reset the ladder only on outcomes that aren't a server fault:
                // success (2xx), server-directed throttling (429), and 4xx drops.
                // The 5xx/unexpected branch must NOT reset — it reads the
                // accumulated value so the ladder actually escalates. A reset
                // there would call nextBackoff(0) and retry every fault at ~1s.
                if (res.status >= 200 && res.status < 300) {
                    _backoffMs = 0;
                    if (isDelete) { quota.deleteLanded(); }
                    finishEntry(entry, true);
                    return;
                }

                if (res.status === 429) {
                    _backoffMs = 0;
                    scheduleFlush(retryAfterMs(res.headers.get('Retry-After')));
                    return;
                }

                // 401/403: wrong/missing token or deleted account — not an
                // entry-level reject. Dropping the whole durable queue would
                // silently diverge cloud from local with only a console.warn.
                // Hard-stop: keep the entry, toast once, freeze the pump until
                // resume() after consent is re-bound.
                if (res.status === 401 || res.status === 403) {
                    _backoffMs = 0;
                    // Unbound or switched since it was sent: not about this account.
                    if (getUsername() !== username) { scheduleFlush(0); return; }
                    _authBlocked = true;
                    console.warn('[WanderSync] Auth failure (' + res.status + '); pausing outbox flush', entry);
                    if (!_authNotified) {
                        _authNotified = true;
                        if (typeof globalThis.showError === 'function') {
                            globalThis.showError(
                                'Cloud backup authorization failed. Your walks are safe locally — reopen your backup link to reconnect. If the backup was deleted, “Delete cloud data” in the menu disconnects this device.'
                            );
                        }
                    }
                    return;
                }

                // 409: the account, or the network it was created from, is at
                // its cap. 507: the whole service is. Neither is about this entry, so
                // hold the put and carry on: updates, shrinks and deletes behind it
                // can still land.
                if ((res.status === 409 || res.status === 507) && !isDelete) {
                    _backoffMs = 0;
                    quota.hold(entry, res.status === 507);
                    scheduleFlush(0);
                    return;
                }

                // Other 4xx (400 validation, 404 unknown section/id, …): the
                // entry itself is unrecoverable — drop it and continue.
                if (res.status >= 400 && res.status < 500) {
                    _backoffMs = 0;
                    console.warn('[WanderSync] Dropping outbox entry due to ' + res.status, entry);
                    finishEntry(entry, false);
                    return;
                }

                // 5xx or unexpected — escalate the exponential backoff ladder
                // (1s→2s→…→60s) off the accumulated value.
                retryLater();
            });
        }

        // Append a mutation and start the pump. Skip the pump when the durable
        // write fails — flushing a mutation that never landed would only waste
        // requests, and the next successful enqueue re-drives the pump.
        function enqueue(entry) {
            if (Outbox.append(entry)) { scheduleFlush(0); }
        }

        // Resolves when the outbox is fully drained. It does NOT itself drain the
        // queue — the pump does that; this only nudges it and then waits, which
        // is why it is named for the condition rather than the action.
        // Completion is signalled through settleFlushWaiters rather than polled.
        function whenDrained() {
            return new Promise(function (resolve) {
                if (_destroyed || (!_flushing && Outbox.read().length === 0)) {
                    resolve();
                    return;
                }
                _flushWaiters.push(resolve);
                flushNext();
            });
        }

        // Back online — cancel any pending backoff timer, reset the backoff, and
        // retry immediately. Auth blocks stay in force: connectivity does not
        // repair a bad token; only resume() after rebind does.
        function onOnline() {
            if (_authBlocked) { return; }
            if (_backoffTimer !== null) {
                clearTimeout(_backoffTimer);
                _backoffTimer = null;
            }
            _backoffMs = 0;
            scheduleFlush(0);
        }

        // Retire this worker: cancel a pending backoff retry and refuse any
        // further scheduling, so an in-flight request that resolves later can't
        // resurrect it. Production has exactly one worker for the page's lifetime
        // and never calls this; the test harness re-runs sync.js's IIFE on one
        // shared window, and without it every dead instance keeps a live backoff
        // timer aimed at the *shared* walk_sync_outbox key — consuming entries out
        // from under whichever test is running when the timer fires. Pending
        // whenDrained() waiters are resolved rather than dropped so nothing hangs.
        function destroy() {
            if (_backoffTimer !== null) {
                clearTimeout(_backoffTimer);
                _backoffTimer = null;
            }
            _destroyed = true;
            var waiters = _flushWaiters;
            _flushWaiters = [];
            for (var i = 0; i < waiters.length; i++) { waiters[i](); }
        }

        return {
            enqueue: enqueue,
            whenDrained: whenDrained,
            onOnline: onOnline,
            scheduleFlush: scheduleFlush,
            resume: resume,
            destroy: destroy,
            peek: Outbox.read,
            length: function () { return Outbox.read().length; },
            clear: Outbox.clear
        };
    }

    globalThis.createSyncFlushWorker = createSyncFlushWorker;

}());
