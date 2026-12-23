// The "routed end to end" rule — whether a walk's distance was measured rather
// than estimated. Pure and dependency-free, so any module (and any suite that
// stubs session.js) can load it. Loaded before every script that reads it.

// Is this leg pair a walk that was actually routed, end to end? The one owner of
// the persist rule for history / visits / the cloud backup, and of whether a
// reroute is usable: a round trip needs BOTH legs, a one-way only its outbound.
// Anything less has a fabricated distance inside its total (computeRouteTotals,
// session.js), and the persisted row stores that as plain measured km with
// nothing marking it.
//
// Coords, not truthiness: a truthy leg with empty coords is a failed route in a
// route object's clothing and draws nothing on the map either.
// computeRouteTotals deliberately stays on truthiness — restoreResult hands it a
// zero-distance, coord-less return stub to mean "measured, contributes nothing".
function isMeasuredWalk(outbound, ret, tripMode) {
    if (!outbound?.coords?.length) return false;
    if (tripMode !== 'one-way' && !ret?.coords?.length) return false;
    return true;
}

// The same rule for a session, which holds its legs as flat coord fields
// (routeSessionFields, session.js). No session is not a measured walk.
function isMeasuredSession(session) {
    if (!session) return false;
    return isMeasuredWalk(
        { coords: session.routeCoords },
        { coords: session.returnRouteCoords },
        session.tripMode,
    );
}

globalThis.isMeasuredWalk = isMeasuredWalk;
globalThis.isMeasuredSession = isMeasuredSession;
