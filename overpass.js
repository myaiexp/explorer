// junctions-cache client — POI / road candidate pools and the corridor junctions,
// fetched from the server-side Overpass cache. No DOM. Loaded after net.js (for
// fetchWithTimeout) and geo-utils.js (for kmToDegLat / kmToDegLng / haversineKm).
// The fetchers take all inputs as params and return plain {lat,lng[,name]} arrays.
//
// Query assembly, the Overpass retry + status-slot loop, OSM element extraction
// and the annulus filter live in junctions-cache (src/overpass-pools.ts,
// src/lookups.ts, src/routes/pools.ts) behind POST /api/junctions/pois and
// POST /api/junctions/roads, so the browser receives a sampled pool of
// coordinates instead of the raw OSM elements: a 3.85 km road query is
// 5.2 MB / 14,043 elements over mobile data.
//
// The service takes catalog KEYS and preset NAMES, never Overpass filter
// strings — a client that could name a filter could inject a query against our
// own instance — which is why poi-types.js's `filter` values stay in the
// browser only to describe the dropdown.
//
// Start coordinates travel in the POST body, never the query string, so nginx
// access logs cannot persist a walker's home.

// One request per pool, no client retry budget — the service
// owns the retries and the slot waiting. 60s matches the proxy_read_timeout in
// deploy/nginx-junctions.conf, which is the real ceiling on a cache miss that
// has to reach Overpass.
const POOL_TIMEOUT_MS = 60000;

// The widest radius the service accepts around a start; past it, it answers 400.
// The form allows a 100 km walk, so requests are cut to this. Twin of MAX_RADIUS_KM
// in junctions-cache/src/lib/parse-request.ts, pinned by tests/pool-radius-limit.test.js.
const MAX_SERVICE_RADIUS_KM = 50;

// POST to junctions-cache and hand back the parsed JSON. Every non-2xx throws
// the same busy error: a 400, a 413, a 429 and a 502 are all "try again" to a walker.
async function postJunctionsCache(path, body) {
    const response = await fetchWithTimeout(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
    }, POOL_TIMEOUT_MS);
    if (!response.ok) {
        throw new Error('POI search is busy. Please try again.');
    }
    return response.json();
}

// POST a pool request for the ring between minKm and maxKm around the start and
// hand back the raw candidate array. A ring that reaches past the service's limit
// is searched up to it, since a nearer destination is still within the budget; one
// that starts at the limit or beyond holds nothing the service can find.
//
// The reject-vs-empty distinction is load-bearing: resolveCandidatePool has
// separate branches (and separate progress messages) for "the lookup failed"
// and "the lookup found nothing". So every non-2xx — 400 bad body, 413 body too
// large, 429 too many lookups, 502 upstream busy — throws, and a 200 resolves, even with an empty
// pool. A 200 whose body somehow carries no candidates array is read as an
// empty pool rather than an error: "nothing nearby, using a random point" is
// the better failure for a walker than no walk at all.
async function fetchCandidatePool(path, { minKm, maxKm, ...rest }) {
    if (minKm >= MAX_SERVICE_RADIUS_KM) return [];
    const data = await postJunctionsCache(path, {
        ...rest, minKm, maxKm: Math.min(maxKm, MAX_SERVICE_RADIUS_KM),
    });
    return Array.isArray(data.candidates) ? data.candidates : [];
}

// `types` is a catalog key, a list of keys, or the string 'all' (the "any POI"
// option — the server expands it to the whole catalog). A scalar key is wrapped
// here, which is why destination-resolve.js can pass poiType.key through as-is.
async function fetchPOIsInRadius(startLat, startLng, minKm, maxKm, types) {
    const selector = (types === 'all' || Array.isArray(types)) ? types : [types];
    const candidates = await fetchCandidatePool('/api/junctions/pois', {
        startLat, startLng, minKm, maxKm, types: selector,
    });
    // The wire OMITS `name` for an unnamed OSM element; this function's contract
    // has always been an explicit null (destination-resolve.js reads dest.name
    // straight into destName). Normalize rather than passing the array through.
    return candidates.map(c => ({ lat: c.lat, lng: c.lng, name: c.name || null }));
}

async function fetchRoadsInRadius(startLat, startLng, minKm, maxKm, winterMode = false) {
    const candidates = await fetchCandidatePool('/api/junctions/roads', {
        startLat, startLng, minKm, maxKm,
        exclude: winterMode ? 'winter' : 'default',
    });
    return candidates.map(c => ({ lat: c.lat, lng: c.lng }));
}

// The radius a corridor request carries when the max-distance field is empty; a
// pick, a shared link and a reroute don't require it. The start has to go along
// regardless: the service treats a request without one as a plain bbox lookup, and
// the start could be read back off that bbox. The stand-in covers a short walk.
// Past the cap the service fetches the corridor alone, because a wider box around
// the start can exceed its response cap in a city.
const MAX_STAND_IN_KM = 3;

function corridorRadiusKm(startLat, startLng, destLat, destLng, offsetKm, maxKm) {
    if (Number.isFinite(maxKm) && maxKm > 0) return Math.min(maxKm, MAX_SERVICE_RADIUS_KM);
    const reachKm = haversineKm(startLat, startLng, destLat, destLng) + offsetKm;
    return Math.min(MAX_STAND_IN_KM, Math.max(1, Math.ceil(reachKm)));
}

// Fetch OSM junctions in the start/dest corridor via the shelly cache
// (mase.fi/api/junctions). Start/radius go in the POST body — never the
// query string — so nginx access logs cannot persist home coords.
// maxKm is the caller's budget (passed in, never read from the DOM) so
// the cache key matches the radius the caller works in. A corridor may reach past
// it (a pick-on-map destination, or a reroute after max distance was lowered);
// send the budget anyway, because the service covers that case from the bbox.
// Widening the radius here would square the area it has to fetch.
async function fetchCorridorJunctions(startLat, startLng, destLat, destLng, offsetKm, maxKm, onProgress, winterMode = false) {
    const minLat = Math.min(startLat, destLat);
    const maxLat = Math.max(startLat, destLat);
    const minLng = Math.min(startLng, destLng);
    const maxLng = Math.max(startLng, destLng);
    const midLat = (minLat + maxLat) / 2;
    const latPad = kmToDegLat(offsetKm);
    const lngPad = kmToDegLng(offsetKm, midLat);
    const bbox = `${minLat - latPad},${minLng - lngPad},${maxLat + latPad},${maxLng + lngPad}`;
    const exclude = winterMode ? 'winter' : 'default';
    const body = {
        bbox, exclude, startLat, startLng,
        maxKm: corridorRadiusKm(startLat, startLng, destLat, destLng, offsetKm, maxKm),
    };
    if (onProgress) onProgress('Searching for junctions…');
    const data = await postJunctionsCache('/api/junctions/junctions', body);
    return data.junctions || [];
}

// Explicit globalThis exports so the helpers load from non-script consumers
// (vm.compileFunction in tests/helpers/load.js) as well as the browser's
// window. That evaluator is function-scoped and does not hoist these
// declarations onto globalThis.
globalThis.POOL_TIMEOUT_MS = POOL_TIMEOUT_MS;
globalThis.MAX_SERVICE_RADIUS_KM = MAX_SERVICE_RADIUS_KM;
globalThis.fetchCandidatePool = fetchCandidatePool;
globalThis.fetchPOIsInRadius = fetchPOIsInRadius;
globalThis.fetchRoadsInRadius = fetchRoadsInRadius;
globalThis.fetchCorridorJunctions = fetchCorridorJunctions;
