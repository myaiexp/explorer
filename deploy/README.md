# Deploy

Canonical nginx snippets, systemd units, and the shelly OSRM-foot tree for Wander.

`deploy` pushes to Forgejo, then runs helm's `scripts/server-build wander <sha>` to: in `~/Projects/wander`, run `pnpm install --frozen-lockfile && pnpm build` in `server/` (the only VPS `pnpm install`), apply migrations, and rsync top-level `*.html`/`*.js`/`*.css` plus the `fonts/` directory (`fonts.css`, `dm-sans.woff2`, `jetbrains-mono.woff2`; skipping `vitest.*`) to `/var/www/html/wander` with `--delete` so leftover non-assets (CLAUDE.md, `docs/`, `tools/`) cannot stay public from an older full-tree copy, replacing `__COMMIT__` with the short SHA. The local `deploy` script then restarts `wander-api.service`. Root and `tools/` are never installed on deploy. The same `deploy` also pushes `master` to the `shelly` remote, whose post-receive hook updates junctions-cache — see **Junctions-cache on shelly** below.

## Junctions-cache on shelly

`deploy` pushes to every configured remote, and `shelly` (the bare repo the remote URL names) is one of them, so each land reaches shelly with no separate step. The VPS `deploy` restarts only `wander-api`; shelly's own `hooks/post-receive` does the rest. On a push to `master` it:

1. checks `master` out into the shelly checkout (`WORK_TREE` in `deploy/post-receive`, `/home/shelly/Projects/wander`; the unit's `WorkingDirectory` is `junctions-cache/` inside it), on every push;
2. diffs `junctions-cache/` between the last push that succeeded (a `.last-deploy-sha` file in that checkout) and the new tip; with no marker, or one naming an unknown commit, it counts as changed;
3. only when `junctions-cache/` changed: `pnpm install --frozen-lockfile`, `pnpm build`, and `sudo systemctl restart wander-junctions`;
4. records the new tip. A failed step 3 stops before this, so the next push tries it again.

The hook is `deploy/post-receive`. A push does not update it: after a change, copy it over, and `check-hook-drift.sh` fails the deploy until that is done. It never installs the unit — see **Config drift**.

```bash
scp -p deploy/post-receive shelly:wander.git/hooks/post-receive.new
ssh shelly 'mv wander.git/hooks/post-receive.new wander.git/hooks/post-receive'
```

Two steps, because a push that runs the hook while scp is writing it would run half a script.

The project was renamed `explorer` → `wander` (2026-09-01). The webroot is `/var/www/html/wander`. Design docs under `docs/plans/` predate the rename and still say `explorer` throughout — they are records of what was built, not current state.

## Config files in this directory

- `nginx-wander.conf` — routing only, for `sites-enabled/default`. `/wander` is canonical and owns everything: the SPA block (`alias /var/www/html/wander`, `try_files` so `/wander/<username>` serves `index.html`) and the `/wander/api/` proxy to `unix:/run/wander-api.sock`. `/explorer` is permanent — a cloud-backup bearer travels between devices as `/explorer/<username>#t=<token>` — but owns nothing: `location ^~ /explorer/` rewrites internally to `/wander/` and the canonical blocks handle it. Internal rewrite, not a redirect, so the fragment and the path reach the SPA exactly as sent; bare `/explorer` carries neither and 301s.

  **The `^~` is load-bearing.** A regex location outranks a prefix location, so the `location ~* \.(css|js|…)$` blocks at the end of the vhost beat a plain `location /explorer` — meaning `/explorer/sync.js` is never served by the `/explorer` block at all, only from the server-level `root /var/www/html`. That works only while `/var/www/html/explorer` exists; without it every legacy-prefix asset is a 404 while the HTML still returns 200, so the page is a blank shell with nothing in any log. `^~` stops the regex search so the rewrite runs first.

  **Those asset locations carry their own rate limit, and wander depends on it.** A cold load fetches every script, stylesheet and font as a separate same-origin request, all at once (no bundler; the `<script src=` tags in `index.html` alone are well past `general`'s burst). They are limited by the `static` zone (50r/s, burst 200, `nginx.conf`), not the server-level `general` zone (10r/s, burst 20). Under `general`, every script past the 21st gets a 429 (`limit_req_status` in `nginx.conf`; `cloudflare-real-ip.conf` puts a page load's requests into one per-visitor bucket), `app.js` throws `ReferenceError: restoreSettings is not defined`, and no button or dropdown works. A 429 carrying the `?v=` immutable `Cache-Control` would sit in the Cloudflare edge for a year, so `$asset_cc` keys on `$status` and an error is `no-store`. If a page ever dies with a ReferenceError naming a function from a later script, check that script's status in the access log first.
- `nginx-wander-headers.conf` — installed at `/etc/nginx/snippets/wander-headers.conf` and `include`d by the `/wander` static block. Sole owner of the security headers and the CSP. It does not allow `cloudflareinsights.com`: `location /wander` replaces the apex beacon `sub_filter` (nginx has no `sub_filter off`), and `/explorer/` rewrites into that location. It is a separate file because nginx `add_header` is all-or-nothing per context: a location with its own `add_header` inherits none from server level, so a second static block would mean a second copy of the CSP, and a copy that drifts is a silent hole.

  **Its `Referrer-Policy` must keep sending an origin (`strict-origin`).** As observed on 2026-08-29, OSM's tile servers answer a Referer-less request from a Firefox-family browser with a "403r Access blocked" tile at HTTP 200, so `no-referrer` turns the map into grey warning squares with nothing in the console, while Chrome is waved through on its client hints — so it reproduces only on Firefox/Fennec. `map-view.js` also pins `referrerPolicy` on the OSM layer itself, which survives live-vhost drift; `tests/nginx-security.test.js` pins both files, including that the static block has no `add_header` of its own and the legacy prefix has no alias, proxy or header set of its own.
- `nginx-osrm-fi.conf` — `/api/osrm-fi/` proxy to shelly's Finland OSRM-foot over Tailscale. osrm-routed emits a wildcard cross-origin header and `proxy_pass` forwards it (local dev calls the absolute URL). nginx does not add its own. Exhaustion control is `limit_req zone=api`. The walker's start is in the request path, so this location logs with `osrm_no_path` and discards `error_log`, which would print the request line.
- `nginx-osrm-log-format.conf` — http-context `log_format` in `/etc/nginx/conf.d/` for the location above: the combined format with a literal in place of the path.
- `nginx-junctions.conf` — `/api/junctions/` location in `sites-enabled/default`.
- `nginx-junctions-log-format.conf` — http-context `log_format` in `/etc/nginx/conf.d/` (not a server-block snippet). Path-only access log so a leftover GET query cannot persist coords.
- `wander-api.service` + `wander-api.socket` — VPS units for the cloud-backup API. The socket unit owns `/run/wander-api.sock` (0660 root:www-data), the service's only listener, so nginx is the only client; loopback TCP is reachable by every local uid, which would let any of them pick its own rate-limit key.
- `wander-storage-check.service` + `wander-storage-check.timer` — VPS check, every 15 minutes, that fails once the backup database is past half its storage ceiling and rebuilding its indexes did not help; the failed unit is what pages (`server/README.md`, **When storage is full**).
- `wander-junctions.service` — shelly unit for junctions-cache (dedicated `wander-junctions` user, cache under `/var/lib/wander-junctions`, directory 0750, snapshot 0600).
- `install-wander-junctions.sh` — idempotent shelly installer for that unit + user.
- `check-unit-drift.sh` — diffs every committed unit against the copy installed on its `# deploy-host:`. Run by `scripts/post-deploy.sh`; pinned by `tests/unit-drift.test.js`.
- `check-nginx-drift.sh` — the same check for the nginx snippets, whose comparison differs enough to be its own script (see **Config drift** below). Run by `scripts/post-deploy.sh`; pinned by `tests/nginx-drift.test.js`.
- `post-receive` — shelly's git hook, see **Junctions-cache on shelly**. Pinned by `tests/shelly-post-receive.test.js`.
- `check-hook-drift.sh` — compares that hook with the installed copy, byte for byte. Run by `scripts/post-deploy.sh`; pinned by `tests/hook-drift.test.js`.
- `lib/read-installed.sh` — the installed-copy read every drift script sources: local or bounded ssh, and the exit codes that tell MISSING, unreachable and ERROR apart. Pinned through all of them by `tests/drift-remote-read.test.js`.
- `shelly-osrm/` — self-hosted OSRM-foot on shelly: the pinned osrm-backend image, the weekly refresh that builds each set with it, and the unit that serves each set with the image recorded in its stamp. Its own README covers the stamp contract, who may write what, and how to upgrade.
- `shelly-overpass/` — self-hosted Overpass API (pinned `wiktorn/overpass-api` container over the Geofabrik Finland extract) on shelly's `127.0.0.1:5002`, the upstream `wander-junctions` queries before falling back to public Overpass. Unit + installer + its own README. Loopback-only: junctions-cache runs natively on that host and is the sole consumer.

## Config drift

**A unit change is not deployed until you install it, and `check-unit-drift.sh` is what tells you.** `deploy` and the shelly hook restart units but never install them, and the unit tests (`server/tests/wander-api-service.test.ts`, `junctions-cache/tests/wander-junctions-service.test.ts`) read the *repo* copy — they prove the intent, never the deployment.

So `scripts/post-deploy.sh` runs `check-unit-drift.sh` on every deploy: it diffs each `*.service`/`*.timer`/`*.socket` under `deploy/` plus every `<unit>.d/*.conf` drop-in, against `/etc/systemd/system/` on the host that unit's own `# deploy-host:` header names (`local` = VPS, otherwise an ssh destination). Both sides drop what systemd ignores first — `#`/`;` comment lines, blank lines, trailing whitespace — so a comment-only edit is not DRIFT. A drop-in installed on the host that the repo does not commit as `deploy/<unit>.d/*.conf` is DRIFT, named in the report (`check-nginx-drift.sh` skips those dirs). A unit added later joins the check automatically; one with no header **fails** rather than being skipped, since opt-in would reproduce the same silence. DRIFT, MISSING and a read ERROR (any ssh status that is neither the remote "no such file" sentinel nor a connection failure) fail the hook; an unreachable host only warns, because ssh being down is not evidence about drift. The drift scripts read remote copies through `deploy/lib/read-installed.sh`, which wraps ssh in GNU `timeout` (20 s): `ConnectTimeout` starts after `getaddrinfo`, so without it a dead resolver holds the hook for as long as the lookup takes. A host that times out or refuses is dialled once per run, not once per file. It reports — installing stays deliberate, since a unit change usually wants its installer (users, state migration).

The nginx snippets have the same gap and get the same treatment from `check-nginx-drift.sh`, which the post-deploy hook runs straight after (every check always runs, then one combined exit, so no report hides behind another; pinned by `tests/post-deploy.test.js`). The comparison is different enough to be its own script: a unit is a whole file, while most of these are *fragments* embedded in `sites-enabled/default`, a vhost shared with every other project on the box. So each conf declares its host and its install path, and the **verb names the comparison**:

| header | shape | comparison |
| --- | --- | --- |
| `# deploy-into: <path>` | a fragment of a bigger file | contiguous containment |
| `# deploy-as: <path>` | the repo owns that whole file | equality |

Exactly one, and neither-or-both **fails**. The two are not interchangeable: containment alone would wave through an `add_header` appended live to `wander-headers.conf`, which is the silent CSP hole that file exists to prevent. Both sides are normalized first — comments dropped, whitespace collapsed, blank lines removed — since a snippet sits one indent level deeper inside `server { }`. The cost is that **comment drift is not reported** — a live comment that differs from the repo's passes. Behaviour is what it guards.

`deploy` restarts `wander-api` but does not install the unit — after editing `wander-api.service` or `wander-api.socket`, `sudo cp` it to `/etc/systemd/system/` and `daemon-reload` (the socket also needs `systemctl enable --now wander-api.socket` the first time, and `wander-storage-check.timer` the same). The `wander` system user (`nologin`, no home) is required; `ProtectHome` must stay `tmpfs` (not `yes`) so `BindReadOnlyPaths` of the server tree remains reachable. Isolation is pinned by `server/tests/wander-api-service.test.ts`.

`wander-junctions.service` is the same shape on shelly: the post-receive hook restarts the unit but does not install it. After editing the unit, run `deploy/install-wander-junctions.sh` on shelly (creates the nologin user, migrates the cache out of `/home/shelly`, `daemon-reload`s, and chmods an existing snapshot to 0600). Isolation and `TRUSTED_PROXIES=100.117.202.73` (so nginx `X-Real-IP` / last XFF hop is the per-IP key) are pinned by `junctions-cache/tests/wander-junctions-service.test.ts`. It also sets `OVERPASS_URL`/`OVERPASS_FALLBACK_URL`; both match the code defaults and are stated so the unit says where the service sends traffic. `StateDirectoryMode=0750` and `UMask=0077` are what stop the next start from widening `/var/lib/wander-junctions` back to 0755 — the installer's chmod alone does not survive a restart, and the snapshot's keys are walker starts at about 111 m.

`wander-overpass.service` installs with `scp -r deploy/shelly-overpass shelly: && ssh shelly 'bash shelly-overpass/install.sh'` — copied rather than piped through `bash -s`, because the script reads the unit file from beside itself and stdin leaves `BASH_SOURCE` unset. It returns as soon as the unit is up; the initial import keeps running inside the container (timing and size: `deploy/shelly-overpass/README.md`) and junctions-cache's fallback covers that window.

`osrm-foot` installs the same way: `scp -r deploy/shelly-osrm shelly: && ssh shelly 'bash shelly-osrm/install.sh'`. `deploy/shelly-osrm/install.sh` reads the units and `osrm-refresh.sh` from beside itself and exits before touching the box when any is missing, so it cannot be piped through `bash -s` either. Rerunning it is also how an osrm-backend image bump lands (`deploy/shelly-osrm/README.md`).
