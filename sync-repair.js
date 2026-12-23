// Makes this device's stored rows acceptable to the first cloud upload.
// POST /import refuses the whole backup over one bad row, and stored rows can
// predate every shape rule: numeric ids, no id, missing coordinates. Pure: rows
// in, rows out. sync-accept.js does the reading, writing and sending.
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

    // Returns:
    //   upload   the rows to send, each one valid and with an id of its own
    //   local    every row given, with those same ids, to be stored on this device
    //   changed  whether local differs from the rows given
    //   skipped  how many rows were left out of upload
    // Only ids are repaired in local. Everything else stays as stored, because some
    // repairs discard data (a route over the point cap is uploaded without its line).
    // A row left out of upload gets an id too: mergeSection drops a row without one.
    function prepareRows(section, rows) {
        var out = { upload: [], local: [], changed: false, skipped: 0 };
        var seen = new Set();
        rows.forEach(function (row) {
            if (!isRow(row)) {
                out.local.push(row);
                out.skipped++;
                return;
            }
            var id = globalThis.idOrNull(row.id);
            if (id === null || seen.has(id)) { id = crypto.randomUUID(); }
            seen.add(id);
            if (id !== row.id) {
                row = Object.assign({}, row, { id: id });
                out.changed = true;
            }
            out.local.push(row);
            var accepted = forUpload(section, row);
            if (accepted) { out.upload.push(accepted); } else { out.skipped++; }
        });
        return out;
    }

    globalThis.SyncRepair = { prepareRows: prepareRows };

}());
