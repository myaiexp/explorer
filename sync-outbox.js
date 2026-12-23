// The durable queue of cloud-backup mutations — walk_sync_outbox in localStorage.
// Every tab on the origin shares this one key, so each operation re-reads it and
// an entry is addressed by identity, never by position: whatever was at the head
// before an await may have been sent and removed by another tab since.
//
// Load order: BEFORE sync-quota-hold.js and sync-flush.js, which pick from and pump it.

(function () {
    'use strict';

    var OUTBOX_KEY = 'walk_sync_outbox';
    var LOCK_NAME = 'wander-sync-flush';

    // Reads and writes go through storage.js's readStoredArray/writeStoredArray
    // so the parse-or-default + quota-aware write contract lives in exactly one
    // place (the pattern sync-sections.js already uses for the walk_* keys).
    // Resolved off globalThis at call time because storage.js loads AFTER this
    // script — both are defined well before any outbox op runs.
    // writeStoredArray's quota handler frees space by trimming old visit
    // geometry, so a full localStorage does not silently drop queued mutations.
    function read() {
        return globalThis.readStoredArray(OUTBOX_KEY);
    }

    function write(entries) {
        return globalThis.writeStoredArray(OUTBOX_KEY, entries);
    }

    function clear() {
        localStorage.removeItem(OUTBOX_KEY);
    }

    // What makes an entry itself. The queue id is minted by append(); an entry
    // stored by a version that did not mint one is identified by its content.
    function keyOf(entry) {
        return entry.queueId || JSON.stringify(entry);
    }

    function sameRow(a, b) {
        return a.section === b.section && String(a.id) === String(b.id);
    }

    // Returns false when the write could not be made durable, so the caller does
    // not start a flush for an entry the queue never accepted.
    function append(mutation) {
        var entries = read();
        entries.push(Object.assign({ queueId: crypto.randomUUID() }, mutation));
        return write(entries);
    }

    // Remove this exact entry; a no-op when it is already gone. With
    // andSuperseded, also remove the entries queued before it for the same row:
    // once a later op has landed, sending an older one would undo it.
    // Returns false when the removal could not be made durable.
    function remove(entry, andSuperseded) {
        var entries = read();
        var key = keyOf(entry);
        var at = entries.findIndex(function (e) { return keyOf(e) === key; });
        if (at === -1) { return true; }
        return write(entries.filter(function (e, i) {
            return i !== at && !(andSuperseded && i < at && sameRow(e, entry));
        }));
    }

    // The row as this device has it now, or undefined. SyncSections, and storableJson
    // below, are resolved at call time because their scripts load after this one.
    function localRow(entry) {
        return globalThis.SyncSections.readSection(entry.section).find(function (row) {
            return row && String(row.id) === String(entry.id);
        });
    }

    // Shrink a put that has to wait to a reference to its local row. A queued put
    // carries the full route geometry, a second copy of what the section already
    // stores; waiting puts would otherwise fill localStorage until new walks no
    // longer save locally either. Returns the entry as it is now queued.
    function dropPayload(entry) {
        if (entry.data === undefined || !localRow(entry)) { return entry; }
        var key = keyOf(entry);
        var slim = {
            queueId: entry.queueId || crypto.randomUUID(),
            section: entry.section, op: entry.op, id: entry.id
        };
        var entries = read().map(function (e) { return keyOf(e) === key ? slim : e; });
        return write(entries) ? slim : entry;
    }

    // A put's request body; undefined when a shrunk entry's local row is gone.
    // Cleaned here rather than when queued, so an entry already in storage is too:
    // the server refuses a row whose text it cannot store, and the pump drops it.
    function payloadOf(entry) {
        return globalThis.storableJson(entry.data === undefined ? localRow(entry) : entry.data);
    }

    // Run send() while holding the origin-wide flush lock. The pump's own
    // single-flight guard covers one page; without the lock two tabs send the same
    // entry, and the slower copy of a PUT can land after a DELETE the faster tab
    // went on to send. send() resolves once its response is handled, and the
    // request timeout bounds how long that takes. Without navigator.locks tabs may
    // still send an entry twice; remove() going by identity keeps that harmless.
    function withLock(send) {
        var locks = globalThis.navigator && globalThis.navigator.locks;
        return locks ? locks.request(LOCK_NAME, send) : send();
    }

    globalThis.SyncOutbox = {
        read: read,
        append: append,
        remove: remove,
        keyOf: keyOf,
        clear: clear,
        dropPayload: dropPayload,
        payloadOf: payloadOf,
        withLock: withLock
    };

}());
