// Visit-row shape rules — what a usable visit looks like, owned in one place.

// One rule set for every consumer: importVisits (visits-io.js) gates an untrusted
// backup file through normalizeVisit before anything is persisted, and
// renderVisitedLayer (map-view.js) asks visitRenderParts what it can safely draw
// for a row that is ALREADY in storage. sync-repair.js puts stored rows through
// normalizeVisit and idOrNull before the first cloud upload, and every queued put is
// sent through storableJson (sync-outbox.js). Sharing the rules
// is what guarantees a row that survives import can always be rendered — separate
// rules could disagree (import accepting anything array-shaped, render
// dereferencing fields blind), and a single bad row would abort app.js's
// top-level init on every later page load.
// destCoordsOrNull is the dest-only slice of that gate: favorites.js and
// history.js skip a stored row that lacks drawable dest coords the same way.
// Pure: no DOM, no network, no storage — depends on nothing, so
// it only has to be loaded before its consumers (sync-repair.js, map-view.js,
// favorites.js, history.js, then visits-io.js).

// TWIN: server/src/lib/route-coords.ts (MAX_ROUTE_COORDS, LAT_*/LNG_* bounds) and
// server/src/lib/validate-fields.ts (MAX_LABEL_LEN / MAX_NAME_LEN / MAX_DATE_LEN /
// MAX_ID_LEN / SAFE_ID / ISO_DATE / isIsoDate / hasUnstorableJsonText). Scalar
// start/dest coords are validated in validate-rows.ts with those same bounds.
// Separate deployables — static frontend, no shared build — so tests/visit-shape-parity.test.js is the
// enforcement. A normalized row is one the API will accept: an imported row
// that reaches the cloud outbox must not come back a silent 400.
const MAX_ROUTE_COORDS = 5000;
const MAX_LABEL_LEN = 500;   // startLabel, tripMode, poiCategory
const MAX_NAME_LEN = 2000;   // destName
const MAX_DATE_LEN = 40;

// Finite number, else null. Numeric strings are accepted: hand-portable backup
// files (and older exports) occasionally carry coords as strings, and dropping a
// whole walk over "62.1" would be data loss the user can't undo.
function finiteNum(v) {
    if (typeof v === 'number') return Number.isFinite(v) ? v : null;
    if (typeof v === 'string' && v.trim() !== '') {
        const n = Number(v);
        return Number.isFinite(n) ? n : null;
    }
    return null;
}

// Coordinates must be in real range, not merely finite — Leaflet happily draws a
// marker at lat 500, so an out-of-range value would silently pollute the overlay
// (and the cloud backup) instead of being caught here.
function latOrNull(v) {
    const n = finiteNum(v);
    return n !== null && n >= -90 && n <= 90 ? n : null;
}

function lngOrNull(v) {
    const n = finiteNum(v);
    return n !== null && n >= -180 && n <= 180 ? n : null;
}

// An [lat, lng] pair list, else null. One malformed pair invalidates the whole
// polyline rather than being filtered out: a partially-dropped route draws a
// straight line through terrain the walk never crossed, which reads as real data
// and is worse than drawing nothing.
function coordPairsOrNull(v) {
    if (!Array.isArray(v) || v.length === 0 || v.length > MAX_ROUTE_COORDS) return null;
    const pairs = [];
    for (const pair of v) {
        if (!Array.isArray(pair) || pair.length !== 2) return null;
        const lat = latOrNull(pair[0]);
        const lng = lngOrNull(pair[1]);
        if (lat === null || lng === null) return null;
        pairs.push([lat, lng]);
    }
    return pairs;
}

// Text without the characters the backup's Postgres refuses: U+0000 anywhere, and
// in a favorite also half of a surrogate pair. Neither is visible, so nothing the
// user would miss is lost. With the u flag \p{Cs} matches only an unpaired surrogate.
// TWIN: UNSTORABLE_IN_JSONB in server/src/lib/validate-fields.ts.
function storableText(s) {
    return s.replace(/[\0\p{Cs}]/gu, '');
}

// A copy of a JSON value with every string and key in it storable.
function storableJson(v) {
    if (typeof v === 'string') return storableText(v);
    if (typeof v !== 'object' || v === null) return v;
    if (Array.isArray(v)) return v.map(storableJson);
    return Object.fromEntries(
        Object.entries(v).map(([key, child]) => [storableText(key), storableJson(child)]));
}

// Non-empty storable string truncated to the server's column cap, else null.
// Truncating beats rejecting: an over-long label is cosmetic, losing the walk is
// not. Cleaned after the cut, which can split a surrogate pair.
function stringOrNull(v, max) {
    if (typeof v !== 'string') return null;
    return storableText(v.slice(0, max)) || null;
}

// A usable row id, else null for the caller to back-fill with a fresh UUID.
//
// Ids we mint are crypto.randomUUID(); legacy exports carry numeric ids, which
// stringify. Anything else is rejected rather than repaired, because an id is not
// just a local key — it becomes a path segment in an authenticated cloud-backup
// write (sync-flush.js), and it is a primary-key column server-side. sync.js's
// apiPath percent-encodes it, so a stray '/' cannot redirect the request,
// but dot-segments survive encoding intact ('..' encodes to '..') and would still
// be normalized away by the browser — so the charset check is what closes that,
// with the encoding as defence in depth.
//
// Dropping the id costs the file's own dedupe for that row (re-importing it mints
// a second UUID and so duplicates the walk); keeping the walk is worth that, and
// only a hand-edited file ever gets here.
// TWIN: server/src/lib/validate-fields.ts parseRowId / MAX_ID_LEN / SAFE_ID.
// tests/visit-shape-parity.test.js fails RED if the charset, length, or
// dot-segment rules drift — import cannot persist an id the client would
// never mint, and a minted id must be one the API will accept.
const MAX_ID_LEN = 128;
const SAFE_ID = /^[A-Za-z0-9._~-]+$/;

function idOrNull(v) {
    let s = null;
    if (typeof v === 'string' && v !== '') s = v;
    else if (typeof v === 'number' && Number.isFinite(v)) s = String(v);
    if (s === null || s.length > MAX_ID_LEN) return null;
    if (!SAFE_ID.test(s)) return null;
    if (/^\.+$/.test(s)) return null;   // '.', '..' — path segments, not ids
    return s;
}

// An ISO-8601 date, optionally with a time and an offset. 'T' may be a space and
// the offset may be hours only, because that is how the backup server sends dates
// back. Year 0000 and offsets of 16 hours or more are ones Postgres refuses.
// TWIN: server/src/lib/validate-fields.ts ISO_DATE / isIsoDate.
const ISO_DATE =
    /^((?!0000)\d{4})-(\d{2})-(\d{2})(?:[Tt ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[Zz]|[+-](?:0\d|1[0-5])(?::?[0-5]\d)?)?)?$/;

// Days in a 1-based month. Day 0 of the following month is this month's last day.
function daysInMonth(year, month) {
    return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

// A date the backup server's isIsoDate accepts, else null. The day is checked
// against its month because Chromium's Date.parse rolls 2026-02-30 into March.
function isoDateOrNull(v) {
    if (typeof v !== 'string' || v.length > MAX_DATE_LEN) return null;
    const m = ISO_DATE.exec(v);
    if (!m || Number.isNaN(Date.parse(v))) return null;
    return Number(m[3]) <= daysInMonth(Number(m[1]), Number(m[2])) ? v : null;
}

// Normalize one untrusted visit row, or null when it is beyond repair.
//
// Required: a start and a destination inside real lat/lng range plus a
// non-negative finite distance — without those there is no walk to place on the
// map. Everything else is repaired instead of rejected (a missing or garbage date
// becomes `nowIso`, malformed geometry becomes null, over-long labels truncate),
// because legacy and hand-edited files are an expected input here.
//
// The emitted shape is exactly snapshotSession's (session.js) plus poiCategory —
// a fixed key set, so junk fields in the file never reach localStorage (quota is
// finite; see storage.js) or the cloud row.
//
// `id` is passed through when it has a usable shape (a numeric legacy id is
// stringified; see idOrNull) or left null for the caller to back-fill, keeping
// this free of crypto/uuid concerns.
function normalizeVisit(row, nowIso = new Date().toISOString()) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return null;

    const startLat = latOrNull(row.startLat);
    const startLng = lngOrNull(row.startLng);
    const destLat = latOrNull(row.destLat);
    const destLng = lngOrNull(row.destLng);
    const distance = finiteNum(row.distance);
    if (startLat === null || startLng === null ||
        destLat === null || destLng === null ||
        distance === null || distance < 0) return null;

    return {
        id: idOrNull(row.id),
        date: isoDateOrNull(row.date) || nowIso,
        startLat,
        startLng,
        startLabel: stringOrNull(row.startLabel, MAX_LABEL_LEN),
        destLat,
        destLng,
        destName: stringOrNull(row.destName, MAX_NAME_LEN),
        tripMode: stringOrNull(row.tripMode, MAX_LABEL_LEN),
        distance,
        routeCoords: coordPairsOrNull(row.routeCoords),
        routeDistance: finiteNum(row.routeDistance),
        routeDuration: finiteNum(row.routeDuration),
        returnRouteCoords: coordPairsOrNull(row.returnRouteCoords),
        returnRouteDistance: finiteNum(row.returnRouteDistance),
        returnRouteDuration: finiteNum(row.returnRouteDuration),
        poiCategory: stringOrNull(row.poiCategory, MAX_LABEL_LEN),
    };
}

// Dest lat/lng a list renderer (or the star-button match) can safely toFixed.
// Null when there is no real destination — missing, non-numeric, or out of
// range. Lists only need dest (a favorite is a bookmark of a place); the visit
// overlay still requires start+dest via visitRenderParts.
function destCoordsOrNull(entry) {
    if (!entry || typeof entry !== 'object') return null;
    const destLat = latOrNull(entry.destLat);
    const destLng = lngOrNull(entry.destLng);
    if (destLat === null || destLng === null) return null;
    return { destLat, destLng };
}

// What renderVisitedLayer can safely draw for a row already in storage — rows
// written before import validation existed, or merged down from an older cloud
// backup, are not normalized. Returns null when there is nothing to place (no
// usable start/dest), else the drawable pieces, each independently nullable so
// one bad field degrades that piece instead of throwing mid-overlay.
function visitRenderParts(visit) {
    const dest = destCoordsOrNull(visit);
    if (!dest) return null;

    const startLat = latOrNull(visit.startLat);
    const startLng = lngOrNull(visit.startLng);
    if (startLat === null || startLng === null) return null;

    const distance = finiteNum(visit.distance);
    const date = isoDateOrNull(visit.date);
    return {
        start: [startLat, startLng],
        dest: [dest.destLat, dest.destLng],
        routeCoords: coordPairsOrNull(visit.routeCoords),
        returnRouteCoords: coordPairsOrNull(visit.returnRouteCoords),
        // Popup text: empty string, never undefined — the popups concatenate these.
        startLabel: typeof visit.startLabel === 'string' ? visit.startLabel : '',
        distanceText: distance === null ? '' : `${distance.toFixed(1)} km`,
        dateText: date === null ? '' : new Date(date).toLocaleDateString(),
    };
}

// Sort comparator for trip rows, newest walk first; a row without a parseable
// date sorts last. The recent-routes list renders stored order, so every writer of
// the history section (saveToHistory, and sync-sections.js on a sync-down) sorts by this.
function byDateNewestFirst(a, b) {
    return (new Date(b?.date).getTime() || 0) - (new Date(a?.date).getTime() || 0);
}

globalThis.MAX_LABEL_LEN = MAX_LABEL_LEN;
globalThis.idOrNull = idOrNull;
globalThis.storableJson = storableJson;
globalThis.normalizeVisit = normalizeVisit;
globalThis.byDateNewestFirst = byDateNewestFirst;
globalThis.destCoordsOrNull = destCoordsOrNull;
globalThis.visitRenderParts = visitRenderParts;
