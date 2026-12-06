/**
 * Docker helpers of the image tests (progon kind `image`). The run's Docker is
 * the progon broker: every container the tests start joins the request network
 * named by PROGON_NETWORK, where the test runner reaches it by its alias.
 */
import { execFile } from 'node:child_process';

export interface DockerResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs `docker <args>` and resolves with its exit code and output; never rejects on a non-zero exit. */
export function docker(args: string[], timeoutMs = 120_000): Promise<DockerResult> {
  return new Promise((resolve, reject) => {
    execFile(
      'docker',
      args,
      { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error && typeof error.code !== 'number') {
          // Not an exit status: docker is missing, or the call was killed by the timeout.
          reject(new Error(`docker ${args.join(' ')}: ${error.message}\n${stderr}`));
          return;
        }
        resolve({ code: error ? Number(error.code) : 0, stdout, stderr });
      },
    );
  });
}

/** Like docker(), but a non-zero exit is an error carrying the output. */
export async function dockerOk(args: string[], timeoutMs?: number): Promise<string> {
  const r = await docker(args, timeoutMs);
  if (r.code !== 0) {
    throw new Error(`docker ${args.join(' ')} exited ${r.code}\n${r.stdout}\n${r.stderr}`);
  }
  return r.stdout;
}

/** The network the runner shares with the containers it starts, or undefined outside such a run. */
export function testNetwork(): string | undefined {
  const name = process.env.PROGON_NETWORK;
  return name && name.trim() !== '' ? name : undefined;
}

/** A name unique to this test process, for containers and images. */
export function uniqueName(prefix: string): string {
  return `${prefix}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
}
