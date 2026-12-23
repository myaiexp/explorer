// Result-panel button state, derived from the session on screen. Loaded after
// session-state.js and measured-walk.js (isMeasuredSession); resolved as globals
// at call time.

// The mark-visited button is DERIVED state, never independent DOM state: it
// always reflects whether the session currently displayed has a recorded visit.
// Called from every path that swaps the session (displayRoute) or the visit
// (toggleVisited).
//
// Setting it imperatively at each site desyncs two ways: opening
// a history entry after marking a route visited kept the 'Visited! (undo)' label
// over a session with no visitId, so the undo click fell through to the create
// branch and silently recorded the restored route as an extra walk; and a spread
// reroute cleared the label while keeping visitId, so the next click deleted a
// visit the button said had never been made.
function syncMarkVisitedBtn() {
    const session = getCurrentSession();
    const visited = Boolean(session && session.visitId);
    const btn = document.getElementById('markVisitedBtn');
    // Undo stays available even when the stored walk has no geometry. A new
    // mark does not: the distance would be the crow-flies stand-in.
    const canMark = visited || isMeasuredSession(session);
    btn.classList.toggle('marked', visited);
    btn.disabled = !canMark;
    btn.title = canMark
        ? ''
        : 'This route was not fully routed, so its distance is an estimate and is not saved as a walk.';
    btn.textContent = visited ? 'Visited! (undo)' : 'Mark as visited';
}

globalThis.syncMarkVisitedBtn = syncMarkVisitedBtn;
