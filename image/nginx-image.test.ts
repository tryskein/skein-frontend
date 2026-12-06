/**
 * The built image started through its real entrypoint, as the Kubernetes
 * manifest runs it (`--user 101:101 --read-only --tmpfs /tmp`), between two
 * recording HTTP upstreams on the test network: `skein-api` on 5104 (the MCP
 * listener) and `skein-web` on 8080.
 *
 * Contract (US-9, integration points of the spec): /mcp, /agent/v1 and the two
 * protected-resource documents go to skein-api:5104 with the previous
 * Host/forwarding headers, unbuffered and uncached, also for subpaths that end
 * like a static asset; /api/, /hub and /oauth2/ stay on skein-web.
 *
 * The start without the name skein-api is nginx-image-no-api.test.ts.
 * Re-resolution after skein-api gets a new address is checked on the live
 * stack of the umbrella repository, not here.
 */
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testNetwork, uniqueName } from './support/docker';
import {
  type Echo, Stack, STREAM_FIRST_PART, STREAM_REST, expectRunning, request, waitFor,
} from './support/stack';

const FRONTEND_ALIAS = uniqueName('frontend-under-test');
const PUBLIC_HOST = 'frontend.example.test';

async function echo(path: string, headers: Record<string, string> = {}): Promise<Echo> {
  const reply = await request(FRONTEND_ALIAS, path, headers);
  expect(reply.status, `${path}: ${reply.body}`).toBe(200);
  return JSON.parse(reply.body) as Echo;
}

/**
 * Opens a held response (fixed Content-Length, first part sent, the rest held
 * for 30 s upstream) and collects data until the whole first part has
 * arrived. Fails when it has not arrived within 10 s: a buffering proxy keeps
 * the first part until the response is complete. Resolves with everything
 * received by then.
 */
function firstPart(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let received = '';
    const req = http.request(
      { host: FRONTEND_ALIAS, port: 5102, path, method: 'GET', headers: { 'X-Test-Mode': 'stream' } },
      (res) => {
        res.setEncoding('utf8');
        res.on('data', (c: string) => {
          received += c;
          if (received.includes(STREAM_FIRST_PART)) {
            clearTimeout(timer);
            resolve(received);
            req.destroy();
          }
        });
      },
    );
    const timer = setTimeout(() => {
      req.destroy();
      reject(new Error(`GET ${path}: first part not received within 10 s (received ${JSON.stringify(received)})`));
    }, 10_000);
    req.on('error', (e) => { if (!req.destroyed) reject(e); });
    req.end();
  });
}

const stack = new Stack();

describe.skipIf(!testNetwork())('frontend image: proxies of the MCP listener', () => {
  beforeAll(async () => {
    await stack.startStub('skein-api', 5104);
    await stack.startStub('skein-web', 8080);
    const frontend = await stack.startFrontend(FRONTEND_ALIAS);
    await waitFor(async () => {
      await expectRunning(frontend);
      try {
        return (await request(FRONTEND_ALIAS, '/healthz')).status === 200;
      } catch {
        return false;
      }
    }, 'frontend /healthz');
    // /healthz is answered by nginx itself; the MCP upstream gets its first
    // address from a DNS query of a worker, which may come later.
    await waitFor(async () => {
      try {
        const reply = await request(FRONTEND_ALIAS, '/mcp');
        return reply.status === 200 && (JSON.parse(reply.body) as Echo).upstream === 'skein-api';
      } catch {
        return false;
      }
    }, 'the skein-api stub to answer /mcp through nginx');
  });

  afterAll(async () => {
    await stack.remove();
  });

  it('starts and answers /healthz', async () => {
    const reply = await request(FRONTEND_ALIAS, '/healthz');
    expect(reply.status).toBe(200);
    expect(reply.body).toBe('ok');
  });

  describe.each([
    { location: '^~ /mcp', path: '/mcp' },
    { location: '^~ /mcp', path: '/mcp/x' },
    { location: '^~ /mcp', path: '/mcp/x.js' },
    { location: '= /agent/v1', path: '/agent/v1' },
    { location: '^~ /agent/v1/', path: '/agent/v1/monitor-loader' },
    { location: '^~ /agent/v1/', path: '/agent/v1/monitor.js' },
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

    it('passes the first part of a held response on before the rest exists', async () => {
      const received = await firstPart(path);

      expect(received).toBe(STREAM_FIRST_PART);
      expect(received).not.toContain(STREAM_REST);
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
});
