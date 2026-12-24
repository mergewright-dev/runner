import { CommandError, type Exec, run } from './exec.js';

/** How long a command that talks to the network (clone, fetch, push, `gh`) may take before it is stopped. */
export const NETWORK_TIMEOUT_MS = 20 * 60_000;

/** The longest diff sent to the backend, below the ceiling the backend itself applies. */
export const MAX_DIFF_CHARS = 1_500_000;

export const git = (execImpl: Exec, cwd: string, ...args: string[]): Promise<string> =>
  run(execImpl, 'git', args, {
    cwd,
  });

/** Like `git`, with the output whole: for a diff or a list the backend reads from the start. */
export const gitFull = (execImpl: Exec, cwd: string, ...args: string[]): Promise<string> =>
  run(execImpl, 'git', args, {
    cwd,
    full: true,
  });

/** `git diff <base>`, cut at `MAX_DIFF_CHARS` with a marker that says how much was left out. */
export const gitDiff = async (execImpl: Exec, cwd: string, base: string): Promise<string> => {
  const result = await execImpl(
    'git',
    [
      'diff',
      base,
    ],
    {
      cwd,
      full: true,
    },
  );
  if (result.exitCode !== 0 && result.truncated !== true) {
    throw new CommandError(`git diff ${base}`, result);
  }
  const diff = result.output.trim();
  if (diff.length <= MAX_DIFF_CHARS && result.truncated !== true) {
    return diff;
  }

  return `${diff.slice(0, MAX_DIFF_CHARS)}\n[diff truncated: it passed ${MAX_DIFF_CHARS} characters]\n`;
};

/** Like `git`, for the commands that reach the remote: stopped after `NETWORK_TIMEOUT_MS` or when the job is cancelled. */
export const gitRemote = (
  execImpl: Exec,
  cwd: string,
  signal: AbortSignal | undefined,
  ...args: string[]
): Promise<string> =>
  run(execImpl, 'git', args, {
    cwd,
    timeoutMs: NETWORK_TIMEOUT_MS,
    signal,
  });

export const gitSucceeds = async (
  execImpl: Exec,
  cwd: string,
  ...args: string[]
): Promise<boolean> =>
  (
    await execImpl('git', args, {
      cwd,
    })
  ).exitCode === 0;

const names = (text: string): string[] => (text === '' ? [] : text.split('\n'));

/**
 * Lists the paths that differ from `base`, untracked files included. It never touches the index:
 * during an open merge, `git add` would mark the files in conflict as resolved.
 */
export const changedFiles = async (
  execImpl: Exec,
  cwd: string,
  base: string,
): Promise<string[]> => {
  const tracked = names(await gitFull(execImpl, cwd, 'diff', '--name-only', base));
  const untracked = names(
    await gitFull(execImpl, cwd, 'ls-files', '--others', '--exclude-standard'),
  );

  return [
    ...new Set([
      ...tracked,
      ...untracked,
    ]),
  ].sort();
};
