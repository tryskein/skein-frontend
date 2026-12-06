/**
 * The built image started through its real entrypoint, as the Kubernetes
 * manifest runs it (`--user 101:101 --read-only --tmpfs /tmp`), between two
 * recording HTTP upstreams on the test network: `skein-api` on 5104 (the MCP
 * listener) and `skein-web` on 8080.
 *
 * Contract (US-9, integration points of the spec): /mcp, /agent/v1 and the two
 * protected-resource documents go to skein-api:5104 with the previous
 * Host/forwarding headers, unbuffered and uncached; /api/, /hub and /oauth2/
 * stay on skein-web. A start where only the name skein-api is missing fails in
 * the start-up script, not in nginx's configuration load.
 *
 * skein-web stays resolvable in the negative start on purpose: the static
 * `proxy_pass http://skein-web:8080` of the other paths is resolved when nginx
 * loads its configuration, so without skein-web nginx would fail to start for
 * that reason and the negative case would pass for the wrong one.
 *
 * Re-resolution after skein-api gets a new address is checked on the live
 * stack of the umbrella repository, not here.
 */
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { docker, dockerOk, testNetwork, uniqueName } from './support/docker';

const NETWORK = testNetwork() ?? '';
const STUB_IMAGE = 'node:22-bookworm';
const FRONTEND_ALIAS = uniqueName('frontend-under-test');
const PUBLIC_HOST = 'frontend.example.test';

// A recording upstream. Every response says which upstream answered, what it
// received and how many requests it has had for that URL. The request header
// X-Test-Mode picks the response: `stream` sends a first chunk and holds the
// response open; `cacheable` answers with a public, cacheable response.
const STUB = `
const http = require('http');
const counts = new Map();
http.createServer((req, res) => {
  const n = (counts.get(req.url) || 0) + 1;
  counts.set(req.url, n);
  const mode = req.headers['x-test-mode'] || 'echo';
  const body = JSON.stringify({
    upstream: process.env.UPSTREAM_NAME, method: req.method, url: req.url,
    headers: req.headers, count: n,
  });
  if (mode === 'stream') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
    res.write('first-chunk\\n');
    const timer = setTimeout(() => res.end('last-chunk\\n'), 30000);
    res.on('close', () => clearTimeout(timer));
    return;
  }
  const headers = { 'content-type': 'application/json' };
  if (mode === 'cacheable') headers['cache-control'] = 'public, max-age=60';
  res.writeHead(200, headers);
  res.end(body);
}).listen(Number(process.env.PORT), () => console.log('stub listening'));
`;

interface Echo {
  upstream: string;
  method: string;
  url: string;
  headers: Record<string, string | undefined>;
  count: number;
}

const containers: string[] = [];

async function startStub(alias: string, port: number): Promise<string> {
  const name = uniqueName(`stub-${alias}`);
  containers.push(name);
  await dockerOk([
    'run', '-d', '--name', name,
    '--network', NETWORK, '--network-alias', alias,
    '-e', `UPSTREAM_NAME=${alias}`, '-e', `PORT=${port}`,
    STUB_IMAGE, 'node', '-e', STUB,
  ], 300_000);
  await waitFor(async () => {
    const logs = await docker(['logs', name]);
    return logs.stdout.includes('stub listening');
  }, `stub ${alias} to listen`);
  return name;
}

/** Starts the image under test as the Kubernetes manifest runs it. */
async function startFrontend(alias: string): Promise<string> {
  const name = uniqueName('frontend');
  containers.push(name);
  await dockerOk([
    'run', '-d', '--name', name,
    '--network', NETWORK, '--network-alias', alias,
    '--user', '101:101', '--read-only', '--tmpfs', '/tmp',
    inject('imageTag'),
  ]);
  return name;
}

async function waitFor(check: () => Promise<boolean>, what: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function request(path: string, headers: Record<string, string> = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: FRONTEND_ALIAS, port: 5102, path, method: 'GET', headers, timeout: 20_000 },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => { body += c; });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on('timeout', () => req.destroy(new Error(`GET ${path}: timeout`)));
    req.on('error', reject);
    req.end();
  });
}

async function echo(path: string, headers: Record<string, string> = {}): Promise<Echo> {
  const reply = await request(path, headers);
  expect(reply.status, `${path}: ${reply.body}`).toBe(200);
  return JSON.parse(reply.body) as Echo;
}

/**
 * Opens a streamed GET and reports whether the first chunk reached the client
 * before the response ended. The upstream holds the response for 30 s, so a
 * buffering proxy delivers nothing within the 10 s wait.
 */
function firstChunk(path: string): Promise<{ chunk: string; endedBefore: boolean }> {
  return new Promise((resolve, reject) => {
    let ended = false;
    const req = http.request(
      { host: FRONTEND_ALIAS, port: 5102, path, method: 'GET', headers: { 'X-Test-Mode': 'stream' } },
      (res) => {
        res.setEncoding('utf8');
        res.on('end', () => { ended = true; });
        res.once('data', (c: string) => {
          clearTimeout(timer);
          resolve({ chunk: c, endedBefore: ended });
          req.destroy();
        });
      },
    );
    const timer = setTimeout(() => {
      req.destroy();
      reject(new Error(`GET ${path}: no chunk within 10 s (buffered?)`));
    }, 10_000);
    req.on('error', (e) => { if (!req.destroyed) reject(e); });
    req.end();
  });
}

let apiStub = '';
let webStub = '';

describe.skipIf(!testNetwork())('frontend image: proxies of the MCP listener', () => {
  beforeAll(async () => {
    apiStub = await startStub('skein-api', 5104);
    webStub = await startStub('skein-web', 8080);
    const frontend = await startFrontend(FRONTEND_ALIAS);
    await waitFor(async () => {
      const state = await docker(['inspect', '-f', '{{.State.Running}}', frontend]);
      if (state.stdout.trim() !== 'true') {
        const logs = await docker(['logs', frontend]);
        throw new Error(`frontend container stopped:\n${logs.stdout}\n${logs.stderr}`);
      }
      try {
        return (await request('/healthz')).status === 200;
      } catch {
        return false;
      }
    }, 'frontend /healthz');
  });

  afterAll(async () => {
    for (const name of containers) {
      await docker(['rm', '-f', name]);
    }
  });

  it('starts and answers /healthz', async () => {
    const reply = await request('/healthz');
    expect(reply.status).toBe(200);
    expect(reply.body).toBe('ok');
  });

  describe.each([
    { location: '/mcp', path: '/mcp' },
    { location: '/mcp', path: '/mcp/x' },
    { location: '= /agent/v1', path: '/agent/v1' },
    { location: '^~ /agent/v1/', path: '/agent/v1/monitor-loader' },
    { location: '^~ /agent/v1/', path: '/agent/v1/notifications/poll?cursor=c-17' },
    { location: '= /.well-known/oauth-protected-resource', path: '/.well-known/oauth-protected-resource' },
    { location: '= /.well-known/oauth-protected-resource/mcp', path: '/.well-known/oauth-protected-resource/mcp' },
  ])('location $location: GET $path', ({ path }) => {
    it('reaches skein-api with the previous Host and forwarding headers', async () => {
      const got = await echo(path, {
        Host: PUBLIC_HOST,
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-Host': 'spoofed.example.test',
        Forwarded: 'for=192.0.2.1;proto=http',
      });

      expect(got.upstream).toBe('skein-api');
      expect(got.url).toBe(path);
      expect(got.headers.host).toBe(PUBLIC_HOST);
      expect(got.headers['x-forwarded-proto']).toBe('https');
      expect(got.headers['x-forwarded-host']).toBe(PUBLIC_HOST);
      expect(got.headers.forwarded).toBeUndefined();
    });

    it('passes the first chunk of a held response on before the response ends', async () => {
      const got = await firstChunk(path);

      expect(got.chunk).toContain('first-chunk');
      expect(got.endedBefore).toBe(false);
    });

    it('sends a repeated GET of a cacheable response to skein-api again', async () => {
      const first = await echo(path, { 'X-Test-Mode': 'cacheable' });
      const second = await echo(path, { 'X-Test-Mode': 'cacheable' });

      expect(first.upstream).toBe('skein-api');
      expect(second.upstream).toBe('skein-api');
      expect(second.count).toBe(first.count + 1);
    });
  });

  it.each([
    '/api/v1/projects',
    '/hub',
    '/hub/negotiate',
    '/oauth2/start',
  ])('keeps %s on skein-web', async (path) => {
    const got = await echo(path);

    expect(got.upstream).toBe('skein-web');
    expect(got.url).toBe(path);
  });

  // Last in the file: it removes the skein-api upstream.
  it('does not start without the name skein-api, failing in the start-up script', async () => {
    await dockerOk(['rm', '-f', apiStub]);
    const web = await docker(['inspect', '-f', '{{.State.Running}}', webStub]);
    expect(web.stdout.trim()).toBe('true');

    const frontend = await startFrontend(uniqueName('frontend-negative'));
    const waited = await dockerOk(['wait', frontend], 60_000);
    const logs = await docker(['logs', frontend]);
    const log = `${logs.stdout}\n${logs.stderr}`;

    expect(Number(waited.trim()), log).not.toBe(0);
    expect(log).toContain('40-skein-mcp-upstream.sh: error: cannot resolve skein-api');
    expect(log).not.toContain('[emerg]');
  });
});
