/**
 * Builds the image under test once per run, from the Dockerfile of this
 * repository, and hands its tag to the test files (inject('imageTag')).
 * Without PROGON_NETWORK the image tests skip, so nothing is built.
 *
 * The build context is a copy of the repository without the top-level
 * directories .dockerignore leaves out anyway (node_modules, dist and the
 * mutation/report output), so the image is the one `docker build .` makes.
 * The copy is needed because the broker's builder refuses a context that holds
 * a symbolic link, and the test run installs node_modules (with its .bin links)
 * at the repository root before the tests start.
 */
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TestProject } from 'vitest/node';
import { dockerOk, testNetwork, uniqueName } from './support/docker';

const LEFT_OUT = new Set(['node_modules', 'dist', '.stryker-tmp', 'reports']);

// The image is not removed afterwards: the broker refuses deleting images
// and removes everything of the run when it ends.
export default async function setup(project: TestProject): Promise<void> {
  if (!testNetwork()) {
    project.provide('imageTag', '');
    return;
  }
  const root = project.config.root;
  const context = await mkdtemp(path.join(tmpdir(), 'skein-frontend-context-'));
  const tag = `${uniqueName('skein-frontend-image-test')}:test`;
  try {
    await cp(root, context, {
      recursive: true,
      filter: (src) => !LEFT_OUT.has(path.relative(root, src)),
    });
    await dockerOk(
      ['build', '--build-arg', 'APP_VERSION=image-test', '-t', tag, context],
      30 * 60_000,
    );
  } finally {
    await rm(context, { recursive: true, force: true });
  }
  project.provide('imageTag', tag);
}

declare module 'vitest' {
  export interface ProvidedContext {
    imageTag: string;
  }
}
