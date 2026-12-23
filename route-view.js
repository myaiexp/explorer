// The route view — render a resolved route onto the map + result panel and make
// it the current session.
//
// It renders what it is given and never reads the walk form (route-options.js):
// the form can change during a build, and a restored entry was built under
// settings nobody stored.
//
// Loaded after geometry.js, session-state.js and result-panel.js (the
// collaborators tests load for real).
//
// map-view.js (markers/polylines/route color), session.js
// (computeRouteTotals/routeSessionFields), elevation.js and favorites.js
// resolve as globals at call time — tests fake them. Every path that puts a
// route on screen ends up in displayRoute: generate.js directly, pick-mode.js /
// share-link.js / the history + favorites lists via route-restore.js, and
// spread-control.js via renderRouteTail.

// ─── Duration badges ──────────────────────────────────────────────────────────

// `noRoute` means routing produced nothing and the map is showing the dashed
// straight-line placeholder. computeRouteTotals still hands us a number — it
// substitutes the crow-flies distance for a missing leg — but presenting that
// as a measured walk, with bike and car times derived from it, is the badge
// asserting a walk that was never routed. Say straight-line instead, and drop
// the derived estimates.
//
// `estimated` is the wider question that covers it: ANY substituted leg,
// including the partial case (a round trip whose return alone failed), where
// half the total is a guess and totalDuration counts only the leg that routed
// — so the walk badge would under-report by roughly half. Mark the
// distance and drop every time derived from it; only the leg count differs
// between the two cases, so only the label does.
function updateDurationBadges(totalWalkKm, walkDurationSec, tripMode, { noRoute = false, estimated = noRoute } = {}) {
    const label = tripMode === 'one-way' ? 'one way' : 'round trip';
    const badge = noRoute ? 'km straight line' : `km ${label} (est.)`;
    document.getElementById('distanceBadge').textContent = estimated
        ? `~${totalWalkKm.toFixed(1)} ${badge}`
        : `${totalWalkKm.toFixed(1)} km ${label}`;

    const walkEl = document.getElementById('walkBadge');
    if (walkDurationSec > 0 && !estimated) {
        walkEl.textContent = `🚶 ~${Math.round(walkDurationSec / 60)} min`;
        walkEl.style.display = 'inline-block';
    } else {
        walkEl.style.display = 'none';
    }

    const bikeEl = document.getElementById('bikeBadge');
    const carEl  = document.getElementById('carBadge');
    if (totalWalkKm > 0 && !estimated) {
        bikeEl.textContent = `🚲 ~${Math.round(totalWalkKm / 15 * 60)} min`;
        bikeEl.style.display = 'inline-block';
        carEl.textContent  = `🚗 ~${Math.round(totalWalkKm / 35 * 60)} min`;
        carEl.style.display  = 'inline-block';
    } else {
        bikeEl.style.display = 'none';
        carEl.style.display  = 'none';
    }
}

// ─── Google Maps directions URL ──────────────────────────────────────────────

// Where along each leg the round-trip link pins a waypoint. Three per leg plus
// the destination is 7, inside the Maps URL limit of 9.
const LINK_LEG_FRACTIONS = [0.25, 0.5, 0.75];

// Google Maps walking link for the route on screen. A round trip's waypoints are
// sampled from the drawn legs, not recomputed from the loop settings: a junction
// loop may have been built in either direction, and a restored entry stores no
// settings. A leg that did not route adds no waypoints, so with neither leg the
// link is a plain out-and-back to the destination.
function buildDirectionsUrl(startLat, startLng, destLat, destLng, tripMode, outbound, ret) {
    const base = 'https://www.google.com/maps/dir/?api=1&travelmode=walking';
    if (tripMode === 'one-way') {
        return `${base}&origin=${startLat},${startLng}&destination=${destLat},${destLng}`;
    }

    const waypoints = [
        ...pointsAlongPath(outbound?.coords, LINK_LEG_FRACTIONS),
        { lat: destLat, lng: destLng },
        ...pointsAlongPath(ret?.coords, LINK_LEG_FRACTIONS),
    ].map(p => `${p.lat.toFixed(6)},${p.lng.toFixed(6)}`).join('|');

    return `${base}&origin=${startLat},${startLng}&destination=${startLat},${startLng}&waypoints=${waypoints}`;
}

// ─── Display route results on map ────────────────────────────────────────────

// Numbers the renders, so an elevation response can tell whether the route it was
// requested for is still the one on screen.
let elevationRender = 0;

// Shared render tail for the two route-drawing paths — first render (displayRoute)
// and spread reroute (rerouteWithCurrentSpread): draw the outbound + return
// polylines in the glow style, fit the map to them, update the duration badges +
// Google Maps directions link, and kick off the (non-blocking) elevation refetch.
// Returns the computed { totalWalkKm, totalDuration } so callers can stamp the
// session. `fallbackStraight` draws the dashed straight-line placeholder when
// there are no route coords — first render only; reroute passes false so a spread
// change that yields no route simply leaves the previous view in place.
function renderRouteTail(startLat, startLng, destLat, destLng, outbound, ret, tripMode, color, { fallbackStraight = false } = {}) {
    // Outbound + return read as one continuous walk; direction is conveyed by
    // the start dot vs dest pin.
    const allCoords = drawRoutePair(outbound, ret, color);
    // Captured before the fallback push below, which fills allCoords with the
    // two straight-line endpoints and would otherwise erase the distinction.
    const noRoute = allCoords.length === 0;
    if (noRoute && fallbackStraight) {
        drawRouteGlow([[startLat, startLng], [destLat, destLng]], color, { dashed: true });
        allCoords.push([startLat, startLng], [destLat, destLng]);
    }
    if (allCoords.length > 0) {
        map.fitBounds(L.latLngBounds(allCoords).pad(0.15));
    }

    const straightKm = haversineKm(startLat, startLng, destLat, destLng);
    const { totalWalkKm, totalDuration, estimated } =
        computeRouteTotals(outbound, ret, straightKm, tripMode);
    updateDurationBadges(totalWalkKm, totalDuration, tripMode, { noRoute, estimated });

    document.getElementById('directionsLink').href =
        buildDirectionsUrl(startLat, startLng, destLat, destLng, tripMode, outbound, ret);

    // Fetch elevation profile (non-blocking). The previous route's chart goes
    // whether or not this route has geometry to chart, and a response that lands
    // after a later render is dropped.
    const thisRender = ++elevationRender;
    document.getElementById('elevationContainer').classList.remove('active');
    const routeCoords = [
        ...(outbound ? outbound.coords : []),
        ...(ret ? ret.coords : [])
    ];
    if (routeCoords.length > 0) {
        fetchElevations(routeCoords)
            .then(el => { if (thisRender === elevationRender) renderElevationChart(el, color); })
            .catch(() => {});
    }

    return { totalWalkKm, totalDuration };
}

// Render a resolved route on the map + result panel and set it as the current
// session. Pure display + session build — it does NOT persist. Callers that
// create a genuinely new route (generateDestination, buildAndDisplay) call
// saveToHistory(session) themselves; restoreResult re-displays an existing entry
// and so must NOT: that would unshift a duplicate history entry and sync it to
// the cloud on every history/favorite click.
// Returns the built session (also stored via session-state.js).
function displayRoute({ startLat, startLng, destLat, destLng, outbound, ret,
                        locationInput, destName, tripMode, straightMax = 0, straightMin = 0,
                        poiCategory = null }) {
    const routeColor = getRouteColor();

    // Markers + radius circles (map-view.js owns the mutable Leaflet state).
    addStartMarker(startLat, startLng, locationInput);
    addDestMarker(destLat, destLng, routeColor);
    addRadiusCircles(startLat, startLng, straightMax, straightMin);

    // Draw polylines, fit bounds, badges, directions link, elevation.
    const { totalWalkKm } = renderRouteTail(
        startLat, startLng, destLat, destLng, outbound, ret, tripMode, routeColor,
        { fallbackStraight: true });

    // Result panel (dest-specific bits the reroute path doesn't touch)
    const nameEl = document.getElementById('destName');
    if (destName) {
        const mapsUrl = `https://www.google.com/maps/search/${encodeURIComponent(destName)}/@${destLat},${destLng},17z`;
        const a = document.createElement('a');
        a.href = mapsUrl;
        a.target = '_blank';
        a.textContent = destName;
        nameEl.replaceChildren(a);
        nameEl.style.display = 'block';
    } else {
        nameEl.replaceChildren();
        nameEl.style.display = 'none';
    }

    document.getElementById('destCoords').textContent =
        `${destLat.toFixed(6)}, ${destLng.toFixed(6)}`;
    document.getElementById('streetViewLink').href =
        `https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${destLat},${destLng}`;

    document.getElementById('resultPanel').classList.add('active');

    const session = setCurrentSession({
        startLat, startLng, startLabel: locationInput,
        destLat, destLng, destName: destName || null,
        tripMode: tripMode || 'round',
        // Caller-supplied — never the live #locationTypeSelect. Restore /
        // pick-on-map / share-link have no category of their own and pass
        // null; generateDestination forwards the dropdown that produced the dest.
        poiCategory: poiCategory ?? null,
        distance: totalWalkKm,
        ...routeSessionFields(outbound, ret),
    });

    // Panel state that follows from the session, in one place — every entry
    // point (generate, pick-on-map, shared link, history/favorite restore) gets
    // the same derivation instead of setting the buttons itself.
    updateFavoriteBtn();
    syncMarkVisitedBtn();
    return session;
}

globalThis.updateDurationBadges = updateDurationBadges;
globalThis.buildDirectionsUrl = buildDirectionsUrl;
globalThis.renderRouteTail = renderRouteTail;
globalThis.displayRoute = displayRoute;
