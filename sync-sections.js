// Cloud-backup section data-shaping — read/merge/normalize/write the four synced
// collections between a server payload and localStorage. Pure local-data layer:
// no account/consent state, no network. sync.js composes these; the flush worker
// does not touch them.
//
// Load order: <script src="sync-sections.js"> BEFORE sync.js. The walk_* keys are
// owned by storage.js and resolved off globalThis at call time (storage.js loads
// after us, but is defined before any method here runs), so the key strings keep
// exactly one home and a rename there can't silently fork. Reads and writes
// delegate to storage.js's readStoredArray/writeStoredArray for the same reason —
// the write side also buys quota recovery, which a raw setItem here would skip.
//
// Loaded after visit-shape.js — normalizeVisit gates every synced-down trip row, and
// byDateNewestFirst orders the synced-down history.

(function () {
    'use strict';

    // The four synced sections, in sync order. These names are the sync
    // vocabulary — they key the server's GET response and the outbox entries.
    // TWIN: ARCHIVE_SECTIONS in server/src/lib/cloud-sections.ts (import's allow-list
    // is that same constant). No shared package — the frontend is a static script —
    // so server/src/lib/cloud-sections.unit.test.ts fails if the sets drift. The
    // 'walk_*' localStorage keys they map to are owned by storage.js; sectionKey()
    // resolves each from storage.js's globals. REST paths are a third spelling:
    // savedLocations is /saved-locations (sync-flush.js sectionRoute).
    var DATA_SECTIONS = ['visits', 'favorites', 'savedLocations', 'history'];

    // Section's localStorage key, resolved from storage.js's globals at call time.
    function sectionKey(section) {
        switch (section) {
            case 'visits': return globalThis.VISITS_KEY;
            case 'favorites': return globalThis.FAVORITES_KEY;
            case 'savedLocations': return globalThis.SAVED_LOCATIONS_KEY;
            case 'history': return globalThis.HISTORY_KEY;
            default: return undefined;
        }
    }

    // Delegates the parse-or-default contract to storage.js's readStoredArray so
    // it lives in exactly one place (corrupt/missing → []).
    function readSection(section) {
        return globalThis.readStoredArray(sectionKey(section));
    }

    // The section's rows, or null when storage holds no list for it. The app stores []
    // when the last row is deleted, so null means cleared or damaged, not emptied.
    function storedSection(section) {
        var raw = localStorage.getItem(sectionKey(section));
        try {
            var rows = JSON.parse(raw);
            return Array.isArray(rows) ? rows : null;
        } catch (e) {
            return null;
        }
    }

    // Write-side counterpart to readSection: every section write goes through
    // storage.js's writeStoredArray, NOT a raw setItem. That matters most here —
    // a sync-down carries the full route geometry storage.js trims locally, so
    // these are the largest writes the app ever makes and the likeliest to hit a
    // full quota. writeStoredArray recovers by trimming old visit geometry and
    // toasts on hard failure; a raw setItem would instead throw mid-restore.
    // Returns false when the write could not be made durable.
    function writeSection(section, rows) {
        return globalThis.writeStoredArray(sectionKey(section), rows);
    }

    function isLocalStorageEmpty() {
        for (var i = 0; i < DATA_SECTIONS.length; i++) {
            var arr = readSection(DATA_SECTIONS[i]);
            if (Array.isArray(arr) && arr.length > 0) { return false; }
        }
        return true;
    }

    // The favorites section is stored server-side as {id, username, payload, updatedAt}
    // where payload is the flat favorite blob; every other section already comes back
    // flat (typed columns). Unwrap favorites to the flat shape the app + renderer read
    // (f.destLat, f.destName, …), preserving id + updatedAt for last-write-wins. Without
    // this a synced-down favorite stays {id, payload:{…}} and destLat is undefined.
    // The list renderer skips that row instead of throwing, but
    // the star button still needs the flat shape to match.
    // visits and history are the trip shape visit-shape.js owns, so a synced-down
    // row goes through the same gate an uploaded backup file does (importVisits).
    // Without it, rows written before server-side validation existed (see
    // server/src/lib/validate-rows.ts) land raw in localStorage. The map and the
    // visited counter both skip a row visitRenderParts rejects, but other readers
    // (novelty, the history list) still see whatever is stored.
    //
    // A row normalizeVisit rejects is dropped rather than stored: it has no
    // usable start/dest/distance, so nothing can ever draw it, and the cloud copy
    // is untouched — mergeSection only writes localStorage, it never pushes
    // deletes. Local rows are NOT normalized here; they enter mergeSection from
    // readSection and stay as they are, so this can only ever discard a server
    // row the device already could not use.
    //
    // Two fields survive outside normalizeVisit's fixed key set: `id`, because
    // mergeSection keys on it (a row normalizeVisit cannot give a usable id is
    // dropped, matching mergeSection's own `if (!row.id) return`), and
    // `updatedAt`, because it drives last-write-wins — dropping it would make
    // every synced-down row look like epoch 0 on the next merge and let a stale
    // local row win forever.
    function normalizeTripRows(section, serverRows) {
        var normalizeVisit = globalThis.normalizeVisit;
        if (typeof normalizeVisit !== 'function') { return serverRows; }
        var nowIso = new Date().toISOString();
        var out = [];
        serverRows.forEach(function (row) {
            var norm = normalizeVisit(row, nowIso);
            if (!norm || !norm.id) { return; }
            // history is snapshotSession's shape with no poiCategory; that key is
            // the visits-only graft and has no column on the history table.
            if (section === 'history') { delete norm.poiCategory; }
            if (row && row.updatedAt !== undefined) { norm.updatedAt = row.updatedAt; }
            out.push(norm);
        });
        return out;
    }

    function normalizeServerRows(section, serverRows) {
        if (section === 'visits' || section === 'history') {
            return normalizeTripRows(section, serverRows);
        }
        // The trip gate is for visits and history only. A saved location is
        // {label, value}, so the gate would reject every one. A favorite needs
        // only a destination to be usable, so the gate's start and distance
        // requirement must not apply to it.
        if (section !== 'favorites') { return serverRows; }
        return serverRows.map(function (row) {
            if (!row || typeof row.payload !== 'object' || row.payload === null) { return row; }
            var flat = Object.assign({}, row.payload, { id: row.id });
            if (row.updatedAt !== undefined) { flat.updatedAt = row.updatedAt; }
            return flat;
        });
    }

    // GET /:username omits polylines on old visit/history rows. Last-write-wins
    // on the whole row would replace local coords with null on every page load
    // of a bound account. Geometry is keep-if-present: a stripped snapshot must
    // not wipe coords this device still has; server coords still restore a
    // locally-trimmed row (the cloud archive).
    function keepLocalGeometry(server, local) {
        if (!local) return server;
        var out = server;
        if (local.routeCoords && !server.routeCoords) {
            if (out === server) out = Object.assign({}, server);
            out.routeCoords = local.routeCoords;
            if (local.routeDuration != null && (out.routeDuration == null)) {
                out.routeDuration = local.routeDuration;
            }
        }
        if (local.returnRouteCoords && !server.returnRouteCoords) {
            if (out === server) out = Object.assign({}, server);
            out.returnRouteCoords = local.returnRouteCoords;
            if (local.returnRouteDuration != null && (out.returnRouteDuration == null)) {
                out.returnRouteDuration = local.returnRouteDuration;
            }
        }
        return out;
    }

    // The op each id in this section is waiting on. The queue is ordered, so the
    // last entry for an id is what the device currently wants. Null prototype so
    // an imported id such as 'constructor' reads as unqueued.
    function pendingOps(section, outbox) {
        var ops = Object.create(null);
        outbox.forEach(function (entry) {
            if (entry.section === section) { ops[entry.id] = entry.op; }
        });
        return ops;
    }

    // The recent-routes list shows the first rows of the stored array, so history
    // has to be stored newest-first. No other section's readers depend on stored
    // order.
    function writeSyncedRows(section, rows) {
        if (section === 'history') { rows.sort(globalThis.byDateNewestFirst); }
        return writeSection(section, rows);
    }

    // outbox is the flush worker's queue, plus any change about to join it. A queued
    // mutation has not reached the server, so the snapshot in serverRows predates it
    // and timestamps cannot arbitrate. A queued delete keeps the server row out: a row re-added here
    // survives the DELETE in localStorage alone, with nothing to re-queue or
    // remove it. A queued put keeps the local row: app-written rows carry no
    // updatedAt, so last-write-wins would hand them to the stale server copy.
    function mergeSection(section, serverRows, outbox) {
        serverRows = normalizeServerRows(section, serverRows);
        var pending = pendingOps(section, outbox);
        // Last-write-wins by updatedAt per id
        var local = readSection(section);
        // Null prototype: on a plain object, storing the id '__proto__' sets the
        // prototype instead of a key and the row vanishes from the merge.
        var byId = Object.create(null);
        local.forEach(function (row) { if (row && row.id) { byId[row.id] = row; } });
        serverRows.forEach(function (row) {
            if (!row.id) { return; }
            var op = pending[row.id];
            if (op === 'delete') { return; }
            var existing = byId[row.id];
            if (!existing) {
                byId[row.id] = row;
            } else if (op !== 'put') {
                var existingTs = existing.updatedAt ? new Date(existing.updatedAt).getTime() : 0;
                var rowTs = row.updatedAt ? new Date(row.updatedAt).getTime() : 0;
                if (rowTs >= existingTs) { byId[row.id] = keepLocalGeometry(row, existing); }
            }
        });
        var merged = Object.keys(byId).map(function (id) { return byId[id]; });
        return writeSyncedRows(section, merged);
    }

    function populateSection(section, serverRows) {
        return writeSyncedRows(section, normalizeServerRows(section, serverRows));
    }

    function wipeSections() {
        DATA_SECTIONS.forEach(function (s) {
            localStorage.removeItem(sectionKey(s));
        });
    }

    // Capture the four sections' raw stored values so a destructive apply can be
    // rolled back. Raw strings rather than parsed arrays so the restore is
    // byte-for-byte — an absent key stays absent, and a section this module never
    // successfully rewrites isn't quietly normalized on the way back.
    function snapshotSections() {
        var snap = {};
        DATA_SECTIONS.forEach(function (s) {
            snap[s] = localStorage.getItem(sectionKey(s));
        });
        return snap;
    }

    // Put a snapshotSections() capture back, undoing a wipe plus whatever a failed
    // apply managed to write. Wipes first so the restore writes into the space the
    // snapshot came from: a partial apply may have left a much larger payload in one
    // key, and without the clear the rollback could hit quota re-writing data that
    // demonstrably fit moments earlier. Returns false if any section could not be
    // put back — that is data loss the caller must surface, not swallow.
    function restoreSections(snap) {
        wipeSections();
        var ok = true;
        DATA_SECTIONS.forEach(function (s) {
            var raw = snap ? snap[s] : null;
            if (raw === null || raw === undefined) { return; }
            try {
                localStorage.setItem(sectionKey(s), raw);
            } catch (e) {
                ok = false;
            }
        });
        return ok;
    }

    globalThis.SyncSections = {
        DATA_SECTIONS: DATA_SECTIONS,
        sectionKey: sectionKey,
        readSection: readSection,
        storedSection: storedSection,
        writeSection: writeSection,
        isLocalStorageEmpty: isLocalStorageEmpty,
        normalizeServerRows: normalizeServerRows,
        mergeSection: mergeSection,
        populateSection: populateSection,
        wipeSections: wipeSections,
        snapshotSections: snapshotSections,
        restoreSections: restoreSections
    };

}());
