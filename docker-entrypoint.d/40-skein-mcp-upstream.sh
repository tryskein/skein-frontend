#!/bin/sh
# Start-up step of the image: writes the nginx upstream of the MCP listener of
# skein-api, which nginx.conf includes at the `http` level. The base image's
# /docker-entrypoint.sh runs it before nginx starts; a non-zero exit stops the
# container, so nginx never starts without this file.
#
# Why a file written at start, not a static `proxy_pass http://skein-api:5104`:
# a static upstream is resolved once, when nginx loads its configuration. When
# the skein-api container is recreated with another address (docker compose),
# nginx would keep sending to the old one until restarted. `server ... resolve`
# in an upstream with a shared-memory `zone` makes nginx resolve the name again,
# through the `resolver` of that upstream, every time the cached answer expires
# (`valid=` below).
#
# nginx's resolver does not apply the search domains of /etc/resolv.conf, so
# the name it gets must resolve as it is written. This script picks it:
#   1. the bare name `skein-api`, when a name server resolves it as it is
#      (docker compose: the embedded DNS knows the service name);
#   2. otherwise the first `skein-api.<search domain>`, in the order of the
#      search list, that resolves (Kubernetes: `skein-api.<namespace>.svc...`).
# Only the DNS name servers of resolv.conf are asked, as nginx's resolver will
# ask them: /etc/hosts entries (compose `extra_hosts`, Kubernetes
# `hostAliases`, `docker run --add-host`) do not count.
# No candidate resolves: the script fails, writes no file and the container
# does not start, as before this upstream existed (a static upstream name that
# does not resolve stops nginx too).
#
# The name servers of the `resolver` line are the `nameserver` entries of
# resolv.conf, the same servers that answered here.
#
# The resolv.conf read is /etc/resolv.conf. The image tests pass a fixture as
# the first argument when they run the script by hand; the base image's
# /docker-entrypoint.sh runs it without arguments.
# The resolver program is `dig` (bind-tools), found through PATH.
#
# Only /tmp is written: the Kubernetes manifest runs this image with a
# read-only root file system and /tmp as its only writable volume.

set -eu

me='40-skein-mcp-upstream.sh'
resolv_conf="${1:-/etc/resolv.conf}"
# The path nginx.conf includes.
conf_dir='/tmp/skein-nginx'
conf_file="${conf_dir}/mcp-upstream.conf"

# The service name and port of the MCP listener of skein-api. A non-standard
# SKEIN_MCP_PORT needs the same number here, see docs/env-reference.md.
api_name='skein-api'
api_port='5104'

# How long nginx keeps a DNS answer for the upstream name before it asks
# again. A new address of skein-api is used once such a later query has
# succeeded.
resolver_valid='10s'

# A stale file from an earlier start must not outlive a failed one.
rm -f "$conf_file"

if ! command -v dig >/dev/null 2>&1; then
    echo "$me: error: dig not found in PATH (package bind-tools); it is needed to check that ${api_name} resolves" >&2
    exit 1
fi

if [ ! -r "$resolv_conf" ]; then
    echo "$me: error: cannot read $resolv_conf" >&2
    exit 1
fi

nameservers=$(awk '$1 == "nameserver" && $2 != "" { print $2 }' "$resolv_conf")
if [ -z "$nameservers" ]; then
    echo "$me: error: no nameserver in $resolv_conf" >&2
    exit 1
fi

# resolv.conf semantics: the last `search` or `domain` line wins.
search_domains=$(awk '$1 == "search" || $1 == "domain" { line = $0 } END {
    n = split(line, f, /[ \t]+/)
    for (i = 2; i <= n; i++) if (f[i] != "") print f[i]
}' "$resolv_conf")

# Prints the answer of one query. A name without an address is an empty
# answer with exit 0; any other failure of dig (a server that does not answer,
# an address dig cannot use) is reported on stderr and counts as no answer.
query() {
    if q_answer=$(dig +short +nosearch +time=2 +tries=2 "@$1" "$2" "$3"); then
        printf '%s\n' "$q_answer"
    else
        q_status=$?
        echo "$me: warning: dig @$1 $2 $3 failed with exit status $q_status: $q_answer" >&2
    fi
}

# Succeeds when one of the name servers answers the name with an address.
# dig applies no search domain unless asked (+search), so the name is asked
# exactly as nginx will ask it.
resolves() {
    for ns in $nameservers; do
        answer=$(query "$ns" "$1" A; query "$ns" "$1" AAAA)
        if printf '%s\n' "$answer" | grep -Eq '^([0-9]{1,3}\.){3}[0-9]{1,3}$|^[0-9A-Fa-f]*:[0-9A-Fa-f:.]+$'; then
            return 0
        fi
    done
    return 1
}

chosen=''
if resolves "$api_name"; then
    chosen="$api_name"
else
    for domain in $search_domains; do
        domain="${domain%.}"
        # `search .` (the root domain, as Docker writes it) adds no candidate.
        [ -n "$domain" ] || continue
        if resolves "${api_name}.${domain}"; then
            chosen="${api_name}.${domain}"
            break
        fi
    done
fi

if [ -z "$chosen" ]; then
    echo "$me: error: cannot resolve ${api_name}, as it is or with a search domain ($(echo $search_domains)), through the name servers of ${resolv_conf} ($(echo $nameservers)); /etc/hosts is not used. The MCP listener of skein-api must be reachable under that name in DNS" >&2
    exit 1
fi

# nginx wants an IPv6 name server in brackets.
resolver_addresses=''
for ns in $nameservers; do
    case "$ns" in
        *:*) ns="[$ns]" ;;
    esac
    resolver_addresses="${resolver_addresses:+$resolver_addresses }$ns"
done

mkdir -p "$conf_dir"
tmp_file="${conf_file}.tmp.$$"
cat > "$tmp_file" <<EOF
# Written by /docker-entrypoint.d/${me} at container start.
upstream skein_api_mcp {
    zone skein_api_mcp 64k;
    resolver ${resolver_addresses} valid=${resolver_valid};
    server ${chosen}:${api_port} resolve;
}
EOF
mv "$tmp_file" "$conf_file"

echo "$me: info: MCP upstream ${chosen}:${api_port}, resolver ${resolver_addresses} valid=${resolver_valid}"
