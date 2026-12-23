# Architecture

How Wander's four parts fit together, and what one Generate does from input to map. CLAUDE.md is the map; this is the depth behind it.

## Frontend

A vanilla static app with no build step. The repo-root `*.html`/`*.js`/`*.css` files and `fonts/` are served as-is from `/var/www/html/wander` (the copy rule is in `deploy/README.md`).

- **Script order.** Every script is a classic `defer`d `<script>` in `index.html`; each assigns its public names onto `globalThis` and reads its collaborators back off it. Load order is therefore dependency-significant. Dependency-bearing files declare their order in their header comment, and `SCRIPT_DEPS` (`tests/helpers/script-deps.js`) is the single ordered graph — check it before reordering a script tag.
- **One-way dependencies.** `app.js` is the composition root and owns no feature: it wires modules and paints the first frame, and nothing calls back into it.
- **Session state.** The route on screen lives in `session-state.js` behind `getCurrentSession()` / `setCurrentSession()`.
- **Form reads.** `route-options.js` is the one reader of the walk form for a route build. `route-view.js` renders only what it is passed, so the Google Maps link is sampled from the drawn legs and cannot drift from them when the form changes.
- **The build mutex.** Every route build runs through `withLoading` in `loading.js`, which is also the one-build-at-a-time mutex. The entry points (Enter, Ctrl+Enter, surprise, pick-on-map, the spread slider) bypass the disabled generate button, so overlap is prevented in `withLoading`, not per button.
- **Finland only.** Starts outside `bbox.js` `FINLAND_BBOX` are rejected after geocode (`resolveStart` in `location-input.js`) and when restoring a shared link (`restoreFromHash` in `share-link.js`, start and dest).
- **Styles.** `docs/design.md` is the design system (colors, typography, components, layout). The stylesheet is split by region into top-level `style-*.css` files (base → panel → controls → result → modals); `index.html` links them in that order, and the cascade depends on it. They stay top-level because deploy copies only top-level `*.css`.
- **Local dev reaches only the absolute-URL services.** Under `python3 -m http.server` the page's relative API paths resolve against localhost and fail (404 for a GET, 501 for any other method): junctions-cache (`/api/junctions/{pois,roads,junctions}`, `overpass.js`) and cloud backup (`/wander/api`, `sync.js`). So the POI and road destination types fall back to an unnamed random point ("Overpass unavailable, using random point…"): the generate succeeds without having exercised the pools. Round trips lose junction snapping and fall back to `buildLoop`, and every cloud-backup action fails. OSRM routing (absolute `https://mase.fi/api/osrm-fi`, which sends a wildcard CORS header), Nominatim geocoding, the Open-Meteo elevation chart and the random-point destination ("location (anywhere)") work. Anything touching the pools, junctions or sync has to be checked on the deployed `/wander/`.

## Cloud-backup API (`server/`)

Node 24 + Hono + Drizzle + Postgres, exposed via nginx at `/wander/api/*` over the socket-activated `/run/wander-api.sock` (0660 root:www-data — the only path on which it trusts `X-Real-IP`). systemd unit `wander-api.service` runs as the `wander` system user with `ProtectHome` + `MemoryMax=512M` and serves the built `dist/`. DB `wander` (user `wander`); the connection string is `DATABASE_URL` in `server/.env`. Migrations live under `server/drizzle/`.

**Auth model.** Accounts use a hashed bearer token, issued once by `POST /api/accounts`; the SHA-256 digest is in `server/src/lib/token-hash.ts` and compared constant-time in `server/src/middleware/auth.ts`. Every read and write is authenticated; a missing account and a wrong token both return 401. Writes are capped at 10,000 rows/section and 32 MiB of stored text and jsonb/account; past a 1 GiB database, new accounts and growing writes get 507. GET omits older geometry unless `?geometry=full` (413 above 8 MiB); `GET /api/:username/archive/:section` is the cursor-paged escape hatch for an archive past that 413.

The client carries the token in the URL fragment and always confirms before adopting a link-sourced account. The bearer lives in origin-wide `localStorage` (`walk_cloud_backup`), so XSS anywhere on `https://mase.fi` is cloud-backup takeover — accepted same-origin trust. Full contract: `server/README.md`.

### Cloud-backup client (`sync*.js`)

Local storage is the source of truth; the cloud is a backup the browser writes to through a durable queue. Nine classic scripts, with one owner for each concern:

- **`sync.js`** owns the auth triple (`_state` / `_username` / `_token`), the `walk_cloud_backup` consent record and the authenticated transport, and exposes `window.WanderSync` (`init`, `accept`, `decline`, `deleteAccount`, `requestConsent`, `mutate`, `getState`). The other eight hold no account state; sync.js injects what they need.
- **`sync-helpers.js`** is the only write path for the four synced collections (visits, favorites, saved locations, history): write localStorage first, then `WanderSync.mutate` — and only if the local write landed, so the queue never claims a change localStorage refused. `importVisits` in `visits-io.js` is the one exception: one batch write, then a mutate per row.
- **`sync-outbox.js`** owns the outbox — `walk_sync_outbox` in localStorage, so it survives a reload. Every tab shares that one key, so each entry gets a `queueId` and is removed by it, never by position; removing an entry that landed also removes older entries for the same row. It also holds the cross-tab `navigator.locks` flush lock.
- **`sync-quota-hold.js`** picks the next entry to send. A put refused with 409 (account at its row or byte cap) or 507 (the whole service at its storage ceiling) stays queued but is passed over, with one toast, and is retried after a batch of deletes has landed or on the next page load; a retry pass stops at a section's first refusal, and deletes jump ahead while anything is held. A held put drops its payload and is re-read from the local section when sent, so waiting puts do not fill localStorage.
- **`sync-flush.js`** is the single-flight pump that sends one entry at a time: 2xx removes it, 429 waits for `Retry-After` (5 s if that is not a positive number of seconds, an hour at most), 401/403 freezes the pump with the queue intact until consent is re-bound, 409 or 507 on a put holds it, any other 4xx drops that one entry, and any other 5xx or a network error backs off 1 s → 60 s. The pump sends nothing while `getUsername()` is null: not accepted, or `init()` still running.
- **`sync-init.js`** is the load-time state machine, run once per page load. It canonicalises an `/explorer/` URL to `/wander/`, then picks one of five cases: (1) no account in the URL → restore from the consent record; (2) the URL names the account this device already accepted → GET the account and *merge* it into local; (3) a link with a token on an empty, never-consented device → confirm, then populate; (4/5) a link with a token over existing local data or a different account → confirm, download first, and wipe + populate only once the GET has succeeded, rolling back on failure. A bare link without a token for a foreign account changes nothing.
- **`sync-accept.js`** turns an anonymous device into an account: `POST /accounts`, a repair of the stored rows, then an import of all four sections before the account counts as bound. A mutation made while the import is in flight is in neither its payload nor the outbox, so it is held in memory, queued once the account is bound and dropped if the import fails. If the import fails it deletes the new account (best effort) before dropping the token, since nothing could reach that account again.
- **`sync-repair.js`** makes stored rows acceptable to that import, which the server refuses whole over one bad row. Trip rows go through `normalizeVisit`, and every row gets a valid id unique in its section. Only the ids are written back locally; a row that cannot be repaired stays on the device, is left out of the upload, and is counted in the toast.
- **`sync-sections.js`** is the pure local-data layer: merge, populate, wipe and restore of the four sections, plus normalisation of server rows. It stores history newest-first, because the recent-routes list renders and indexes the stored order.

**A reload merge must not undo a mutation still in the outbox.** Case 2 merges by last-write-wins on `updatedAt`, but a queued mutation has not reached the server yet, so the GET snapshot predates it. `mergeSection` therefore takes the outbox, and the last queued op on an id overrides the timestamps: a queued delete keeps the server row out, and a queued put keeps the local row (app-written rows carry no `updatedAt`, so last-write-wins would hand them to the stale server copy). `init()` holds the pump until the state machine settles — released in `finally` — so an entry cannot flush and leave the queue between the GET and the merge. The outbox has no owner field: `init()` clears it after a successful switch to a different account and `deleteAccount` clears it too, so Case 2 is the only path that reads it. Guarded by `tests/sync-outbox-merge.test.js`.

## Candidate and junction lookups (`junctions-cache/`)

A separate Hono microservice and **the app's only Overpass client** — the browser never queries an Overpass instance directly. It serves three cached, start-anchored lookups: road junctions (`/junctions`, for via snapping), POI candidates (`/pois`) and road candidates (`/roads`). The two pool endpoints do the annulus filtering and 45-candidate capping server-side, so a generate ships kilobytes instead of the megabytes a raw road query returns.

It runs on **shelly**, not the VPS, as `wander-junctions.service`, and VPS nginx proxies `/api/junctions/` to it over the tailnet. Host, port, paths, endpoints, cache modes and deploy: `junctions-cache/README.md`; the unit itself: `deploy/wander-junctions.service`.

Its Overpass upstream is `wander-overpass.service`, a pinned `wiktorn/overpass-api` container on shelly holding the Geofabrik Finland extract on `127.0.0.1:5002`, refreshed hourly from Geofabrik diffs. Public `overpass-api.de` is a fallback only, reached behind a 5-minute local-down latch. See `deploy/shelly-overpass/README.md`.

## Routing (OSRM)

Walking routes go to self-hosted OSRM-foot at `https://mase.fi/api/osrm-fi` (`deploy/shelly-osrm/`), falling back to public FOSSGIS OSRM only when that is unreachable (degraded mode, below).

## One Generate, end to end

1. The user enters a starting location (address or lat/lng) and a max distance in km — or a walking time in minutes, which `time-budget.js` converts to that km at 5 km/h.
2. Address inputs are geocoded via Nominatim; `resolveStart` then rejects a start outside `FINLAND_BBOX`.
3. `resolveCandidatePool` (`destination-resolve.js`) picks a destination pool: a POI (nature, food, activity, culture, or `any POI` — the default), a random road point, or a fully random point. POI and road pools come from junctions-cache `/pois` and `/roads` through `overpass.js`, which sends catalog keys only. A failed lookup, an empty pool or an unknown POI key falls back to random points in the same radius, with a progress message naming which. That radius is the distance budget divided by a per-mode constant in `generate.js`, since the walk is longer than the crow-flies distance: `ONE_WAY_SCALE` for one-way, `ROUND_TRIP_SCALE` for a round trip, `ROUND_TRIP_SCALE_WIDE` for a round trip with `#avoidBacktracking` on. The comment above the constants explains the values.
4. `screenCandidatePool` (`destination-resolve.js` → `screening.js`) drops water-locked candidates with one OSRM `/table` call.
5. OSRM builds the walk. Round trips run `findBestLoop` → `buildJunctionLoop` (envelope vias snapped to junctions-cache junctions, both chiralities), falling back to `buildLoop` (vias snapped with OSRM nearest); one-way is a single route. Loop shape, the spread slider and the `#avoidBacktracking` toggle (off by default, kept as a toggle for live A/B) are explained in the "Loop envelope constants" comments in `geometry.js`; the measurements are in commit `99e11f6`.
6. The result is drawn on the Leaflet map with markers, route polylines, the elevation profile chart, distance/duration badges and a Google Maps directions link.

### Degraded mode

When self-hosted OSRM is unreachable, `osrm.js` latches for 5 minutes (`isSelfHostedDown`) and retries against public FOSSGIS OSRM, paced ≥1.1 s apart. The latch also sets `degraded` in `readRouteBuildOptions`, which skips via-snapping, junctions and candidate retries: a round trip becomes the screening `/table` plus two unsnapped route calls, and bypasses `findBestLoop` entirely (its retry budget is unchanged). A toast says so once per page load.
