// Makes this device's stored rows acceptable to the first cloud upload.
// POST /import refuses the whole backup over one bad row, and stored rows can
// predate every shape rule: numeric ids, no id, missing coordinates. Pure: rows
// in, rows out. sync-accept.js does the reading, writing and sending, and settles the
// rows here again once the upload is done.
//
// Loaded after visit-shape.js (normalizeVisit, idOrNull, storableJson, MAX_LABEL_LEN).

(function () {
    'use strict';

    // TWIN: server/src/lib/limits.ts, same names. tests/sync-repair.test.js runs a
    // favorite exactly at each cap through the server's own validator.
    var MAX_FAVORITE_PAYLOAD_LEN = 512000;
    var MAX_FAVORITE_PAYLOAD_DEPTH = 16;

    function isRow(row) {
        return !!row && typeof row === 'object' && !Array.isArray(row);
    }

    // TWIN: nestedDeeperThan in server/src/lib/validate-fields.ts.
    function nestedDeeperThan(value, max) {
        if (typeof value !== 'object' || value === null) { return false; }
        if (max === 0) { return true; }
        return Object.values(value).some(function (child) { return nestedDeeperThan(child, max - 1); });
    }

    // Any object within the two caps is a favorite the server can store once its text
    // is, so nothing else is repaired: it fits or it does not. A row with a payload key
    // is the server's own { id, payload } shape; otherwise the row itself is the payload.
    function favoriteForUpload(row) {
        var payload = 'payload' in row ? row.payload : row;
        if (!isRow(payload) || nestedDeeperThan(payload, MAX_FAVORITE_PAYLOAD_DEPTH)) { return null; }
        if (JSON.stringify(payload).length > MAX_FAVORITE_PAYLOAD_LEN) { return null; }
        // Only the payload is known to be shallow enough to recurse into.
        var storable = globalThis.storableJson(payload);
        return payload === row ? storable : { id: row.id, payload: storable };
    }

    // The label is cosmetic, so it is repaired. The value is the address that gets
    // geocoded, and a cut-off address is a different place.
    function savedLocationForUpload(row) {
        var max = globalThis.MAX_LABEL_LEN;
        if (typeof row.value !== 'string' || row.value.length > max) { return null; }
        var label = typeof row.label === 'string' ? row.label : row.value;
        return globalThis.storableJson({ id: row.id, label: label.slice(0, max), value: row.value });
    }

    // The row as the server will accept it, or null when it cannot be repaired.
    function forUpload(section, row) {
        if (section === 'favorites') { return favoriteForUpload(row); }
        if (section === 'savedLocations') { return savedLocationForUpload(row); }
        return globalThis.normalizeVisit(row);
    }

    // The row's own id if it is valid and not taken yet, else a new one.
    function claimId(row, taken) {
        var id = globalThis.idOrNull(row.id);
        if (id === null || taken.has(id)) { id = crypto.randomUUID(); }
        taken.add(id);
        return id;
    }

    function withId(row, id) {
        return id === row.id ? row : Object.assign({}, row, { id: id });
    }

    // What makes a stored row the same row, unchanged. Without a visit's geometry:
    // storage.js drops that locally to make room, which is not a change to back up.
    function printOf(section, row) {
        return JSON.stringify(section === 'visits'
            ? Object.assign({}, row, { routeCoords: null, returnRouteCoords: null })
            : row);
    }

    // Returns:
    //   upload   the rows to send, each one valid and with an id of its own
    //   sent     [{ print, id, uploaded }] for each row given, which settleRows needs
    //   skipped  how many rows were left out of upload
    function prepareRows(section, rows) {
        var out = { upload: [], sent: [], skipped: 0 };
        var taken = new Set();
        rows.forEach(function (row) {
            if (!isRow(row)) {
                out.skipped++;
                return;
            }
            var id = claimId(row, taken);
            var accepted = forUpload(section, withId(row, id));
            if (accepted) { out.upload.push(accepted); } else { out.skipped++; }
            out.sent.push({ print: printOf(section, row), id: id, uploaded: !!accepted });
        });
        return out;
    }

    // Compare the rows stored now with the ones prepareRows prepared. Returns:
    //   local    every row given, under the id the cloud knows it by
    //   changed  whether local differs from the rows given
    //   puts     the rows of local added or edited since
    //   deletes  ids of the uploaded rows no longer here
    // Only ids are repaired in local. Everything else stays as stored, because some
    // repairs discard data (a route over the point cap is uploaded without its line).
    // A row left out of the upload gets an id too: mergeSection drops a row without one.
    function settleRows(section, sent, rows) {
        var idsByPrint = new Map();
        sent.forEach(function (row) {
            if (!idsByPrint.has(row.print)) { idsByPrint.set(row.print, []); }
            idsByPrint.get(row.print).push(row.id);
        });
        // Unchanged rows first, so an edited copy of one cannot take its id.
        var taken = new Set();
        var ids = rows.map(function (row) {
            var known = isRow(row) && idsByPrint.get(printOf(section, row));
            if (!known || known.length === 0) { return null; }
            taken.add(known[0]);
            return known.shift();
        });
        var puts = [];
        var local = rows.map(function (row, i) {
            if (!isRow(row)) { return row; }
            if (ids[i] !== null) { return withId(row, ids[i]); }
            var changed = withId(row, claimId(row, taken));
            puts.push(changed);
            return changed;
        });
        return {
            local: local,
            changed: local.some(function (row, i) { return row !== rows[i]; }),
            puts: puts,
            deletes: sent.filter(function (row) { return row.uploaded && !taken.has(row.id); })
                .map(function (row) { return row.id; })
        };
    }

    globalThis.SyncRepair = { prepareRows: prepareRows, settleRows: settleRows };

}());
