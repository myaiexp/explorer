// The script load-order edges tests load by — a subset of index.html's order.
// Pure data with no imports, so plain Node (scripts/test-related.mjs) can read it
// as well as tests/helpers/load.js.

/**
 * Load-order edges, as "load these before that". Entries list DIRECT
 * dependencies only — loadScripts walks the graph transitively.
 *
 * What belongs here: the real-source dependencies a module needs when a test
 * loads it for real. List only the collaborators its suites load for real and
 * leave out the ones any of them fakes on globalThis, because pulling in the real
 * source would clobber the stub. A module can have both (visited, route-view);
 * one whose collaborators are all faked (route-dispatch, prefs-modal) needs no
 * entry. A real script that only one suite wants goes in that suite's own
 * loadScripts call. When a module gains a real dependency — as screening.js did when it
 * moved to geo-utils' haversineM — adding the edge here is the single edit, and
 * every test that loads the module picks it up.
 */
export const SCRIPT_DEPS = {
    'geometry':     ['geo-utils'],
    'loop-quality': ['geo-utils'],
    'novelty':      ['geo-utils'],
    'screening':    ['geo-utils', 'novelty'],  // novelty supplies partialShuffle (capPool dep)
    'fit-encoder':  ['geo-utils'],             // cumulativeMeters
    'fit-course-points': ['geo-utils'],        // haversineM, cumulativeMeters
    // Sampling interpolates with haversineM; fetch goes through fetchWithTimeout.
    'elevation':    ['net', 'geo-utils'],
    // fetchWithTimeout, plus haversineKm for snapToRoad's distance check.
    'osrm':         ['net', 'geo-utils'],
    // osrm owns fetchRouteThrough + snapToRoad; overpass owns
    // fetchCorridorJunctions, which buildJunctionLoop calls; geometry owns
    // loopVias, which both loop builders call.
    'loop-builders': ['osrm', 'overpass', 'geometry', 'loop-quality'],
    // fetchWithTimeout, plus kmToDegLat/Lng for the corridor bbox padding. The
    // pool bbox/distance math moved server-side with the Overpass queries.
    'overpass':     ['net', 'geo-utils'],
    // measured-walk is its own script so these load the real rule without
    // session.js, which a suite names itself when it needs it.
    'result-panel': ['session-state', 'measured-walk'],
    // The visited counter counts rows visitRenderParts accepts, and the create
    // gate is isMeasuredSession. Other visited.js collaborators are faked by its
    // tests; these are the real predicates.
    'visited':      ['visit-shape', 'measured-walk'],
    // computeSpreadParams; isSelfHostedDown is faked by its tests.
    'route-options': ['geometry'],
    // geometry (pointsAlongPath) + result-panel are pure/real collaborators named
    // in the header; map-view / session / elevation / favorites are faked by
    // route-view tests.
    // map-view.test.js loads map-view.js for real against a Leaflet stub, but
    // map-view is not a SCRIPT_DEPS key: adding it would force route-view to
    // list it via the reverse-completeness check and clobber those stubs.
    'route-view':   ['session-state', 'geometry', 'result-panel'],
    'visits-io':    ['visit-shape'],
    // renderDestRows gates each stored row on the real destCoordsOrNull;
    // storedRowIndex tells a usable id by the real idOrNull.
    'list-item':    ['visit-shape'],
    // The row's × button is list-item's buildDeleteButton, and its delete finds
    // the stored row through storedRowIndex.
    'saved-locations': ['list-item'],
    // The synced-down trip rows go through the same normalizeVisit gate an
    // uploaded backup file does, so visit-shape must load first.
    'sync-sections': ['visit-shape'],
    // Both read SyncOutbox when their IIFE runs.
    'sync-quota-hold': ['sync-outbox'],
    'sync-flush':   ['sync-outbox', 'sync-quota-hold'],
    'sync':         ['sync-flush', 'sync-sections', 'sync-consent', 'sync-load', 'sync-init', 'sync-accept', 'sync-delete'],
    // Missed changes are replayed against the stored sections.
    'sync-consent': ['sync-sections'],
    // The download wipes, snapshots and restores the sections; the state machine
    // merges or populates them.
    'sync-load':    ['sync-sections'],
    'sync-init':    ['sync-sections'],
    // Stored rows go through the real normalizeVisit / idOrNull rules.
    'sync-repair':  ['visit-shape'],
    // accept() reads, repairs and rewrites the local sections it uploads.
    'sync-accept':  ['sync-sections', 'sync-repair'],
    // restoreFromHash gates on inFinland so a shared Stockholm link never hits
    // OSRM-foot, then refreshes the distance label (route-options) and the
    // save-location star (saved-locations). Its other collaborators are faked.
    'share-link':   ['bbox', 'route-options', 'saved-locations'],
};
