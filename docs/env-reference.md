# skein-frontend — environment variable reference

**This file is the single source of truth for skein-frontend configuration.**
The README and deployment manifests link here; they do not keep lists of their
own.

The short version: **the built SPA reads no environment variables at all.** It is
a static bundle served by nginx, and everything deployment-specific it needs
(auth mode, the MCP endpoint address, the logout redirect) is fetched from the
backend at runtime through `GET /api/auth/config`. That is deliberate — a value
baked into a bundle at build time would be wrong for every install that reuses
the image.

What remains is one variable for the Vite dev server, two test seams of the
image's start-up script, plus a few build-time and container-level knobs that
belong to other tools. They are all listed below.

No test compares this file with the code, so any new `process.env.*` or
`import.meta.env.*` read must be added here in the same change.

<!-- prod-required:begin -->
## Must be set in production — no safe default exists

| Variable | Why |
|---|---|
| — | There are none. The production image needs no environment variables; `APP_VERSION` is a build argument, described below. |
<!-- prod-required:end -->

---

## Development

#### `VITE_PROXY_TARGET`

- **Purpose:** where the Vite dev server forwards `/api` and `/hub` (the latter
  with WebSocket upgrade, for SignalR). Forwarding keeps the session cookie
  same-origin across the proxy, exactly as in production.
- **Required:** no · **Default:** `http://localhost:8080` · **Format:** absolute
  URL with scheme, host and port.
- **If unset:** `http://localhost:8080` — right when the BFF runs on the host.
  Inside the compose dev container the target is another container, so the local
  stack sets `http://skein-web:8080`.
- **Read at:** Vite config evaluation time (`process.env` in `vite.config.ts`),
  not in the browser. It affects `npm run dev` only and has **no** effect on
  `npm run build` or on the production image.

---

## Test suite

#### `TZ`

- **Purpose:** the process time zone. Two tests — `src/lib/issueProperties.test.ts`
  and `src/pages/shell/details/sections/ActivitySection.test.tsx` — assign
  `process.env.TZ` for their own duration (Node re-reads it on assignment) to
  prove that dates render in UTC or in the local zone as intended, and restore
  the previous value afterwards.
- **Required:** no · **Default:** whatever the machine running `npm test` has.
- **If unset:** the suite still passes — the tests that care pin their own zone.
- **Read at:** test run time only. Neither the dev server, the build nor the
  production bundle reads it.

#### `SKEIN_NGINX_RESOLV_CONF`, `SKEIN_NGINX_CONF_DIR`

- **Purpose:** the test seam of the image's start-up script
  `docker-entrypoint.d/40-skein-mcp-upstream.sh` (see "Backend addresses"
  below). `SKEIN_NGINX_RESOLV_CONF` is the resolv.conf it reads,
  `SKEIN_NGINX_CONF_DIR` the directory it writes `mcp-upstream.conf` into.
  `image/start-script.test.ts` sets both to run the script against a fixture.
- **Required:** no · **Defaults:** `/etc/resolv.conf` and `/tmp/skein-nginx`.
- **If unset:** the defaults. The image sets neither. `/tmp/skein-nginx` is
  the path `nginx.conf` includes, so a container that sets
  `SKEIN_NGINX_CONF_DIR` to anything else does not start (nginx finds no
  upstream file).
- **Read at:** container start, by the script only.

---

<!-- unchecked:begin -->
## Not read by the application's own code

Nothing in `src/` or the Vite config reads these. They are listed because
whoever builds or deploys the image will come across them.

- **`APP_VERSION`** — a **Docker build argument**, not a runtime variable
  (`--build-arg APP_VERSION=…`). The Dockerfile writes it into
  `public/version.json` *before* `npm run build`, so it ends up in the bundle as
  `/version.json`. The SPA polls that file and shows an "update available"
  banner when the deployed version differs from the one the tab loaded.
  Defaults to `dev`; CI passes the git tag. Setting it as an environment variable
  on a running container does nothing — the value is baked in at build time.
- **`PORT`** — the runtime image sets `ENV PORT=5102`, but nginx listens on the
  literal `listen 5102;` in `nginx.conf`, and that file contains no
  substitutable placeholder. Changing `PORT` therefore does **not** change the
  port nginx binds. Publish a different host port instead (`-p 8080:5102`).
- **`NODE_ENV`, `CHOKIDAR_USEPOLLING`** — set on the optional
  `skein-frontend-dev` container of the development overlay
  `docker-compose.local.build.yml` in the root repository. They are
  consumed by Node and by the file watcher, not by this project's code.
  `CHOKIDAR_USEPOLLING=true` is on because bind mounts on WSL2 / Docker Desktop
  do not deliver inotify events reliably.
- **`import.meta.env.DEV`** — Vite's built-in mode flag, used in several modules
  to gate debug logging. It is derived from the build mode (`vite dev` versus
  `vite build`), not from an environment variable, so there is nothing to set.
- **`VITE_*` in `.env` files** — Vite's standard mechanism: a variable prefixed
  `VITE_` in `.env` / `.env.local` is inlined into the bundle as
  `import.meta.env.VITE_…`. No such variable is read by this project today, and
  `.env*` files are gitignored. If one is ever added, it must carry the `VITE_`
  prefix to reach the browser at all — and it must be added to this file.
<!-- unchecked:end -->

## Backend addresses

No variable sets a backend address. nginx proxies to two backends:

- **skein-web** — `/api/`, `/hub` and `/oauth2/` go to the literal
  `http://skein-web:8080` of `nginx.conf`. The file contains no `${…}`
  placeholder, and the base image's template mechanism (`envsubst`) is not
  used; an earlier comment in the file named a `SKEIN_BFF_URL`, and no such
  variable is read. nginx resolves this name once, when it loads its
  configuration: when `skein-web` does not resolve, nginx does not start.
- **skein-api, MCP listener** — the paths of programmatic clients, `/mcp`,
  `/agent/v1` and `/.well-known/oauth-protected-resource[/mcp]`, go to the
  upstream `skein_api_mcp`, port **5104** of `skein-api`. Nothing goes to
  skein-web for these paths.

The skein-api upstream is not part of `nginx.conf`. At container start the
script `/docker-entrypoint.d/40-skein-mcp-upstream.sh` (from
`docker-entrypoint.d/` of this repository; the base image's
`/docker-entrypoint.sh` runs it before nginx) writes
`/tmp/skein-nginx/mcp-upstream.conf`, and `nginx.conf` includes that file:

```nginx
upstream skein_api_mcp {
    zone skein_api_mcp 64k;
    resolver <every nameserver of /etc/resolv.conf> valid=10s;
    server <name>:5104 resolve;
}
```

- **Re-resolution.** `resolve` makes nginx look the name up again whenever its
  cached answer expires, at most 10 s (`valid=10s`) after it was received. When
  the skein-api container is recreated with another address (docker compose),
  nginx sends to the new address within that time, without a restart.
- **The name.** nginx's resolver does not apply the search domains of
  resolv.conf, so the script picks the name nginx can resolve as it is: the
  bare `skein-api` when a name server resolves it (docker compose), otherwise
  the first `skein-api.<search domain>` in the order of the `search` line that
  resolves (Kubernetes, where the Service is
  `skein-api.<namespace>.svc.<cluster domain>`). It asks with `dig` from the
  image.
- **Failure.** When no candidate resolves, the script prints
  `40-skein-mcp-upstream.sh: error: cannot resolve skein-api …`, writes no file
  and exits non-zero, and the container does not start. skein-api (or its
  Service) must exist before this container starts: in compose, make the
  frontend service depend on skein-api.
- **Read-only root.** Only `/tmp` is written, so the image runs with
  `readOnlyRootFilesystem` and `/tmp` as its only writable volume. Without a
  writable `/tmp` the script fails and the container does not start.
- **Another port.** The standard delivery uses 5104 everywhere. A different
  `SKEIN_MCP_PORT` of skein-api needs the same number on every hop: the
  containerPort and Service port of skein-api, the targets of your routes, and
  this nginx — the literal `api_port` of the script, in your own build of the
  image (or your own nginx in front). Otherwise nginx connects to 5104 and
  gets a refused connection.

To point either proxy somewhere else, edit `nginx.conf` or the script and
rebuild.

## No variable for search indexing

Every instance asks crawlers to stay out, in the cloud and self-hosted alike; the image
is the same and no variable changes it. `/robots.txt` is the file
`public/robots.txt` (`User-agent: *`, `Disallow: /`), which the image serves
from `/usr/share/nginx/html/robots.txt` as `text/plain; charset=utf-8`
(`location = /robots.txt` in `nginx.conf`). Every response of nginx also
carries `X-Robots-Tag: noindex, nofollow` (both header snippets,
`nginx-security-headers.conf` and `nginx-token-page-headers.conf`).

A crawler that honours `Disallow: /` never fetches a page, so it never sees the
`noindex` header either. If other sites link to an instance, a search engine
may still list its bare URL, without a title or a snippet. Removing such an
entry needs crawling allowed for a while, so the engine can read `noindex`.

To serve other crawling rules, mount your own file over
`/usr/share/nginx/html/robots.txt`: a volume in compose, a ConfigMap with
`subPath` in Kubernetes. Without a file
at that path `/robots.txt` is a 404, not the SPA. The `X-Robots-Tag` header is
not removed this way; that takes your own `nginx.conf` and header snippets.
