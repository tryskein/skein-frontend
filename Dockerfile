# syntax=docker/dockerfile:1.7
#
# skein-frontend — React + Vite SPA, served by nginx as a non-root user on
# port 5102. Independent deployment artefact (was previously baked
# into skein-web's wwwroot/; split in May 2026 so frontend-only
# changes do not roll the BFF and disrupt SignalR sessions).
#
# Stages:
#   1. frontend-build  — node:26-alpine, runs `npm ci` + `npm run build`
#                        producing dist/. APP_VERSION baked into
#                        /version.json before the build so the bundle
#                        carries its own deployed-version identifier.
#   2. runtime         — nginx:1.30-alpine made to run as uid 101 with
#                        a read-only root, diagnostic utilities, dist copied to nginx
#                        document root, project nginx.conf as the
#                        default server, security-headers snippet, and
#                        the start-up script that writes the upstream of
#                        the MCP listener of skein-api.

# ============ Stage 1: frontend-build ============
FROM node:26-alpine AS frontend-build

WORKDIR /build

# Restore in a separate layer so dependency restore is cached when
# only source files change.
#
# --ignore-scripts: no install script of a dependency runs in the build,
# so a compromised package cannot execute code here and alter the bundle.
# The build needs none: the native bindings of the toolchain (rolldown,
# lightningcss) arrive as platform-specific optional packages, and the
# only dependency with an install script is fsevents, which is macOS-only
# and never installed on Linux.
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts

COPY . .

# APP_VERSION baked into /version.json (Vite auto-copies public/* into
# dist/). nginx serves /version.json with Cache-Control: no-store, the
# SPA polls every 60s and shows an "update available" banner when the
# deployed version diverges from the one the client loaded.
#
# sk-285.7.2.69 — `public/version.json` is COMMITTED, holding the same
# `dev` this ARG defaults to, and the line below overwrites it. The file
# in the tree is what makes the version readable when the app runs
# outside an image (vite dev): without it the fetch is answered with
# index.html, `res.json()` throws, and the account menu quietly loses
# the version row §6 asks for.
ARG APP_VERSION=dev
RUN echo "{\"version\":\"${APP_VERSION}\"}" > public/version.json

RUN npm run build

# ============ Stage 2: runtime ============
#
# The official nginx image, not nginxinc/nginx-unprivileged: the unprivileged
# 1.30 tag has been rebuilt later than the official one and stayed on an nginx
# release with known security fixes missing. The few changes that make the
# official image run as a non-root user are made below, the same ones the
# unprivileged image makes.
FROM nginx:1.30-alpine

# Diagnostic utilities so operators
# can debug a live pod: HTTP probes, network reach, DNS resolution,
# TCP port checks. `dig` (bind-tools) is also what the start-up script
# below resolves the skein-api name with.
#
# `apk upgrade` first: a base image tag is rebuilt less often than Alpine
# publishes security fixes, so its system packages (openssl, musl, busybox,
# curl, libxml2, …) can lag behind the repository. This layer upgrades them to
# the versions the Alpine repository holds when the layer runs; a rebuild that
# reuses the layer from the build cache keeps the packages of the cached run.
# nginx and its modules are not touched: the base image pins their nginx.org
# build in /etc/apk/world (`nginx=<version>`), so apk keeps it and does not
# replace it with Alpine's own nginx package. A newer nginx comes only with a
# newer base image.
RUN apk upgrade --no-cache && \
    apk add --no-cache \
    curl \
    iputils-ping \
    bind-tools \
    netcat-openbsd

# Run nginx as the unprivileged user `nginx` (uid 101) with a read-only root
# filesystem; only /tmp is writable (a tmpfs or emptyDir in production):
#   - no `user` directive: a non-root master cannot switch users;
#   - the pid file and every temp path move to /tmp;
#   - uid 101 with group 0 owns the cache and config directories, group
#     writable, as in the unprivileged image, for runtimes that start the
#     container with a writable root filesystem or an arbitrary uid in group 0.
# Each edit is checked: a base image whose nginx.conf no longer matches (no
# single `http {` line, a temp path it already sets, a `user` or pid line in
# another form) fails the build instead of shipping a config that runs as
# root, writes outside /tmp or repeats a directive nginx refuses at start.
RUN set -eu; \
    conf=/etc/nginx/nginx.conf; \
    sed -i '/^user  *nginx;$/d' "$conf"; \
    sed -i 's,^pid  *\(/var\)\{0\,1\}/run/nginx.pid;$,pid        /tmp/nginx.pid;,' "$conf"; \
    [ "$(grep -c '^http {$' "$conf")" = 1 ] || { echo "nginx.conf: expected one 'http {' line" >&2; exit 1; }; \
    for t in proxy client_body fastcgi uwsgi scgi; do \
        if grep -qE "^[[:space:]]*${t}_temp_path[[:space:]]" "$conf"; then echo "nginx.conf: ${t}_temp_path already set by the base image" >&2; exit 1; fi; \
    done; \
    sed -i '/^http {$/a \    proxy_temp_path /tmp/proxy_temp;\n    client_body_temp_path /tmp/client_temp;\n    fastcgi_temp_path /tmp/fastcgi_temp;\n    uwsgi_temp_path /tmp/uwsgi_temp;\n    scgi_temp_path /tmp/scgi_temp;' "$conf"; \
    if grep -qE '^[[:space:]]*user[[:space:]]' "$conf"; then echo "nginx.conf: user directive left" >&2; exit 1; fi; \
    grep -qx 'pid        /tmp/nginx.pid;' "$conf" || { echo "nginx.conf: pid not moved to /tmp" >&2; exit 1; }; \
    for t in proxy client_body fastcgi uwsgi scgi; do \
        n="$(grep -cE "^[[:space:]]*${t}_temp_path[[:space:]]" "$conf")"; \
        m="$(grep -c "^    ${t}_temp_path /tmp/[a-z_]*;$" "$conf")"; \
        [ "$n" = 1 ] && [ "$m" = 1 ] || { echo "nginx.conf: ${t}_temp_path set $n times, $m in /tmp" >&2; exit 1; }; \
    done; \
    chown -R 101:0 /var/cache/nginx /etc/nginx; \
    chmod -R g+w /var/cache/nginx /etc/nginx

# Built bundle → nginx document root.
COPY --from=frontend-build /build/dist /usr/share/nginx/html

# Project nginx config — replaces the default conf.d/default.conf.
COPY nginx.conf /etc/nginx/conf.d/default.conf

# Security-headers snippet — must live under /etc/nginx/snippets so
# the `include /etc/nginx/snippets/security-headers.conf;` directives
# in nginx.conf resolve.
RUN mkdir -p /etc/nginx/snippets
COPY nginx-security-headers.conf /etc/nginx/snippets/security-headers.conf
# sk-674.18 T059 — headers of the token pages (Referrer-Policy: no-referrer, CSP).
COPY nginx-token-page-headers.conf /etc/nginx/snippets/token-page-headers.conf

# The license text travels with every copy of the image (BSL 1.1 requires it).
COPY LICENSE /licenses/LICENSE

# Start-up script: writes /tmp/skein-nginx/mcp-upstream.conf, the upstream of
# the MCP listener of skein-api that nginx.conf includes, and fails the start
# when the skein-api name does not resolve. The base image's
# /docker-entrypoint.sh runs every executable *.sh of /docker-entrypoint.d/
# before nginx and stops on a non-zero exit. The mode is set here rather than
# with `COPY --chmod`, which the classic builder does not support.
COPY docker-entrypoint.d/40-skein-mcp-upstream.sh /docker-entrypoint.d/40-skein-mcp-upstream.sh
RUN chmod 0755 /docker-entrypoint.d/40-skein-mcp-upstream.sh

# Numeric, so the kubelet can verify runAsNonRoot without a runAsUser
# override: uid 101 is the base image's `nginx` user.
USER 101

# Default port — can be overridden via the PORT env var by the
# container runtime; nginx itself listens on whatever `listen`
# directive is baked into nginx.conf (5102 by default).
ENV PORT=5102
EXPOSE 5102

# Liveness for runtimes that read the image healthcheck (plain docker,
# compose without its own `healthcheck:`). /healthz is answered by nginx
# itself (nginx.conf) and checks no upstream. The port is the literal
# `listen` of nginx.conf, not $PORT, which nginx does not read.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD curl -fsS -o /dev/null http://127.0.0.1:5102/healthz || exit 1
