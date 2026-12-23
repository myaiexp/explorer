// Which queued mutation to send next while the cloud backup is full. The server
// answers 409 to a PUT that would take the account past its row or byte cap, or the
// accounts created from the same network past the budget they share: the entry is
// fine and would land once older data is deleted. 507 is the same refusal
// for the whole service, where deleting this account's data may not help. So a refused put is
// held — left in the outbox and passed over — until a delete has freed space.
// Holds live in memory only, so every page load tries each held put again.
//
// Load order: sync-outbox.js BEFORE this; this BEFORE sync-flush.js.

(function () {
    'use strict';

    var Outbox = globalThis.SyncOutbox;

    function createSyncQuotaHold() {
        var _held = new Set();    // queue keys of the refused puts
        var _spaceFreed = false;  // a delete landed since the last retry pass
        var _retry = new Set();   // held puts the current retry pass may still try
        var _full = new Set();    // sections that refused one during this pass
        var _notified = false;

        function hold(refused, serviceFull) {
            var entry = Outbox.dropPayload(refused);
            if (_retry.has(Outbox.keyOf(refused))) { _full.add(entry.section); }
            _held.add(Outbox.keyOf(entry));
            console.warn('[WanderSync] Cloud backup full; holding outbox entry', entry);
            if (_notified) { return; }
            _notified = true;
            if (typeof globalThis.showError === 'function') {
                globalThis.showError(serviceFull
                    ? 'Cloud backup is out of space for everyone. New walks are saved on this device only for now.'
                    : 'Cloud backup is full. New walks are saved on this device only — delete old ones to make room.'
                );
            }
        }

        function deleteLanded() {
            if (_held.size > 0) { _spaceFreed = true; }
        }

        // The queue emptied, so the next refusal is news to the user again.
        function drained() {
            _notified = false;
        }

        // The entry to send now, or undefined when there is nothing to send.
        // While puts are held, deletes go first: they are what makes room. Going
        // ahead of an older put is safe because a landed delete also removes the
        // puts queued before it for its row.
        //
        // Held puts get another try only once nothing else is left and a delete has
        // landed, and a section's first refusal ends the pass for that section. Most
        // deletes free nothing useful (history.js issues one per new walk once its
        // list is at its cap), so re-sending every held put each time would burn the
        // write rate limit.
        function next() {
            var outbox = Outbox.read();
            var ready = outbox.filter(function (e) { return !_held.has(Outbox.keyOf(e)); });
            if (ready.length > 0) {
                var del = _held.size > 0 && ready.find(function (e) { return e.op === 'delete'; });
                return del || ready[0];
            }
            if (_spaceFreed) {
                _spaceFreed = false;
                _retry = new Set(_held);
                _full.clear();
            }
            return outbox.find(function (e) {
                return _retry.has(Outbox.keyOf(e)) && !_full.has(e.section);
            });
        }

        return { hold: hold, deleteLanded: deleteLanded, drained: drained, next: next };
    }

    globalThis.createSyncQuotaHold = createSyncQuotaHold;

}());
