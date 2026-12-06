/**
 * The start-up script of the image, /docker-entrypoint.d/40-skein-mcp-upstream.sh,
 * run directly in the built image through its seam: a fixture resolv.conf
 * (SKEIN_NGINX_RESOLV_CONF), a scratch output directory (SKEIN_NGINX_CONF_DIR)
 * and a stand-in `dig` first in PATH that answers only the names a case lists.
 *
 * Contract (P-11): the bare `skein-api` wins when it resolves; otherwise the
 * first `skein-api.<search domain>` that resolves, in the order of the search
 * list; none resolves → non-zero exit and no file. The file holds an upstream
 * with a shared-memory zone, a `resolver` of the resolv.conf name server with
 * `valid=`, and `server <chosen name>:5104 resolve`.
 *
 * Starting the image through its real entrypoint and proxying are covered by
 * nginx-image.test.ts.
 */
import { describe, expect, inject, it } from 'vitest';
import { docker, testNetwork } from './support/docker';

// Not Docker's 127.0.0.11: the resolver line must come from this file.
const NAMESERVER = '10.96.0.10';
const SEARCH = ['ns1.svc.cluster.local', 'svc.cluster.local', 'cluster.local'];
const RESOLV_CONF = [
  `nameserver ${NAMESERVER}`,
  `search ${SEARCH.join(' ')}`,
  'options ndots:5',
].join('\n');

const BARE = 'skein-api';
const FIRST = `skein-api.${SEARCH[0]}`;
const SECOND = `skein-api.${SEARCH[1]}`;

// Runs inside the image as its default user. The stand-in dig prints an
// address only for a name listed in FAKE_RESOLVABLE (dig +short prints
// nothing and exits 0 for a name without an answer).
const HARNESS = `
set -eu
mkdir -p /tmp/t/bin /tmp/t/out
printf '%s\\n' "$FIXTURE_RESOLV" > /tmp/t/resolv.conf
cat > /tmp/t/bin/dig <<'EOF'
#!/bin/sh
name=''
for a in "$@"; do
  case "$a" in
    +*|@*|A|AAAA) ;;
    *) name="$a" ;;
  esac
done
for r in $FAKE_RESOLVABLE; do
  if [ "$r" = "$name" ]; then echo 10.20.30.40; fi
done
exit 0
EOF
chmod 0755 /tmp/t/bin/dig
set +e
PATH=/tmp/t/bin:$PATH SKEIN_NGINX_RESOLV_CONF=/tmp/t/resolv.conf SKEIN_NGINX_CONF_DIR=/tmp/t/out \\
  /docker-entrypoint.d/40-skein-mcp-upstream.sh
echo "SCRIPT_EXIT=$?"
echo '---FILE---'
if [ -e /tmp/t/out/mcp-upstream.conf ]; then cat /tmp/t/out/mcp-upstream.conf; else echo NO_FILE; fi
`;

interface ScriptRun {
  exit: number;
  file: string | null;
  output: string;
}

async function runScript(resolvable: string[]): Promise<ScriptRun> {
  const r = await docker([
    'run', '--rm',
    '--entrypoint', 'sh',
    '-e', `FIXTURE_RESOLV=${RESOLV_CONF}`,
    '-e', `FAKE_RESOLVABLE=${resolvable.join(' ')}`,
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
    { name: 'the bare name resolves, the search domains too', resolvable: [BARE, FIRST, SECOND], chosen: BARE },
    { name: 'only the search domains resolve', resolvable: [FIRST, SECOND], chosen: FIRST },
    { name: 'only the second search domain resolves', resolvable: [SECOND], chosen: SECOND },
  ])('$name → upstream server $chosen:5104', async ({ resolvable, chosen }) => {
    const run = await runScript(resolvable);

    expect(run.exit, run.output).toBe(0);
    expect(run.file, run.output).not.toBeNull();
    const directives = upstreamDirectives(run.file ?? '');

    expect(directives).toContainEqual(`server ${chosen}:5104 resolve;`);
    expect(directives.filter((d) => d.startsWith('server '))).toHaveLength(1);
    expect(directives.some((d) => /^zone\s+\S+\s+\S+;$/.test(d))).toBe(true);

    const resolver = directives.find((d) => d.startsWith('resolver '));
    expect(resolver).toBeDefined();
    const words = (resolver ?? '').replace(/;$/, '').split(/\s+/);
    expect(words).toContain(NAMESERVER);
    expect(words.some((w) => /^valid=\d+[smh]?$/.test(w))).toBe(true);
  });

  it('no candidate resolves → non-zero exit and no file', async () => {
    const run = await runScript([]);

    expect(run.exit, run.output).not.toBe(0);
    expect(run.file, run.output).toBeNull();
  });
});
