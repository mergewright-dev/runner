import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPaths } from '../src/config/paths.js';
import type { JobContext } from '../src/jobs/types.js';
import type { RunClaude } from '../src/tools/claude.js';
import { type Exec, exec, run } from '../src/tools/exec.js';

export const tempDir = (prefix = 'mergewright-test-'): Promise<string> =>
  mkdtemp(join(tmpdir(), prefix));

const gitIn = (cwd: string, ...args: string[]) => run(exec, 'git', args, { cwd });

/** A bare "remote" repository with one commit on `main`, reachable by path: no network involved. */
export const createOrigin = async (): Promise<string> => {
  const root = await tempDir('mergewright-origin-');
  const origin = join(root, 'origin.git');
  const seed = join(root, 'seed');
  await gitIn(root, 'init', '--bare', '--initial-branch=main', origin);
  await gitIn(root, 'init', '--initial-branch=main', seed);
  await gitIn(seed, 'config', 'user.email', 'test@mergewright.test');
  await gitIn(seed, 'config', 'user.name', 'Test');
  await writeFile(join(seed, 'README.md'), '# app\n');
  await gitIn(seed, 'add', '.');
  await gitIn(seed, 'commit', '-m', 'init');
  await gitIn(seed, 'remote', 'add', 'origin', origin);
  await gitIn(seed, 'push', 'origin', 'main');

  return origin;
};

export const notCalledClaude: RunClaude = async () => {
  throw new Error('Claude Code must not run in this test');
};

export const createContext = async (
  overrides: Partial<JobContext> = {},
): Promise<JobContext & { lines: string[] }> => {
  const lines: string[] = [];

  return {
    paths: createPaths(await tempDir()),
    exec,
    runClaude: notCalledClaude,
    log: (line) => lines.push(line),
    signal: new AbortController().signal,
    lines,
    ...overrides,
  };
};

/** Real exec for everything except `gh`, which answers from the given handler. */
export const withFakeGh =
  (
    handler: (args: string[]) => { exitCode: number; output: string },
    calls: string[][] = [],
  ): Exec =>
  async (command, args, options) => {
    if (command === 'gh') {
      calls.push(args);
      return { ...handler(args), timedOut: false };
    }
    return exec(command, args, options);
  };

export const configureIdentity = async (cwd: string): Promise<void> => {
  await gitIn(cwd, 'config', 'user.email', 'runner@mergewright.test');
  await gitIn(cwd, 'config', 'user.name', 'Runner');
};

export { gitIn };
