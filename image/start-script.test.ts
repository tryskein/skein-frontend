/**
 * The start-up script of the image, /docker-entrypoint.d/40-skein-mcp-upstream.sh,
 * run directly in the built image against a fixture resolv.conf (the script's
 * first argument; the image's entrypoint passes none), writing to its fixed
 * output /tmp/skein-nginx/mcp-upstream.conf, with a
 * stand-in `dig` first in PATH. The stand-in answers only a query that asks
 * one of the servers listed as answering (`@<server>`), carries `+nosearch`
 * and names a name listed as resolvable.
 *
 * Contract (P-11): the bare `skein-api` wins when it resolves; otherwise the
 * first `skein-api.<search domain>` that resolves, in the order of the last
 * `search` or `domain` line; none resolves → non-zero exit and no file. The
 * file holds an upstream with a shared-memory zone, a `resolver` of exactly the
 * resolv.conf name servers (IPv6 in brackets) with `valid=10s`, and
 * `server <chosen name>:5104 resolve`.
 *
 * Starting the image through its real entrypoint and proxying are covered by
 * nginx-image.test.ts and nginx-image-no-api.test.ts.
 */
import { describe, expect, inject, it } from 'vitest';
import { docker, testNetwork } from './support/docker';

// Documentation addresses (RFC 5737, RFC 3849): the resolver line must come
// from the fixture, not from any real network.
const NS1 = '198.51.100.10';
const NS2 = '198.51.100.11';
const NS6 = '2001:db8::53';
const SEARCH = ['ns1.svc.cluster.local', 'svc.cluster.local', 'cluster.local'];

const BARE = 'skein-api';
const FIRST = `skein-api.${SEARCH[0]}`;
const SECOND = `skein-api.${SEARCH[1]}`;

const K8S_RESOLV = [`nameserver ${NS1}`, `search ${SEARCH.join(' ')}`, 'options ndots:5'];

// Runs inside the image as its default user. With DIG=missing, PATH holds no
// dig at all: /usr/bin is replaced by a directory of links to everything in it
// but dig.
const HARNESS = `
set -eu
mkdir -p /tmp/t/bin
printf '%s\\n' "$FIXTURE_RESOLV" > /tmp/t/resolv.conf
cat > /tmp/t/bin/dig <<'EOF'
#!/bin/sh
name='' server='' type=A nosearch=no
for a in "$@"; do
  case "$a" in
    +nosearch) nosearch=yes ;;
    +*) ;;
    @*) server="\${a#@}" ;;
    A|AAAA) type="$a" ;;
    *) name="$a" ;;
  esac
done
for s in $FAKE_FAILING; do
  if [ "$s" = "$server" ]; then
    echo "fake-dig: no answer from $server" >&2
    exit 9
  fi
done
[ "$nosearch" = yes ] || exit 0
[ "$type" = A ] || exit 0
answering=no
for s in $FAKE_ANSWERING; do
  if [ "$s" = "$server" ]; then answering=yes; fi
done
[ "$answering" = yes ] || exit 0
for r in $FAKE_RESOLVABLE; do
  if [ "$r" = "$name" ]; then echo 192.0.2.40; fi
done
exit 0
EOF
chmod 0755 /tmp/t/bin/dig
search_path=/tmp/t/bin:$PATH
if [ "$DIG" = missing ]; then
  mkdir -p /tmp/t/usrbin
  for f in /usr/bin/*; do
    if [ "\${f##*/}" != dig ]; then ln -s "$f" /tmp/t/usrbin/; fi
  done
  search_path=/tmp/t/usrbin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/sbin:/bin
fi
set +e
PATH=$search_path /docker-entrypoint.d/40-skein-mcp-upstream.sh /tmp/t/resolv.conf
echo "SCRIPT_EXIT=$?"
echo "DIG_FOUND=$(PATH=$search_path command -v dig || true)"
echo '---FILE---'
if [ -e /tmp/skein-nginx/mcp-upstream.conf ]; then cat /tmp/skein-nginx/mcp-upstream.conf; else echo NO_FILE; fi
`;

interface Fixture {
  resolv: string[];
  resolvable: string[];
  /** Servers whose queries are answered; default: every nameserver of the fixture. */
  answering?: string[];
  /** Servers whose queries fail with an error on stderr. */
  failing?: string[];
  dig?: 'stand-in' | 'missing';
}

interface ScriptRun {
  exit: number;
  digFound: string;
  file: string | null;
  output: string;
}

function nameservers(resolv: string[]): string[] {
  return resolv.filter((l) => l.startsWith('nameserver ')).map((l) => l.split(/\s+/)[1]);
}

async function runScript(f: Fixture): Promise<ScriptRun> {
  const r = await docker([
    'run', '--rm',
    '--entrypoint', 'sh',
    '-e', `FIXTURE_RESOLV=${f.resolv.join('\n')}`,
    '-e', `FAKE_RESOLVABLE=${f.resolvable.join(' ')}`,
    '-e', `FAKE_ANSWERING=${(f.answering ?? nameservers(f.resolv)).join(' ')}`,
    '-e', `FAKE_FAILING=${(f.failing ?? []).join(' ')}`,
    '-e', `DIG=${f.dig ?? 'stand-in'}`,
    inject('imageTag'),
    '-c', HARNESS,
  ]);
  const output = `${r.stdout}\n${r.stderr}`;
  if (r.code !== 0) {
    throw new Error(`harness exited ${r.code}\n${output}`);
  }
  const exitMatch = /SCRIPT_EXIT=(\d+)/.exec(r.stdout);
  if (!exitMatch) throw new Error(`no script exit code in:\n${output}`);
  const file = r.stdout.split('---FILE---\n')[1] ?? '';
  return {
    exit: Number(exitMatch[1]),
    digFound: /DIG_FOUND=(.*)/.exec(r.stdout)?.[1] ?? '',
    file: file.trim() === 'NO_FILE' ? null : file,
    output,
  };
}

/** The body of `upstream skein_api_mcp { ... }`, one trimmed directive per line. */
function upstreamDirectives(file: string): string[] {
  const m = /upstream\s+skein_api_mcp\s*\{([^}]*)\}/.exec(file);
  if (!m) throw new Error(`no upstream skein_api_mcp block in:\n${file}`);
  return m[1].split('\n').map((l) => l.trim()).filter((l) => l !== '' && !l.startsWith('#'));
}

describe.skipIf(!testNetwork())('start-up script 40-skein-mcp-upstream.sh', () => {
  it.each([
    {
      name: 'the bare name resolves, the search domains too',
      fixture: { resolv: K8S_RESOLV, resolvable: [BARE, FIRST, SECOND] },
      chosen: BARE, resolver: [NS1],
    },
    {
      name: 'only the search domains resolve',
      fixture: { resolv: K8S_RESOLV, resolvable: [FIRST, SECOND] },
      chosen: FIRST, resolver: [NS1],
    },
    {
      name: 'only the second search domain resolves',
      fixture: { resolv: K8S_RESOLV, resolvable: [SECOND] },
      chosen: SECOND, resolver: [NS1],
    },
    {
      name: 'two name servers, only the second answers',
      fixture: { resolv: [`nameserver ${NS1}`, `nameserver ${NS2}`], resolvable: [BARE], answering: [NS2] },
      chosen: BARE, resolver: [NS1, NS2],
    },
    {
      name: 'the first name server fails, the second answers',
      fixture: { resolv: [`nameserver ${NS1}`, `nameserver ${NS2}`], resolvable: [BARE], answering: [NS2], failing: [NS1] },
      chosen: BARE, resolver: [NS1, NS2],
    },
    {
      name: 'an IPv6 name server',
      fixture: { resolv: [`nameserver ${NS6}`], resolvable: [BARE] },
      chosen: BARE, resolver: [`[${NS6}]`],
    },
    {
      name: 'a later search line wins over a domain line',
      fixture: {
        resolv: [`nameserver ${NS1}`, 'domain a.example', 'search b.example'],
        resolvable: ['skein-api.a.example', 'skein-api.b.example'],
      },
      chosen: 'skein-api.b.example', resolver: [NS1],
    },
    {
      name: 'a later domain line wins over a search line',
      fixture: {
        resolv: [`nameserver ${NS1}`, 'search b.example', 'domain a.example'],
        resolvable: ['skein-api.a.example', 'skein-api.b.example'],
      },
      chosen: 'skein-api.a.example', resolver: [NS1],
    },
    {
      name: 'the root domain of `search .` adds no candidate',
      fixture: { resolv: [`nameserver ${NS1}`, 'search . svc.cluster.local'], resolvable: ['skein-api.', SECOND] },
      chosen: SECOND, resolver: [NS1],
    },
    {
      name: 'a search domain with a trailing dot',
      fixture: { resolv: [`nameserver ${NS1}`, 'search svc.cluster.local.'], resolvable: [SECOND] },
      chosen: SECOND, resolver: [NS1],
    },
  ])('$name → upstream server $chosen:5104', async ({ fixture, chosen, resolver }) => {
    const run = await runScript(fixture);

    expect(run.exit, run.output).toBe(0);
    expect(run.file, run.output).not.toBeNull();
    const directives = upstreamDirectives(run.file ?? '');

    expect(directives).toContainEqual(`server ${chosen}:5104 resolve;`);
    expect(directives.filter((d) => d.startsWith('server '))).toHaveLength(1);
    expect(directives.some((d) => /^zone\s+\S+\s+\S+;$/.test(d))).toBe(true);
    expect(directives.filter((d) => d.startsWith('resolver '))).toEqual([
      `resolver ${resolver.join(' ')} valid=10s;`,
    ]);
  });

  it('passes on the error of a failing name server instead of hiding it', async () => {
    const run = await runScript({
      resolv: [`nameserver ${NS1}`, `nameserver ${NS2}`], resolvable: [BARE], answering: [NS2], failing: [NS1],
    });

    expect(run.exit, run.output).toBe(0);
    expect(run.output).toContain(`fake-dig: no answer from ${NS1}`);
  });

  it('no candidate resolves → non-zero exit and no file', async () => {
    const run = await runScript({ resolv: K8S_RESOLV, resolvable: [] });

    expect(run.exit, run.output).not.toBe(0);
    expect(run.file, run.output).toBeNull();
    expect(run.output).toContain('40-skein-mcp-upstream.sh: error: cannot resolve skein-api');
  });

  it('no dig in PATH → non-zero exit, no file, and an error that names dig', async () => {
    const run = await runScript({ resolv: K8S_RESOLV, resolvable: [BARE], dig: 'missing' });

    expect(run.digFound, run.output).toBe('');
    expect(run.exit, run.output).not.toBe(0);
    expect(run.file, run.output).toBeNull();
    expect(run.output).toMatch(/40-skein-mcp-upstream\.sh: error: [^\n]*\bdig\b/);
    expect(run.output).not.toContain('cannot resolve');
  });
});
