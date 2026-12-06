/**
 * The built image started through its real entrypoint, as the Kubernetes
 * manifest runs it, on a test network where the name skein-api does not exist
 * and skein-web does.
 *
 * Contract (P-11): the start fails in the start-up script, which names the
 * reason, not in nginx's configuration load.
 *
 * skein-web stays resolvable on purpose: the static
 * `proxy_pass http://skein-web:8080` of the other paths is resolved when nginx
 * loads its configuration, so without skein-web nginx would fail to start for
 * that reason and this case would pass for the wrong one.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { docker, dockerOk, testNetwork, uniqueName } from './support/docker';
import { Stack, expectRunning } from './support/stack';

const stack = new Stack();
let webStub = '';

describe.skipIf(!testNetwork())('frontend image: start without the name skein-api', () => {
  beforeAll(async () => {
    webStub = await stack.startStub('skein-web', 8080);
  });

  afterAll(async () => {
    await stack.remove();
  });

  it('does not start, failing in the start-up script', async () => {
    await expectRunning(webStub);

    const frontend = await stack.startFrontend(uniqueName('frontend-no-api'));
    const waited = await dockerOk(['wait', frontend], 60_000);
    const logs = await docker(['logs', frontend]);
    const log = `${logs.stdout}\n${logs.stderr}`;

    expect(Number(waited.trim()), log).not.toBe(0);
    expect(log).toContain('40-skein-mcp-upstream.sh: error: cannot resolve skein-api');
    expect(log).not.toContain('[emerg]');
  });
});
