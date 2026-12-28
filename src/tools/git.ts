import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CommandError, type Exec, type ExecResult, run } from './exec.js';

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

type TraceEvent = {
  event?: string;
  sid?: string;
  child_id?: number;
  child_class?: string;
  hook_name?: string;
  code?: number;
};

/** The hook that failed, as the trace of one git command tells it; null when no hook of its own did. */
const failedHook = (trace: string): string | null => {
  const events = trace.split('\n').flatMap((line): TraceEvent[] => {
    try {
      return [
        JSON.parse(line) as TraceEvent,
      ];
    } catch {
      return [];
    }
  });
  // The git commands a hook runs write to the same trace, under longer ids.
  const own = events.filter((event) => event.sid === events[0]?.sid);
  const hooks = own.filter(
    (event) => event.event === 'child_start' && event.child_class === 'hook',
  );

  return (
    hooks.find((hook) =>
      own.some(
        (exit) => exit.event === 'child_exit' && exit.child_id === hook.child_id && exit.code !== 0,
      ),
    )?.hook_name ?? null
  );
};

/** `git commit`, saying which hook of the repository refused it. */
export const gitCommit = async (
  execImpl: Exec,
  cwd: string,
  message: string,
): Promise<
  ExecResult & {
    refusedBy: string | null;
  }
> => {
  const folder = await mkdtemp(join(tmpdir(), 'mergewright-trace-'));
  const trace = join(folder, 'commit.json');
  try {
    const result = await execImpl(
      'git',
      [
        'commit',
        '--message',
        message,
      ],
      {
        cwd,
        env: {
          GIT_TRACE2_EVENT: trace,
        },
      },
    );

    return {
      ...result,
      refusedBy:
        result.exitCode === 0 ? null : failedHook(await readFile(trace, 'utf8').catch(() => '')),
    };
  } finally {
    await rm(folder, {
      recursive: true,
      force: true,
    });
  }
};
