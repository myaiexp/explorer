// Route to a destination the user already has — the two "we know where we're
// going" flows: build a route to a chosen point (pick-on-map, shared link) and
// re-display a stored history/favorite entry. Loaded after route-options.js
// (readRouteBuildOptions), route-view.js (displayRoute), route-dispatch.js (buildRouteForMode),
// map-view.js (clearMap), loading.js (rejectIfBuilding) and history.js (saveToHistory);
// resolved as globals at call time. Neither picks a destination — that's generate.js.

// Shared 'build → clear → display → save' body for pick-on-map and shared-link
// restore. Both build a route for the chosen trip mode (options from
// readRouteBuildOptions), replace the map with it, and save it to history.
// Callers differ only in where start/label/destName/tripMode come from and which
// progress message precedes the build:
//   loadingMessage   emitted via onProgress before the build (unconditional)
//   buildingMessage  forwarded to buildRouteForMode (shown for one-way and degraded builds)
async function buildAndDisplay(startLat, startLng, destLat, destLng, {
    tripMode, locationInput, destName, onProgress,
    loadingMessage = null, buildingMessage = null, poiCategory = null,
}) {
    if (loadingMessage) onProgress(loadingMessage);
    const r = await buildRouteForMode(startLat, startLng, destLat, destLng, {
        ...readRouteBuildOptions(tripMode),
        onProgress,
        buildingMessage,
    });
    // Clear only now that the replacement is in hand. Clearing before the
    // await would let a throwing build leave a blank map — displayRoute is never
    // reached, so its dashed straight-line fallback never runs either — while
    // the result panel and the session still described the route that had just
    // been wiped off the map. Same principle as the spread reroute's
    // keep-the-previous-view rule. It must still run BEFORE
    // displayRoute, which adds markers/circles/lines on top rather than
    // replacing them.
    clearMap();
    const session = displayRoute({
        startLat, startLng, destLat, destLng,
        outbound: r.outbound, ret: r.return,
        locationInput, destName, tripMode,
        poiCategory: poiCategory ?? null,
    });
    // Same gate as generateDestination, same owner: a trip missing a leg the
    // mode expects has a crow-flies stand-in inside its total, and persisting
    // that stores a guess as measured km (measured-walk.js isMeasuredWalk).
    if (isMeasuredWalk(r.outbound, r.return, tripMode)) saveToHistory(session);
}

// Re-display a stored history/favorite entry. Lives here rather than in
// history.js because it is a render, not history CRUD — favorites.js does
// not depend on history.js.
function restoreResult(entry) {
    // The list rows stay clickable during a build, and a build draws over
    // whatever is on screen when it resolves. A spread reroute also puts back the
    // session it started from, so the panel would name this entry while the lines,
    // the session and its visitId belonged to the other route.
    if (rejectIfBuilding()) return;
    clearMap();
    // Prefer the real per-leg distances when the entry has them. Legacy entries
    // (saved before per-leg distances existed, or pulled from the cloud where
    // only the total is stored) fall back to assigning the whole total to the
    // outbound leg — numerically correct for the displayed total, which is all
    // displayRoute renders.
    //
    // UNITS: this is the km→metres boundary back into OSRM shape. Persisted
    // entry fields (distance / routeDistance / returnRouteDistance) are
    // KILOMETRES; the fake route objects below must carry METRES, because
    // displayRoute feeds them to computeRouteTotals, which divides by 1000.
    const hasLegDist = typeof entry.routeDistance === 'number';
    const outbound = entry.routeCoords
        ? { coords: entry.routeCoords,
            distance: (hasLegDist ? entry.routeDistance : entry.distance) * 1000,
            duration: entry.routeDuration || 0 }
        : null;
    let ret = null;
    if (entry.returnRouteCoords) {
        ret = { coords: entry.returnRouteCoords,
            distance: (hasLegDist ? (entry.returnRouteDistance || 0) : 0) * 1000,
            duration: entry.returnRouteDuration || 0 };
    } else if (outbound && entry.tripMode !== 'one-way') {
        // A round trip with an outbound but no return geometry still has a
        // COMPLETE stored total — entry.distance already covers the whole walk.
        // Passing null would make computeRouteTotals substitute the crow-flies
        // distance on top of it, so the entry would grow by a straight line every
        // time it was opened. A zero-distance stub says "measured,
        // contributes nothing". Only when the outbound exists: with neither leg
        // stored, the straight-line double IS the intended display.
        ret = { coords: [], distance: 0, duration: 0 };
    }
    // No saveToHistory here: re-displaying an existing history/favorite entry
    // must not create a new one.
    displayRoute({
        startLat: entry.startLat, startLng: entry.startLng,
        destLat: entry.destLat, destLng: entry.destLng,
        outbound, ret,
        locationInput: entry.startLabel, destName: entry.destName, tripMode: entry.tripMode,
        poiCategory: entry.poiCategory ?? null,
    });
}

globalThis.buildAndDisplay = buildAndDisplay;
globalThis.restoreResult = restoreResult;
