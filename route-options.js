// Walk-form state — reads the settings every route build shares off the DOM:
// trip mode, spread, winter, max km, avoid-backtracking, plus the distance label
// that follows trip mode. generate.js reads the distances and destination type
// itself, and builds with the maxKm it validated rather than the one read here.
//
// Loaded after geometry.js (computeSpreadParams).
//
// isSelfHostedDown (osrm.js) resolves as a global at call time — tests fake it.

// 'round' | 'one-way' — the checked trip-mode radio.
function readTripMode() {
    return document.querySelector('input[name="tripMode"]:checked').value;
}

// The spread slider as computeSpreadParams' { offsetMult, viaTs }.
function getSpreadParams() {
    return computeSpreadParams(parseInt(document.getElementById('spreadSlider').value, 10));
}

// Everything a route build takes from the form, as one snapshot. Shared by
// buildAndDisplay, rerouteWithCurrentSpread, and generateDestination.
//
// tripMode is an argument because the caller may not mean the radio: a spread
// reroute uses the session's mode, a shared link the link's.
//
// A round trip is a junction loop unless degraded; one-way never is. That choice
// lives in route-dispatch.js (tripMode, then !degraded), not in a flag computed
// here. generate.js's round-trip path does not dispatch through
// buildRouteForMode — destination-resolve.js runs the junction-snap retry loop
// for any non-degraded round trip. winterMode is the checkbox as-is: dest-pool
// road filtering is independent of loop shape, and buildRouteForMode only
// consults it on the junction branch. degraded mirrors osrm.js's
// isSelfHostedDown() latch — the only place in the degraded pipeline that
// touches the DOM/latch; every downstream module takes degraded as a passed-in
// argument.
function readRouteBuildOptions(tripMode) {
    return {
        tripMode,
        winterMode: document.getElementById('winterMode').checked,
        maxKm: parseFloat(document.getElementById('maxDistance').value),
        spread: getSpreadParams(),
        degraded: isSelfHostedDown(),
        avoidBacktracking: document.getElementById('avoidBacktracking').checked,
    };
}

// Trip-mode distance label — the number the user types is one-way km or
// round-trip km depending on the radio. form-controls.js (change), settings.js
// (restore) and share-link.js (a restored link) all call this so the two strings
// live in one place.
function syncDistanceLabel() {
    document.getElementById('distanceLabel').textContent =
        readTripMode() === 'one-way' ? 'One-way distance (km)' : 'Round-trip distance (km)';
}

globalThis.readTripMode = readTripMode;
globalThis.getSpreadParams = getSpreadParams;
globalThis.readRouteBuildOptions = readRouteBuildOptions;
globalThis.syncDistanceLabel = syncDistanceLabel;
