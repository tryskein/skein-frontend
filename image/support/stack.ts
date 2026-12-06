/**
 * The image under test between recording HTTP upstreams on the test network.
 * Each test file makes its own Stack and removes everything it started in
 * afterAll, so no file depends on another file's containers or on the order
 * of its tests.
 */
import http from 'node:http';
import { inject } from 'vitest';
import { docker, dockerOk, testNetwork, uniqueName } from './docker';

const STUB_IMAGE = 'node:22-bookworm';

/** The two parts of the held response of the stub's `stream` mode. */
export const STREAM_FIRST_PART = 'first-part\n';
export const STREAM_REST = `${'r'.repeat(63)}\n`;

// A recording upstream. Every response says which upstream answered, what it
// received and how many requests it has had for that URL. The request header
// X-Test-Mode picks the response:
//   stream     a response with a fixed Content-Length of both parts: the first
//              part is sent at once, the rest is held for 30 s;
//   cacheable  a public, cacheable response.
const STUB = `
const http = require('http');
const counts = new Map();
const FIRST = ${JSON.stringify(STREAM_FIRST_PART)};
const REST = ${JSON.stringify(STREAM_REST)};
http.createServer((req, res) => {
  const n = (counts.get(req.url) || 0) + 1;
  counts.set(req.url, n);
  const mode = req.headers['x-test-mode'] || 'echo';
  if (mode === 'stream') {
    res.writeHead(200, {
      'content-type': 'text/plain',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(FIRST + REST),
    });
    res.write(FIRST);
    const timer = setTimeout(() => res.end(REST), 30000);
    res.on('close', () => clearTimeout(timer));
    return;
  }
  const body = JSON.stringify({
    upstream: process.env.UPSTREAM_NAME, method: req.method, url: req.url,
    headers: req.headers, count: n,
  });
  const headers = { 'content-type': 'application/json' };
  if (mode === 'cacheable') headers['cache-control'] = 'public, max-age=60';
  res.writeHead(200, headers);
  res.end(body);
}).listen(Number(process.env.PORT), () => console.log('stub listening'));
`;

export interface Echo {
  upstream: string;
  method: string;
  url: string;
  headers: Record<string, string | undefined>;
  count: number;
}

export interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

export async function waitFor(check: () => Promise<boolean>, what: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

export class Stack {
  private readonly containers: string[] = [];

  /** Starts a recording upstream reachable on the test network as `alias:port`. */
  async startStub(alias: string, port: number): Promise<string> {
    const name = uniqueName(`stub-${alias}`);
    this.containers.push(name);
    await dockerOk([
      'run', '-d', '--name', name,
      '--network', network(), '--network-alias', alias,
      '-e', `UPSTREAM_NAME=${alias}`, '-e', `PORT=${port}`,
      STUB_IMAGE, 'node', '-e', STUB,
    ], 300_000);
    await waitFor(async () => {
      const logs = await docker(['logs', name]);
      return logs.stdout.includes('stub listening');
    }, `stub ${alias} to listen`);
    return name;
  }

  /** Starts the image under test through its entrypoint, as the Kubernetes manifest runs it. */
  async startFrontend(alias: string): Promise<string> {
    const name = uniqueName('frontend');
    this.containers.push(name);
    await dockerOk([
      'run', '-d', '--name', name,
      '--network', network(), '--network-alias', alias,
      '--user', '101:101', '--read-only', '--tmpfs', '/tmp',
      inject('imageTag'),
    ]);
    return name;
  }

  /** Removes every container this stack started; tries all of them before reporting a failure. */
  async remove(): Promise<void> {
    const results = await Promise.allSettled(
      this.containers.map((name) => dockerOk(['rm', '-f', name])),
    );
    const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (failed.length > 0) {
      throw new Error(failed.map((r) => String(r.reason)).join('\n'));
    }
  }
}

function network(): string {
  const name = testNetwork();
  if (!name) throw new Error('PROGON_NETWORK is not set');
  return name;
}

/** Whether a container is running; throws with its log when it has stopped. */
export async function expectRunning(name: string): Promise<void> {
  const state = await docker(['inspect', '-f', '{{.State.Running}}', name]);
  if (state.stdout.trim() !== 'true') {
    const logs = await docker(['logs', name]);
    throw new Error(`container ${name} stopped:\n${logs.stdout}\n${logs.stderr}`);
  }
}

export function request(host: string, path: string, headers: Record<string, string> = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host, port: 5102, path, method: 'GET', headers, timeout: 20_000 },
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
