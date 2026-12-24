import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { createPaths } from '../src/config/paths.js';
import type { JobContext } from '../src/jobs/types.js';
import type { RunClaude } from '../src/tools/claude.js';
import { type Exec, exec, run } from '../src/tools/exec.js';

export const tempDir = (prefix = 'mergewright-test-'): Promise<string> =>
  mkdtemp(join(tmpdir(), prefix));

const gitIn = (cwd: string, ...args: string[]) =>
  run(exec, 'git', args, {
    cwd,
  });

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
): Promise<
  JobContext & {
    lines: string[];
  }
> => {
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
    handler: (args: string[]) => {
      exitCode: number;
      output: string;
    },
    calls: string[][] = [],
  ): Exec =>
  async (command, args, options) => {
    if (command === 'gh') {
      calls.push(args);
      return {
        ...handler(args),
        timedOut: false,
      };
    }
    return exec(command, args, options);
  };

export const configureIdentity = async (cwd: string): Promise<void> => {
  await gitIn(cwd, 'config', 'user.email', 'runner@mergewright.test');
  await gitIn(cwd, 'config', 'user.name', 'Runner');
};

export { gitIn };

let rewrites = 0;
const urls = new Map<string, string>();

/**
 * The runner only clones https or ssh URLs, so a test origin on disk is reached through an
 * `insteadOf` rewrite of a fake https URL, set for every git process of the test run.
 */
export const originUrl = (origin: string): string => {
  const known = urls.get(origin);
  if (known) {
    return known;
  }
  const url = `https://git.test/${basename(origin)}-${rewrites}.git`;
  process.env[`GIT_CONFIG_KEY_${rewrites}`] = `url.${origin}.insteadOf`;
  process.env[`GIT_CONFIG_VALUE_${rewrites}`] = url;
  urls.set(origin, url);
  rewrites += 1;
  process.env.GIT_CONFIG_COUNT = String(rewrites);

  return url;
};
