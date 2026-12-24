// Visited walks — record/undo the displayed route as a visit, the visited counter,
// and the map overlay's visibility toggle. Loaded after storage.js (getVisits/
// VISITS_KEY), sync-helpers.js, session.js (snapshotSession),
// measured-walk.js (isMeasuredSession) and visit-shape.js (visitRenderParts).
//
// renderVisitedLayer and visitedLayerGroup live in map-view.js, and
// syncMarkVisitedBtn lives in the result panel. Both are resolved as globals
// at call time; the visited tests fake them, so they are not load deps.

// Overlay visibility is UI state owned here; the overlay itself (renderVisitedLayer,
// visitedLayerGroup) lives in map-view.js.
let visitedLayerVisible = true;

// The result panel's one visited button: record the route on screen, or undo the
// visit it already has.
function toggleVisited() {
    const session = getCurrentSession();
    if (!session) return;
    if (session.visitId) undoVisit(session);
    else recordVisit(session);
}

function recordVisit(session) {
    // An estimate's distance is a crow-flies stand-in (session.js); the button is
    // already disabled, and this refuses a direct call too. undoVisit has no such
    // gate, so a stored walk without geometry can still be removed.
    if (!isMeasuredSession(session)) return;

    const visit = snapshotSession(session, {
        poiCategory: session.poiCategory || null,
    });

    const visits = getVisits();
    visits.push(visit);
    // Never stamp session.visitId or re-render as visited when the local write
    // (and therefore the cloud mirror) did not land.
    if (!syncedPut(VISITS_KEY, visits, 'visits', visit.id, visit)) return;
    maybeRequestConsent();
    session.visitId = visit.id;
    refreshVisitedViews();
}

function undoVisit(session) {
    const undoneId = session.visitId;
    const visits = getVisits().filter(v => v?.id !== undoneId);
    // Gate session/UI updates on a durable local write. syncedDelete already
    // toasts on hard quota failure; stamping visitId=null while the row is
    // still in localStorage makes the button lie and the counter/layer disagree.
    if (!syncedDelete(VISITS_KEY, visits, 'visits', String(undoneId))) return;
    session.visitId = null;
    refreshVisitedViews();
}

// The button label is derived from the session's visitId, never set here — see
// syncMarkVisitedBtn in result-panel.js.
function refreshVisitedViews() {
    syncMarkVisitedBtn();
    updateVisitedCounter();
    renderVisitedLayer();
}

function toggleVisitedLayer() {
    const btn = document.getElementById('toggleVisitedLayerBtn');
    if (visitedLayerVisible) {
        map.removeLayer(visitedLayerGroup);
        visitedLayerVisible = false;
        btn.textContent = 'Show visited routes';
    } else {
        visitedLayerGroup.addTo(map);
        visitedLayerVisible = true;
        btn.textContent = 'Hide visited routes';
    }
}

function updateVisitedCounter() {
    // Same rows the overlay draws. A legacy row visitRenderParts rejects is
    // still stored, but it is not a place on the map, so it is not a count.
    const count = getVisits().filter((v) => visitRenderParts(v)).length;
    document.getElementById('visitedCount').textContent = `${count} visited`;

    const exploredEl = document.getElementById('exploredCount');
    if (count > 0) {
        const places = count === 1 ? 'place' : 'places';
        exploredEl.textContent = `${count} ${places} explored`;
        exploredEl.style.display = 'block';
    } else {
        exploredEl.style.display = 'none';
    }
}

globalThis.toggleVisited = toggleVisited;
globalThis.toggleVisitedLayer = toggleVisitedLayer;
globalThis.updateVisitedCounter = updateVisitedCounter;
