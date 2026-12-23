// Account-wide size, row, and paging budgets for cloud backup. Field-shape
// checks stay in validate-fields.ts; these numbers are what the write cap, the
// default GET window, and the archive page all have to agree on.

// Serialized favorites JSONB payload cap (~0.5 MB) — favorites are small bookmark
// blobs; this stops an arbitrarily-large object being persisted as JSONB.
export const MAX_FAVORITE_PAYLOAD_LEN = 512_000;

// How many objects and arrays deep a favorites payload may go, counting the
// payload itself as 1. A real favorite is 3 deep (routeCoords pairs). The size cap
// does not bound this: JSON.stringify and the jsonb size estimate both recurse, so
// a small deep payload overflows the stack.
// TWIN: sync-repair.js. tests/sync-repair.test.js fails RED if they drift.
export const MAX_FAVORITE_PAYLOAD_DEPTH = 16;

// Total request-body cap for the per-row write chain (1 MiB) — rejects oversized
// bodies (including giant unknown keys) before JSON.parse holds them in memory.
// Headroom above the favorites payload cap and a max-size routeCoords trip.
export const MAX_WRITE_BODY_BYTES = 1_048_576;

// Bulk-import body cap (5 MiB) — full-account backups are legitimately larger
// than a single-row PUT, but still bounded so a flood of authenticated imports
// cannot pin multi-hundred-MB JSON blobs in process memory.
// Aligns roughly with typical browser localStorage ceilings the client backs up.
export const MAX_IMPORT_BODY_BYTES = 5 * 1_048_576;

// Per-section row cap — PUT insert and bulk import. Independent of body bytes,
// so a million tiny rows (or years of per-walk PUTs) still get rejected.
// Updates of an existing id are always allowed so a full account can still
// edit.
export const MAX_ROWS_PER_SECTION = 10_000;

// Newest N visit/history rows on GET /:username keep full polylines; older ones
// are returned metadata-only so the init-path merge stays bounded. Twin of
// storage.js VISIT_GEOMETRY_KEEP. tests/geometry-keep-parity.test.js fails RED
// if these drift. The same window applies to favorite payloads:
// newest N keep the stored JSONB, older ones are rebuilt from FAVORITE_LIGHT_KEYS
// so a 10k × 512 KB fill cannot be serialized on the default GET. Writes are
// also bounded by MAX_STORED_BYTES (cloud is still the archive, not a multi-GB
// one). `?geometry=full` returns stored rows only when they total under
// GET_SNAPSHOT_MAX_BYTES; otherwise 413.
export const GET_GEOMETRY_KEEP = 50;

// Uncompressed JSON-text budget for `?geometry=full`. Above this, GET 413s
// rather than JSON-encoding the archive. Default GET never
// consults this — it uses the keep window. 8 MiB is well under MemoryMax and
// still covers a small account's archive dump; the client never sends the flag.
export const GET_SNAPSHOT_MAX_BYTES = 8 * 1024 * 1024;

// GET /:username/archive/:section — the cursor-paged escape hatch for an
// archive too big for `?geometry=full`. The 413 is the
// unbounded-dump backstop; this walks the same rows a bounded page at a time.
//
// Both bounds are load-bearing and neither subsumes the other. Rows alone do
// not bound memory: bulk import's 5 MiB body cap lets one visit carry megabytes
// of routeCoords, so 100 rows could be hundreds of MB. Bytes alone do not bound
// it either: a saved location is a few dozen counted bytes, so a whole 10k-row
// section can fit in one page's byte budget and only the row count stops it. A page is cut by whichever
// binds first, except that a page always returns at least one row — a single row
// larger than the budget must still be retrievable or the cursor stalls forever.
export const ARCHIVE_PAGE_DEFAULT_ROWS = 100;
export const ARCHIVE_PAGE_MAX_ROWS = 1_000;
// 2 MiB — a quarter of GET_SNAPSHOT_MAX_BYTES, so a maxed-out account
// (MAX_STORED_BYTES, 32 MiB) walks in ~16 pages, and several concurrent readers
// still sit far under the service's MemoryMax=512M.
export const ARCHIVE_PAGE_MAX_BYTES = 2 * 1024 * 1024;

// Per-account stored-bytes budget. Same estimator GET uses
// (sum of octet_length(::text) over every text and jsonb column).
// Row × per-row caps still allow ~5 GiB of favorites JSONB; this is the disk
// bound. 32 MiB is larger than GET_SNAPSHOT_MAX_BYTES (cloud is the archive;
// default GET strips old geometry) and MAX_IMPORT_BODY_BYTES (a legitimate
// backup always fits). Growing PUTs/imports that would exceed it 409/400;
// shrinks still go through.
export const MAX_STORED_BYTES = 32 * 1024 * 1024;

// Disk budget shared by every account created from one network (accounts.ip_source),
// so that a single client making accounts cannot reach MAX_SERVICE_BYTES by itself.
// Measured on disk (lib/source-storage.ts), unlike MAX_STORED_BYTES. A shared
// address, such as a household or a mobile carrier's NAT, shares it too: 64 MiB is
// 8 times what the whole database held in 2026-12.
export const MAX_SOURCE_BYTES = 64 * 1024 * 1024;

// Request-body bytes one network may write per hour. MAX_SOURCE_BYTES bounds what is
// stored, but replacing a row leaves the old version on disk until autovacuum frees
// it for reuse, so re-sending one 5 MiB import grows the database by 5 MiB each time.
// The largest allowed body has to fit, or it could never be sent.
export const WRITE_VOLUME_BYTES_PER_HOUR = 32 * 1024 * 1024;

// Ceiling for the whole database, as pg_database_size reports it. Accounts are
// free and anonymous, so the per-account budget alone does not bound the disk,
// which this database shares with everything else on the box. Past it, new accounts
// and growing writes get 507. 1 GiB is over 100 times the size it had in 2026-12.
export const MAX_SERVICE_BYTES = 1024 * 1024 * 1024;

// Where the storage check starts failing (check-storage.ts), which pages the
// operator while writes still succeed.
export const SERVICE_WARN_BYTES = MAX_SERVICE_BYTES / 2;

// How long one measurement of the database size is reused. It is also how long
// writes can overshoot the ceiling, so it stays short.
export const SERVICE_SIZE_TTL_MS = 5_000;

// Scalar bookmark fields copied into an older favorite's GET payload. Route
// geometry and any attacker-supplied blob keys stay in the DB and out of the
// default response. Generated SQL uses this list; do not add array/object keys.
export const FAVORITE_LIGHT_KEYS = [
  'date',
  'startLat',
  'startLng',
  'startLabel',
  'destLat',
  'destLng',
  'destName',
  'tripMode',
  'distance',
  'routeDistance',
  'routeDuration',
  'returnRouteDistance',
  'returnRouteDuration',
] as const;
