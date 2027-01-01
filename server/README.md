# wander-api

Cloud-backup API for Wander. Hono + Drizzle + Postgres. Every path in this
document is the Hono route; the public URL is that path under `/wander`
(`POST /api/accounts` is `https://mase.fi/wander/api/accounts`). nginx
`location /wander/api/` proxies to the socket's `/api/` prefix. `pnpm dev`
and `pnpm start` serve the Hono path as written on `127.0.0.1:3700`.
Production runs Node 24 (`/usr/bin/node` in `deploy/wander-api.service`) and
listens only on `/run/wander-api.sock`, which `deploy/wander-api.socket`
creates 0660 root:www-data so nginx is the only client.

```bash
pnpm install
pnpm dev               # tsx watch src/index.ts on wander_dev, see below
pnpm test              # vitest against wander_test, never prod
pnpm db:reset:test     # rebuild wander_test from the migration chain
pnpm build             # ../scripts/build-dist.sh: tsc → a fresh dist/, swapped in whole
```

`pnpm dev` (`scripts/dev.ts`) runs on `wander_dev`, a database of its own that it
migrates to head on every start; `createdb -O wander wander_dev` makes it once per
machine. `pnpm dev --env-database` opens the database `.env` names instead, which
holds real accounts: production on the VPS, a nightly copy of it on a session host.
`pnpm start` runs the built server on that same `.env` database, with no guard.

`pnpm db:migrate` targets `.env`'s `DATABASE_URL` — production — so it is
guarded (`scripts/db-migrate.ts`): from a worktree it **refuses** a pending
migration containing a destructive statement (drop, rename, truncate,
`DELETE FROM`, `SET NOT NULL`, a type change) and points at `deploy`, which runs
drizzle-kit from `~/Projects/wander` right after the push. Additive DDL still
applies straight from a worktree, and so does `DROP NOT NULL`, which only relaxes
a constraint. `--force` overrides. `src/lib/guarded-migrate.ts` runs the
sequence and `src/lib/pending-migrations.ts` reads the journal and `.sql` files. The
policy is two pure modules, `src/lib/migrate-guard.ts` and
`src/lib/destructive-ddl.ts`. Their other inputs come from
`src/lib/main-checkout.ts` (worktree or main checkout, tested against real git) and
`src/lib/last-applied-migration.ts` (what is applied, tested against `wander_test`).

Use `db:reset:test` for the test DB; it resolves the same guarded `*_test` URL
the suite uses, so it cannot point at prod.

`src/app.ts` is the factory (`createApp(db)`). `src/index.ts` opens Postgres
and `serve()`s. pnpm layout, DB safety, and the unit vs integration split:
`tests/README.md`. Deploy/systemd: `deploy/README.md`.

## Auth model

Each account has a high-entropy secret `token` (32 random bytes, base64url)
issued by `POST /api/accounts` — the only time the plaintext is returned. The DB
stores a SHA-256 hex digest (`src/lib/token-hash.ts`); a dump of
`accounts.token` is not a reusable credential. Auth hashes the presented bearer
and compares constant-time (`src/middleware/auth.ts`), so pasting a stolen hash
back as `Authorization` fails.

Every read/write requires `Authorization: Bearer <token>` (or the
`X-Account-Token` fallback header):

- `GET /api/:username` — four-section snapshot
- section PUT/DELETE — `/api/:username/<visits|favorites|saved-locations|history>/:id`
- `POST /api/:username/import` — bulk restore
- `DELETE /api/:username` — wipe the account

`POST /api/accounts` and `GET /api/health` are unauthenticated.
`POST /api/accounts` is rate-limited at 10 creations/hour per network.

"Network" here is the IPv4 address or the IPv6 /48, since one customer can hold a
whole /48; read limits use the /64, and past 64 active /64s in one
/48 the rest share one read budget (`src/lib/bucket-map.ts`). The address is nginx's `X-Real-IP` only for
requests that arrived on the
proxy socket (`src/lib/client-ip.ts`). Every other connection — loopback TCP
included, since any local uid can reach it — is keyed on its own peer address
and never records `ipFirstSeen`. `TRUSTED_PROXIES=ip,ip`
opts a remote TCP proxy in. Each bucket map is capped at 50k keys on insert.

The human-readable username is only a public handle, not a credential.
Missing-account and wrong-token both return an identical `401`, so the
endpoint cannot be used to enumerate usernames. `GET /api/:username`,
`DELETE /api/:username` and `GET /api/:username/archive/:section` share an IP
token-bucket of 60/min (`readRateLimit`) so failed-auth probing is throttled
before the Postgres lookup.

Writes — section PUT/DELETE and import — pass more buckets
(`src/middleware/rate-limit.ts`): 300/min per network (`ipWriteRateLimit`, mounted
before auth so unauthenticated probing is bounded) and 60/min per username
(`usernameWriteRateLimit`, mounted after auth so a wrong token cannot spend the
owner's budget). A write that carries a body also spends from 32 MiB of body bytes
per hour per network (`writeVolumeLimit`):
replacing a row leaves its old version on disk until autovacuum frees it, so
re-sending one import would otherwise grow the database without storing anything
new. Every limiter answers `429` with `Retry-After`, which the
client's flush worker honours.

## Caps

- Request bodies: a section PUT is capped at 1 MiB (`MAX_WRITE_BODY_BYTES`),
  an import at 5 MiB (`MAX_IMPORT_BODY_BYTES`; nginx's `client_max_body_size`
  for `/wander/api/` has to stay above it); both are rejected before the
  body is parsed.
- A favorites payload is capped at 512,000 characters of JSON
  (`MAX_FAVORITE_PAYLOAD_LEN`) and 16 levels of nesting
  (`MAX_FAVORITE_PAYLOAD_DEPTH`); the client's `sync-repair.js` applies the same two.
- Per-section PUT inserts and bulk import are capped at 10,000 rows
  (`MAX_ROWS_PER_SECTION`). Updates of an existing id are always allowed.
- Each account may store 32 MiB (`MAX_STORED_BYTES`), counted as the
  `octet_length` of every text and jsonb column, the same estimator GET uses.
  Growing PUTs 409, imports over it 400; shrinks still go through. Row count ×
  per-row caps alone would allow ~5 GiB of favorites JSONB.
- All accounts created from one network share 64 MiB (`MAX_SOURCE_BYTES`), so a
  single client cannot reach the ceiling below by making accounts. The network is
  `accounts.ip_source`, which Postgres derives from `ip_first_seen`: the whole IPv4
  address, or the IPv6 /48. `src/lib/source-storage.ts` counts bytes on disk plus a
  fixed charge per row, since thousands of nearly empty rows are mostly overhead.
  The size is read after the write, inside its transaction, because compression and
  the jsonb format put it anywhere from far below the JSON text to about 6 times
  above it. A write that grew on disk past the budget is rolled back with a 409;
  shrinks still go through. Requests
  running at the same moment can overshoot it by what they carry.
- The whole database may reach 1 GiB (`MAX_SERVICE_BYTES`, measured with
  `pg_database_size` at most every 5 s). Past that, new accounts and writes that
  grow a row or an account get 507; reads, deletes and non-growing writes still
  work. See **When storage is full**.
- Default `GET /api/:username` returns every row, but visit/history polylines and
  whole favorite payloads only for the newest: at most 50 a section
  (`GET_GEOMETRY_KEEP`) and 8 MiB over all sections (`GET_SNAPSHOT_MAX_BYTES`, split by
  `src/lib/snapshot-budget.ts`). The DB still stores full rows up to
  `MAX_STORED_BYTES` — cloud is the archive.
- `?geometry=full` strips nothing and answers 413 when the account stores more than
  that same 8 MiB.
- Both forms copy stored jsonb into the response as text. Parsing it in Node can take
  over ten times its size: 8 MiB of `{}` in two parallel requests killed the service.
- Two of these snapshots are built at a time (`GET_SNAPSHOT_CONCURRENCY`) and 20 more
  requests wait; past that the answer is 503 with `Retry-After`. This is what bounds
  the metadata of stripped rows, which can reach 35 MB for one account.

## What a failed request logs

An uncaught error is answered with a 500 and logged by `src/lib/request-error.ts` as the
method, the error class, its SQLSTATE and the stack frames. The message and Postgres's
detail are left out, because they contain the row: coordinates, addresses, routes. The
journal is a separate copy that `DELETE /:username` does not reach. To see the values
behind a failure, reproduce it against `wander_test`.

## When storage is full

Accounts are anonymous and free, so the ceiling is what keeps them from filling
the disk Postgres shares with the rest of the VPS. Filling it takes
several networks writing as much as they are allowed to, or real growth. The largest
payloads one network can send grew the database by about 175 MiB: 64 MiB of live
rows, and dead ones that autovacuum frees for reuse. Index pages left nearly empty by
shrinking imports are not charged to anyone and would add up over hours; the check
below rebuilds them.

`wander-storage-check.timer` runs `dist/check-storage.js` every 15 minutes. Past half
the ceiling (`SERVICE_WARN_BYTES`) it runs `REINDEX TABLE` on the four section tables,
which blocks their writes for as long as each takes. If the database is still over,
it fails, and helm's `error-tracker.timer` pages
on the failed unit while writes still work. Past the ceiling the service logs
`Storage ceiling passed` once, and each 507 is a 5xx in the nginx access log, which
helm's `error-tracker.timer` pages on.

Deleting rows does not lower `pg_database_size`: Postgres keeps the freed pages
for reuse. To reopen the service, find the accounts responsible (group the four
section tables by `username`, and `accounts` by `ip_source`), delete them from
`accounts` (the sections cascade), then run `VACUUM FULL` on the section tables. It
locks each table and needs free disk for the copy it writes. The same steps clear a
failed storage check. If the growth is real use, raise `MAX_SERVICE_BYTES`.

Accounts that never stored a row are not expired. Such a row is a few hundred
bytes and counts toward the ceiling, and deleting one would break the backup link
of someone who enabled backup before saving a walk.

## Database timeouts

Every pooled connection (`src/db.ts`) gives up after 5 s waiting for a free
client or a lock, 15 s in one statement, and 15 s idle inside a transaction. The
request answers 500 before the browser's 20 s abort, and the client's flush
worker retries it with backoff. `pnpm db:migrate` opens its own connection and
has none of these limits.

## Archive recovery

`GET /api/:username/archive/:section` walks an account too big for
`?geometry=full` one bounded page at a time — the 413 stays as the
unbounded-dump backstop. Archive recovery only; the frontend never calls it.

```
GET /api/<username>/archive/<visits|history|favorites|savedLocations>
    ?limit=<1..1000, default 100>&cursor=<opaque>
→ 200 { section, rows: [...], nextCursor: string|null }
```

Rows come back newest-first with stored geometry intact, keyset-paged on
(sort column, id) — `date` for visits/history, `updatedAt` for the other two.
Follow `nextCursor` until it is null; a cursor is opaque and only valid as
returned (a hand-built one 400s rather than reaching the `::timestamptz` cast).

A page is cut by whichever of two bounds binds first, and both are needed:
rows alone do not bound memory (import's 5 MiB body cap lets one visit carry
megabytes of `routeCoords`), and bytes alone do not either (saved locations
are tiny, so a whole 10k-row section can fit in the byte budget). The byte total is
summed in Postgres — the row that would blow `ARCHIVE_PAGE_MAX_BYTES` (2 MiB)
is never serialized into Node. A page always returns at least one row, so a
single row above the budget is still retrievable instead of stalling the walk.

Size, row, paging and write-volume limits live in `src/lib/limits.ts`. Field-shape checks live
in `src/lib/validate-fields.ts` / `src/lib/validate-rows.ts`. Trip-row scalar coords (`startLat` / `startLng` /
`destLat` / `destLng`) must be finite and inside the same WGS-84 bounds as
`routeCoords` (`[-90, 90]` / `[-180, 180]`); `distance` must be finite and
≥ 0; a bare `typeof === 'number'` check would accept lat 999 and Infinity.
`date` must be one `timestamptz` will store (`isIsoDate`): a date only Postgres
refuses would be a 500, which the client's sync queue retries forever. For the
same reason a U+0000 in any stored string is a 400 (`textError`), and so is a
U+0000 or an unpaired surrogate in a favorites payload, keys included
(`hasUnstorableJsonText`): `jsonb` refuses both.

## Client contract

`sync-consent.js` stores the token in the `walk_cloud_backup` consent record and
carries it in the URL **fragment** (`/wander/<username>#t=<token>`) so the
private link works cross-device while keeping the secret out of server
logs/Referer. The overflow menu's "Copy backup link" button
(`copyBackupLink` in `cloud-backup-ui.js`) copies that full link.

`localStorage` is origin-scoped (`https://mase.fi`), not path-scoped, so any
script running on this origin (`/games`, `/porssi`, the site root, …) can
read `walk_cloud_backup`. `/wander`'s CSP does not apply to those
responses. That is the browser same-origin trust boundary, not a gap in the
token design: the client must hold the plaintext so "Copy backup link" can
put it in the fragment, and the API stores only a SHA-256 digest so it
cannot re-issue. A `Path=/wander` cookie would keep sibling tabs from
*reading* the token but would send it on every `/wander/*` request (access
logs) and is still writable from the rest of the origin (cookie tossing). A
dedicated origin (`wander.mase.fi`) would isolate storage, but personal
apps stay on `mase.fi/<name>/` by policy. Treat XSS anywhere on
`https://mase.fi` as full cloud-backup takeover.

Opening a link-sourced account on a device that isn't already bound to it (no
stored consent record for that username) always prompts a `window.confirm`
before adopting it — even on a fresh/empty browser — so a shared link can't
silently bind a visitor's browser to a foreign account and harvest their
future walks. Every variant of the prompt says that later walks upload to that
account, that anyone holding its link can read, change or delete them, and that
the page address is that link.

The fragment stays in the address bar after enabling or adopting a backup: for
someone who never used "Copy backup link", a bookmark or history entry is the
only way back in once site data is cleared. The consent toast, the success toast
and the adopt prompts warn against sharing it. "Copy link" on a route (`share-link.js`) builds a
bare `/wander/#…` link with neither the username nor the token.
