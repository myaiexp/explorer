// Shared geographic math — Haversine distance, distance along a path, km→degree projection.
// Loaded first — before fit-encoder/loop-quality/screening/bbox/novelty/app,
// all of which read its globalThis-exposed helpers. Pure module, no DOM.

// Haversine great-circle distance in km between (lat1, lng1) and (lat2, lng2).
function haversineKm(lat1, lng1, lat2, lng2) {
    const R = 6371;
    const dLat = (lat2 - lat1) * Math.PI / 180;
    const dLng = (lng2 - lng1) * Math.PI / 180;
    const a = Math.sin(dLat / 2) ** 2 +
              Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
              Math.sin(dLng / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// Same distance in meters, same separate-args shape. Delegates to haversineKm
// so the two stay byte-identical (km × 1000) — never re-derive the formula.
function haversineM(lat1, lng1, lat2, lng2) {
    return haversineKm(lat1, lng1, lat2, lng2) * 1000;
}

// Metres walked from the first [lat, lng] of a path to each of its points.
function cumulativeMeters(coords) {
    const cum = new Float64Array(coords.length);
    for (let i = 1; i < coords.length; i++) {
        cum[i] = cum[i - 1] + haversineM(
            coords[i - 1][0], coords[i - 1][1], coords[i][0], coords[i][1]
        );
    }
    return cum;
}

// km→degree projection (the small-angle "111 km per degree" approximation) —
// the single named owner of the formula, shared by overpass.js, osrm.js, and
// geometry.js. Latitude spacing is ~constant; a fix or precision change to the
// projection happens in one place.

// Kilometres → degrees of latitude.
function kmToDegLat(km) {
    return km / 111;
}

// Kilometres → degrees of longitude at `lat`. Longitude spacing shrinks by
// cos(lat), so the same km-offset spans more degrees nearer the poles.
function kmToDegLng(km, lat) {
    return km / (111 * Math.cos(lat * Math.PI / 180));
}

globalThis.haversineKm = haversineKm;
globalThis.haversineM = haversineM;
globalThis.cumulativeMeters = cumulativeMeters;
globalThis.kmToDegLat = kmToDegLat;
globalThis.kmToDegLng = kmToDegLng;
