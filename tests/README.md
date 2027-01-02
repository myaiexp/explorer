# Tests

Frontend suite at repo root; backend suite under `server/`. Junctions-cache has its own (`cd junctions-cache && pnpm test`).

```bash
pnpm test                        # frontend: vitest run over tests/**/*.test.js
pnpm test:coverage               # the same, and fails under the coverage floor
cd server && pnpm test           # backend: vitest against wander_test, never prod
cd server && pnpm test:coverage
```

## Coverage floors

Each suite's vitest config (root, `server/`, `junctions-cache/`) carries a `coverage.thresholds` block, enforced only by `pnpm test:coverage` (`vitest run --coverage`) in that directory. A plain `pnpm test` or a path-filtered `vitest run <substring>` never measures coverage, because a filtered run exercises a fraction of the code and would always miss the floor. There is no CI (origin is Forgejo, nothing runs on push), so run the coverage command before landing a change that deletes or rewrites tests. Each floor sits just under the baseline measured when it was set. A drop fails the run; a gain is a reason to raise the floor.

Frontend coverage counts only the deployed repo-root `*.js`. The count is real only because of how `helpers/load.js` evaluates them (see the Frontend loader section): under the `?raw` + `new Function` loader it replaced, every root script reported 100%, loaded or not.

## pnpm layout

The repo is four independent pnpm projects — root (frontend test devDeps), `server/`, `junctions-cache/`, `tools/` — each with its own lockfile. They are not a workspace (`packages: []` at root). Every one carries a `pnpm-workspace.yaml`, and every new sub-project must too: pnpm resolves its root by walking up to the nearest such file, so a sub-project without one is silently absorbed into the root install (`pnpm install` there installs the *root's* deps and skips the sub-project — no error, no lockfile, no `node_modules`).

Only two are `pnpm install`ed by the deploy chain: the server build does `pnpm install --frozen-lockfile && pnpm build` in `server/`; the shelly post-receive hook does the same in `junctions-cache/`. Root is frontend test devDeps (frontend is copied as static files, no install). `tools/` is not part of the deployed site.

Overrides live in those `pnpm-workspace.yaml` files rather than a `pnpm` key in package.json because pnpm 11 no longer reads that key; both pins are security floors, so losing them is silent. `tests/pnpm-workspace-settings.test.js` guards both halves.

## Test DB safety

The server suite empties every table before each test (`resetServerState()`), so it must never touch the prod `wander` DB. `server/tests/test-db.ts` resolves the connection: it derives the DB name from `.env`'s `DATABASE_URL` (or an explicit `TEST_DATABASE_URL`), forces the name to `*_test`, and **hard-throws** unless it ends in `_test` — so a prod-pointing `.env` (Helm copies it into worktrees) can never be truncated. `server/vitest.config.ts` sets `fileParallelism: false` because every DB-backed file shares the one `wander_test` DB and would otherwise race on truncate. That only serializes files inside one vitest process, so **`globalSetup: './tests/global-setup.ts'` serializes the processes**: it holds a Postgres advisory lock on the resolved test database for the length of the run, and releases it after the last file.

That is the half that was missing. Every worktree carries a verbatim copy of `server/.env`, so every session resolves to the same `wander_test`; two sessions truncating each other mid-test produced 27 failed / 340 passed on 2026-09-01 and 367/367 on the immediate retry with no code change. Measured again while building the lock: the same four files run concurrently report 10 and 13 failures without it, 68/68 both with it. A second run now waits (`⏳ wander_test is busy …`) and says how long it waited once it starts.

An advisory lock rather than a lockfile because it is held by the *connection*: a SIGKILLed session drops its socket and Postgres frees the lock, where a stale lockfile would wedge every later run. `scripts/reset-test-db.ts` takes the same lock — dropping the schema under a sibling's running suite is the worse half of this. To skip the wait entirely, point `TEST_DATABASE_URL` at a `*_test` database of your own: the lock is taken on whatever database the run resolves to, so a private one is uncontended by construction. The wait is bounded (10 min) and fails with the `pg_stat_activity` query for finding the holder, rather than hanging.

### Migrating the test DB

```bash
cd server && pnpm db:reset:test   # drop, replay every migration, stamp the journal
```

The suite never migrates — it assumes the schema is already there. `tests/migrations.test.ts` is what stops that assumption going stale: it compares `drizzle.__drizzle_migrations` in the live test DB against `drizzle/meta/_journal.json` (same tags, same order, same sha256 per `.sql`), so a migration you generated but never applied to `wander_test` fails the suite instead of silently letting it assert against last month's columns.

`db:reset:test` is the fix in both directions — after `pnpm db:generate`, and on a fresh box after `createdb wander_test` (owner `wander`). It goes through `resolveTestDatabaseUrl()`, so the same `_test`-suffix hard-throw that protects the per-test truncate protects the DROP. Plain `pnpm db:migrate` targets the database `.env` names — **production** on the VPS, a nightly copy of it on a session host — and is the deploy chain's job, not a test step.

## localStorage is jsdom's, not Node's

`setup/jsdom-storage.js` (a vitest `setupFiles` entry) rebinds `localStorage`, `sessionStorage` and `Storage` onto globals from one jsdom realm. Node ships Web Storage as a getter-only `globalThis.localStorage` — behind `--experimental-webstorage` on 24, on by default from 25 — which vitest's jsdom environment cannot assign over, so the ambient one wins and the suite quietly stops testing browser storage: `Storage.prototype` spies never intercept a write, so every quota-recovery assertion passes vacuously, and with no `--localstorage-file` the getter itself throws. It is a no-op on a host Node without Web Storage, so nothing changes on the VPS's Node 24. `localstorage-binding.test.js` is the guard; reproduce the hostile ambient with `NODE_OPTIONS=--experimental-webstorage pnpm exec vitest run`.

## Frontend loader

**`helpers/load.js` is the only way a test loads a repo-root browser script.** `loadScripts('screening')` evaluates it and its dependencies in the current realm, in order. Don't hand-roll a bootstrap — the suite previously carried three idioms (`readFileSync`+`vm.Script`, `?raw`+`new Function`, side-effect ESM import) and a load-order fix applied to one silently missed the others.

It evaluates with `vm.compileFunction` under the script's `file://` name, so v8 coverage and stack traces land on the real file and line. The source text comes from the `virtual:wander-root-scripts` module (`helpers/root-scripts-plugin.js`, registered in `vitest.config.js`), not a `?raw` glob: v8 keys coverage by path with the query stripped, so each `?raw` string module was reported as its script's own coverage. `new Function` is out for the same reason — its `(function anonymous(` prefix shifts every coverage offset.

`SCRIPT_DEPS` (`helpers/script-deps.js`, re-exported by `load.js`) is the single copy of the load-order edges the tests load by — not all of index.html's order: an entry lists only the collaborators the module's suites load for real, never one that a suite fakes, so a module whose collaborators are all faked has no entry. A real script that only one suite wants goes in that suite's own `loadScripts` call. Direct dependencies only — `loadScripts` walks transitively. A module that gains a real dependency is one edit here rather than a hunt through every test that loads it. `helpers/load.test.js` fails RED if an edge contradicts index.html's `<script>` order.

**Scoped runs of a root script: `pnpm test:related <file…>`, never `vitest related`.** vitest's related filter walks static imports, and `load.js` evaluates the root scripts from text, so `vitest related geometry.js` finds no test and exits 0. `scripts/test-related.mjs` resolves the edges the suite does have (`helpers/related-tests.js`): `loadScripts` names expanded through `SCRIPT_DEPS`, `readScript` names, any string literal naming a repo file or directory, `readdirSync(…)` filtered on `.js` (a whole-tree guard, related to every root script), and relative helper imports. A file that maps to no test exits 1; `--list` prints the files without running them, and args after `--` go to vitest.

Examples from the map: `screening → [geo-utils, novelty]`, `osrm → [net, geo-utils]` (geo-utils is direct — `snapToRoad` calls `haversineKm`), `loop-builders → [osrm, overpass, geometry, loop-quality]`. `helpers/script-deps.js` is the authority; read it rather than this list.

`map-view.js` is loaded for real in `map-view.test.js` against a Leaflet stub (`helpers/leaflet-stub.js`), but it is not a SCRIPT_DEPS key: route-view tests fake it, and adding the key would force those tests to pull the real module via the reverse-completeness check. `app.js` is the same shape in `app.test.js` (faked render*/WanderSync collaborators; poi-types + settings loaded explicitly for the restore-order pin) — adding it as a key would pull the composition root into any suite that named it. `elevation` is a key (its tests load it for real, with net + geo-utils); route-view's Loaded-after sentence lists only the real-load collaborators so the same check does not pull elevation.js into those fakes.

### Transform-before-eval

`readScript(name)` returns source text. Every suite loads through `loadScripts`, which evaluates that exact text under the file's URL so coverage attributes it — `fit-encoder` included, via `FitEncoder._internals` on the export line. `corridor-junctions` drives overpass.js's `fetchCorridorJunctions` after `loadScripts('overpass')`. Don't slice one function out of a source file to test it: the slice cannot see a sibling helper the function later calls.

### File naming

Most 1:1 coverage files are `tests/<module>.test.js` (the cloud-backup modules `sync` / `sync-accept` / `sync-flush` / `sync-helpers` / `sync-repair` / `sync-sections` each have their own). Some suites are named after the behavior they pin, not the source file — grep the source name rather than assuming `tests/foo.test.js` exists:

| Source | Tests |
| --- | --- |
| `index.html` | `page-controls.test.js` (every button on the real page runs the function it should, and that function exists), `no-inline-script.test.js` (nothing the CSP's `script-src` would refuse), `element-ids.test.js` (every id and input name the scripts look up exists on the page) |
| `app.js` | `app.test.js` (composition-root wiring; not a SCRIPT_DEPS key) |
| `bbox.js` | `in-finland.test.js` |
| `history.js`, `favorites.js`, `saved-locations.js` | their own suites, `favorites-list.test.js` (rendered rows), `history-list.test.js` (the list after a save or delete), `saved-locations-malformed-row.test.js`, plus `stale-list-rows.test.js` (clicks on a row after another tab changed the stored list) |
| `visited.js` | `mark-visited.test.js`, `visited-sync.test.js` (record and undo), `visited-display.test.js` (counter and layer toggle) |
| `visits-io.js` | `visits-import.test.js`, `visits-import-feedback.test.js` (toasts, reading the file), `export-download.test.js` (export contents, export → import round trip) |
| `osrm.js` | `osrm.test.js`, `osrm-fallback.test.js`, `osrm-fallback-table.test.js` (the screening table), `osrm-business-codes.test.js` (an answer that is not an outage), `osrm-rate-limit.test.js` (429 from our own nginx) |
| `loop-builders.js` | `loop-builders.test.js`, `junction-loop.test.js` (shared setup: `helpers/loop-builders-suite.js`) |
| `geometry.js` | `geometry.test.js`, `loop-vias.test.js` |
| `cloud-backup-ui.js` | `cloud-backup-ui.test.js` (consent toast), `cloud-backup-ui-menu.test.js` (overflow-menu controls) |
| `generate.js` | `generate.test.js`, `generate-route-options.test.js`, `generate-surprise.test.js`, `generate-warnings.test.js`, `generate-history-gate.test.js` (what is saved when a leg is missing), `generate-degraded.test.js` (self-hosted OSRM down) |
| `destination-resolve.js` | `destination-resolve.test.js`, `best-loop.test.js`, `destination-route-build.test.js` |
| `route-restore.js` | `route-restore.test.js` (`restoreResult`), `build-and-display.test.js` |
| `fit-encoder.js` | `fit-encoder.test.js`, `fit-primitives.test.js` (bytes, CRC, time) |
| `export.js` | `export.test.js` (stubbed encoder), `export-download.test.js` (file names), `export-course-points.test.js` (where turn cues land, real encoder) |
| `sync-accept.js` | `sync-accept.test.js`, `sync-accept-changes.test.js` (rows changed, or storage full, during the first upload) |
| `deploy/nginx-*.conf` | `nginx-security.test.js` (headers, CSP), `nginx-proxy.test.js` (proxied locations), `csp-coverage.test.js` (the CSP allows everything the app loads), `nginx-osrm-fi.test.js` |
| `overpass.js` | `overpass.test.js`, `corridor-junctions.test.js`, `pool-radius-limit.test.js` (query building / element parsing moved to `junctions-cache/tests/overpass-pools.test.ts`) |
| `route-view.js` | `route-view.test.js`, `route-view-elevation.test.js`, and the visited-button derivation in `mark-visited.test.js` (shared setup: `helpers/route-view-suite.js`, whose panel markup is the real page's) |
| `route-options.js` | `route-options.test.js` |
| `screening.js` | `screening.test.js` (the reachability filter), `screening-cap-pool.test.js` (candidate-pool down-sampling) |
| `spread-control.js` | `spread-control.test.js`, `spread-reroute.test.js` (over a faked build), `spread-reroute-corridor.test.js` (real dispatch and builders, only fetch faked) |
| `visit-shape.js` | `visit-shape.test.js`, `visit-shape-parity.test.js` (client/server cap lockstep), `visit-row-contract.test.js` (the API accepts every normalized row) |
| `storage.js` | `storage.test.js`, `geometry-keep-parity.test.js` (client/server newest-N geometry window) |
| `sync-sections.js` | `sync-sections.test.js`, `sync-apply-failure.test.js` (a sync-down that fails to download or write), `sync-server-rows.test.js` (the shape server rows are stored in), `sync-restore.test.js` (undoing an adopt that could not be completed), `sync-outbox-merge.test.js` (reload merge vs queued mutations), `sync-history-order.test.js` (history stored newest-first), `server/src/lib/cloud-sections.unit.test.ts` (section-name set ↔ `ARCHIVE_SECTIONS`) |
| `sync-flush.js` | `sync-flush.test.js`, `sync-flush-backoff.test.js`, `sync-flush-retry-after.test.js` (how long a 429 waits), `sync-flush-auth.test.js` (401/403 stops the pump and keeps the queue) |
| `sync-outbox.js`, `sync-quota-hold.js` | no own file — `sync-flush-tabs.test.js` (queue changed by another tab or by a delete during a request, flush lock), `sync-flush-quota.test.js` (409 and 507 hold and retry) |
| `sync-consent.js` | `sync-tabs.test.js` (consent record changed by another tab), `sync-tabs-race.test.js` (changed while something is in flight), and the toast half in `cloud-backup-ui.test.js` |
| `sync-delete.js` | `sync-delete.test.js`, `sync-tabs-race.test.js` (deleting while another tab changes the consent record) |
| `sync-init.js` | no own file — loaded through `loadScripts('sync')`; the load-time cases are in `sync.test.js`, `sync-adopt.test.js` (a link's account), `sync-adopt-changes.test.js` (rows saved while that account downloads) and `sync-url-prefix.test.js`, a link without a usable token in `sync-bare-link.test.js`, the Case 2 merge against the outbox in `sync-outbox-merge.test.js`, an adopt whose restore or consent write fails in `sync-restore.test.js` |
| `sync-load.js` | no own file — the download and its rollback are in `sync-apply-failure.test.js` and `sync-restore.test.js` |
| `result-panel.js`, `session-state.js` | no own file — loaded for real by `mark-visited.test.js`, `spread-control.test.js` and, through `route-view`, `route-view.test.js` |

## Sync harness

`helpers/sync-harness.js` builds on the loader: it runs the non-module sync IIFEs in the jsdom realm and seeds localStorage, and it re-exports the fetch stubs in `helpers/sync-fetch.js`, so each sync suite starts with one `installSyncLifecycle()` call. It also retires the previous instance via `WanderSync._destroy()` on every reload — sync.js's `'online'` listener and its flush worker's backoff timer would otherwise pile up on the shared window, all pumping the one `walk_sync_outbox` key. Its `mockFetch` answers 401 to any account-scoped request without a Bearer token, as the API does, so a seeded `accepted` record needs a `token`; `sync-bearer.test.js` pins which token each request carries. Its `'*'` key answers every request no other key names (404 without it), and `okFetch()` is the table that answers them all 204. For a request that fails first and succeeds on a retry, give its key a list of replies, `[{ status: 500 }, { status: 204 }]`: they are given out in order and the last one repeats. A reply can also be `'OFFLINE'`, an Error to reject with (`abortError()`), or `'HANG'`, which never settles.

To change something while a request is in flight, hold it with `parkRequest({ method, path, routes })` instead of writing a fetch that returns a pending promise. The first matching request stays open and everything else is answered from `routes`, with the same token check. `await started` waits until the request has been sent, and `release(reply)` answers it with one `mockFetch` reply (204 by default). A suite that opens the same request in every test wraps it, as `acceptUntilImport` and `openLink` do.

One page load is `initSync({ path, hash, stored, routes })`: it seeds the URL, localStorage and fetch table, loads the scripts and runs `init()`. `seedSync` takes the same argument and stops before `init()`, for a test that installs a spy or a storage fault in between. Write the seeds with `acceptedRecord(username, token)` and `accountBody({ visits })` (sections not named are empty), so the consent-record and snapshot shapes stay in the harness; spell a body out only when a missing section is the point. `setupAccepted(username)` is the shorthand for an already-synced empty account.

Three page builders return that argument for the loads most tests start from. All take `{ account, stored, reply }`, where `account` is `{ username, token }`, `stored` adds raw localStorage strings and `reply` is what the account's GET answers (an empty `accountBody()` by default):

- `boundPage()` is a device bound to `ACCOUNT` (rugged-pine-42) reloading it.
- `linkPage()` is a link to `ACCOUNT` opened on a device that holds nothing but what `stored` gives it. `prefix: '/explorer/'` opens it on the old path.
- `switchPage()` is a link to `OTHER_ACCOUNT` (mossy-fern-7) opened on the `boundPage()` device, which holds one visit (`local-v`) and one history row (`local-h`).

A link prompts, so stub `window.confirm` with the last two. For a test with its own fetch, such as `parkRequest`, spread the page and set `routes: undefined`.

Write the path, hash or record out by hand only when it is what the test is about.

Read results back through the harness too (`helpers/sync-readers.js`, re-exported by `sync-harness.js`), not by decoding `global.fetch.mock.calls`:

- `sentRequests({ method })` is every request as `{ method, path, bearer, body }`, body parsed; the filter is optional. `sentRoutes({ method })` is the same list as `'PUT /wander/api/…'` strings, spelled like `mockFetch`'s route keys.
- `storedSection(key)` is a section's rows (`[]` when absent) and `consentRecord()` the stored record (`null` when absent). Use `localStorage.getItem` to assert that a key is absent or byte-identical.

The harness also owns the queue and account-creation shapes:

- `outbox()` is the parsed queue (`[]` when nothing is stored). `outboxOf(['visits', 'put', 'x', row], …)` is the stored string for a seed, each entry given as `WanderSync.mutate`'s arguments; use it as `stored: { [OUTBOX_KEY]: outboxOf(…) }`. Write a raw entry under `OUTBOX_KEY` only when the test is about a legacy or malformed stored value, such as an entry with no queue id.
- `createAccountRoutes({ username, token, createReply, importReply })` is the pair of routes `accept()` needs, both succeeding by default. Pass it as `routes`, or spread it next to other routes.

To check that sync fires `wander-sync-state-change`, call `onStateChange()` before the action and assert on the spy it returns; pass a function instead to run it on each event. It removes the listener when the test ends, also on failure, so don't add one to `window` by hand.

Settle the pump with `drainFlushPump()` under real timers: zero-delay reschedules are microtasks, so it sends everything that is due. Under fake timers use `flushMicrotasks()`, which covers one attempt, and `expectNextSendAfter(ms)` for backoff and `Retry-After` waits, the only pump delays that use a timer: it checks that nothing is sent 1 ms before the wait is up and exactly one request when it is.

## Fetch stubs

`helpers/fetch-stub.js` holds the generic pieces: `jsonResponse(body, {status, headers})` (`ok` derived from `status` and `headers` always a real `Headers`, as on a real Response — sync reads `Retry-After`), `installCannedFetch(reply)` (one reply for every call, or `{ throw: err }`), `requestOf(fetchMock)` (the single request as `{url, init, body}`, body parsed), `abortError()` (the one `AbortError`), and `stalledFetch()` / `stalledFetch('body')` (never settles until `init.signal` aborts — the request itself, or `json()` after a 200). `helpers/osrm-fetch.js` holds the OSRM wire fixtures — `routeBody`, `parseRouteWaypoints`, `echoRoute`, `echoNearest` — so a change to the `/foot/` URL layout or the GeoJSON body lands once, not once per OSRM suite. `helpers/elevation-fetch.js` does the same for Open-Meteo: `installElevationFetch(valueAt)` answers one altitude per point sent, and `sentPoints(fetchMock)` returns the requested `{ lats, lngs }`.

An installer that routes by URL is named for what it keys on. Both OSRM ones are in `helpers/osrm-fetch.js`: `installOsrmKindFetch` (endpoint kind — the transport and loop-builder suites) and `installOsrmBackendFetch` (self-hosted vs public base, throwing on any other URL — the fallback and rate-limit suites). A suite that needs more, such as ordered replies, builds its handlers on top of one instead of matching URLs again. Don't name a new one plain `installFetch` — three same-named installers with three argument shapes were hard to tell apart. Every installer goes through `vi.stubGlobal`, so the suite's `afterEach` calls `vi.unstubAllGlobals()`; a bare `globalThis.fetch =` in such a suite survives into the next test. The sync suites are separate: `helpers/sync-fetch.js` owns their fetch stubs, and builds its replies with `jsonResponse` like a suite that stubs fetch inline.

## Other shared stubs

- `helpers/visit-row.js` — the one valid visit row: `baseRow(over)` has the required fields, `validRow(over)` adds the labels and trip mode. Pass geometry or anything else as overrides instead of writing another row; `serverTrip` in the sync harness builds on it too.
- `helpers/storage-faults.js` — `failSetItem(predicate, makeError)` makes the selected `localStorage` writes throw (a `quotaError()` by default) and passes the rest through.
- `helpers/toast-stubs.js` — `installToastStubs()` replaces `showError`, `showWarning` and `showSuccess` for the current test and returns what each received as `{ errors, warnings, successes }`. It restores the globals itself after the test, so a suite never assigns or deletes them; only `toast.test.js` and the on-screen-text cases in `generate-degraded.test.js` load the real `toast.js`.
- `helpers/route-options-stub.js` — `installRouteOptionsStub(over)` fakes `readRouteBuildOptions` with a default form's options plus `over`; `routeBuildOptions(tripMode, over)` is the bare object and `SPREAD` its spread. `route-options.test.js` compares the defaults with the real function.
- `helpers/synced-mirror.js` — `installSyncedMirrorStubs()` fakes `syncedPut` and `syncedDelete` for the CRUD suites: they write localStorage for real and record the cloud half in `putCalls` / `deleteCalls`, and `setWriteOk(false)` makes the next writes fail as a full localStorage does. Call it in `beforeEach` instead of pasting a copy. Those suites load the real `storage.js` for the keys and getters, and read rows back with `storedSection(key)` from `helpers/sync-readers.js`.
- `helpers/drift-fixture.js` — `installDriftFixture('check-unit-drift.sh')` gives a drift suite a fresh temp tree per test and returns `write(side, rel, body)` and `run({ ssh, env })`. The script's environment seams are named only there, so a new check script adds one entry. `drift-exec.test.js` fails a drift suite that does not use it.
- `helpers/drift-exec.js` — what that fixture runs on: `execDriftScript(script, env)` runs a deploy script with a bounded timeout that also ends its ssh child, and `installSsh(dir, body)` writes a fake `ssh` that logs its arguments and, like the real one, reads its stdin to the end unless given `-n`. Pass `SSH_RUNS_COMMAND` (`drift-fixture.js`) as `run`'s `ssh` to execute the real remote command against the installed tree.
- `helpers/download-stub.js` — `installDownloadStub()` captures the file `export.js` hands to the browser and returns `{ name, blob }`, both null until a download happens. Call it in `beforeEach`, after `vi.restoreAllMocks()`.
- `helpers/clipboard-stub.js` — `stubClipboard(writeText)`; jsdom has no `navigator.clipboard`.
- `helpers/source-const.js` — `numberConst(src, name)` reads a numeric constant out of source text for the parity suites.
- `helpers/walk-form.js` — `WALK_FORM_HTML`, the real page's walk form, for a suite that runs the real `settings.js`, which needs every persisted control in the DOM. A suite that reads one or two controls writes those itself.
- `helpers/index-html.js` — `INDEX_HTML`, the real page as text; `helpers/loaded-scripts.js` — `loadedScripts()`, the source of every root script it loads.

A promise a test settles by hand is `Promise.withResolvers()`, not a local `deferred()`.

## Backend layout

Dominant convention, not a hard rule:

- Colocated **`src/**/*.unit.test.ts`** — pure / fake-Db unit tests (no Postgres).
- **`server/tests/*.test.ts`** — mostly real-DB integration tests that truncate `wander_test`.

The `.unit.` marker keeps same-named unit/integration pairs distinct at a glance (`src/routes/sections-*.unit.test.ts`, one per section family, vs `server/tests/sections*.test.ts`). Import's unit file is `src/routes/import-validators.unit.test.ts`, not `import.unit.test.ts` — it covers the extracted validators, while `server/tests/import.test.ts` is the real-DB route and `server/tests/import-transaction.test.ts` its replace transaction (rollback, row cap).

A few files under `server/tests/` are DB-free: `username.test.ts` stubs db; `entry.test.ts` runs the two systemd entry files with `dotenv/config` and `createDb` mocked, because importing either one otherwise opens production; `scripts-dev.test.ts`, `scripts-db-migrate.test.ts` and `scripts-reset-test-db.test.ts` run the `pnpm` scripts in `server/scripts/` the same way, sharing `scripts-harness.ts`, which mocks dotenv, `pg` and the migrator and records every step taken on a database; `rate-limit-buckets.test.ts`, `rate-limit-network.test.ts`, `rate-limit-harness.test.ts` and `bucket-sweeper.test.ts` run with no Postgres, sharing `rate-limit-harness.ts`, which must not import `helpers.ts` (it opens the test pool when loaded). Its `spendBudget(count, send, status)` drains a budget and checks every reply, and `countStatus` counts the replies with one status; `rate-limit.test.ts` drains through it too, against Postgres; `test-db.test.ts` pins the `*_test` URL guard; `typecheck-coverage.test.ts` and `wander-api-service.test.ts` read config files (the tsconfigs; the systemd unit and socket and the nginx conf). Wordlists vs the client `USERNAME_RE` live in `src/username.unit.test.ts`.

### Shared server fixtures

`server/tests/helpers.ts` owns the per-test reset, requests, seeded rows and read-backs the integration suites share:

- `installServerLifecycle()`, called once at the top of a suite, runs `resetServerState()` before each test: it empties every table and refills the rate limiter. A suite whose setup has to run around the reset calls `resetServerState()` in its own `beforeEach`. Reset any new per-test state in `resetServerState()`.
- `sendAs(account, method, path, body?, { app, env, headers, rawBody })` sends every request to an account's own routes: it adds the Bearer token and serializes the body. Leave `token` off the account for an unauthenticated request, and use `MISSING_ACCOUNT` for one that does not exist. A suite with its own app or a fixed account binds `sendAs` in one line instead of calling `app.request`.
- `insertTrip(table, username, id, overrides)` stores a visits or history row built on `VISIT_BODY`; `makeVisit(id)` is the same row as a request body, and `dayStamp(i)` a date that sorts by `i`. `insertTripsSql(table, username, count, columns)` builds such rows inside Postgres, for rows too many or too large to send from the test, or holding a number JavaScript would round; a suite uses it instead of its own `INSERT INTO visits`. A new required trip column goes in `VISIT_BODY`, and both inserts pick it up.
- `insertFavorite(username, id, { payload, updatedAt })` stores a favorites row; both overrides are optional and may be SQL. `seedFatFavorites(username, count, bytes)` builds `count` favorites inside Postgres, each with a `blob` of `bytes` characters, `fat-1` the newest. A new required favorites column goes in these two.
- `storedIds(username)` returns the sorted row ids an account has in all four sections, and `rowsOf(table, username)` its whole rows in one table (`accounts` included) for a test that reads columns. Ask what an account has stored through these instead of an inline select.

### Type-checking

`cd server && tsc --noEmit` covers `src/`, `tests/` **and** `scripts/` — the default config is the wide, no-emit one so the command a session already types is the complete one. `pnpm build` uses the narrow `tsconfig.build.json` (src only, rooted so the entry lands at `dist/index.js`). Don't reverse that: when `src/**/*` was the *default* include, `tsc --noEmit` reported clean while two real errors sat in `tests/`, and vitest could not catch them because esbuild strips types without checking them. `tests/typecheck-coverage.test.ts` fails if either config drifts back.
