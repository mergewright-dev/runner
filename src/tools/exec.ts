import { setTimeout as delay } from 'node:timers/promises';
import { execa } from 'execa';

export const OUTPUT_TAIL_CHARS = 20_000;

/** The most output one command keeps in memory; a process that writes more is stopped. */
export const MAX_BUFFER_CHARS = 32_000_000;

/** How long a stopped process group gets to leave before it is killed, and again after the kill. */
export const GROUP_EXIT_GRACE_MS = 5_000;

const GROUP_POLL_MS = 100;

export type ExecOptions = {
  cwd?: string;
  shell?: boolean;
  timeoutMs?: number;
  input?: string;
  signal?: AbortSignal;
  /** Keeps the whole output instead of its tail, for output that is parsed and not just shown. */
  full?: boolean;
  env?: Record<string, string>;
  /** Starts from `env` alone instead of adding it to the environment of the runner. */
  cleanEnv?: boolean;
  onLine?: (line: string) => void;
};

export type ExecResult = {
  exitCode: number;
  output: string;
  timedOut: boolean;
  /** The command wrote more than `MAX_BUFFER_CHARS` and was stopped; `output` is what fit. */
  truncated?: boolean;
};

export type Exec = (command: string, args: string[], options?: ExecOptions) => Promise<ExecResult>;

export const tail = (text: string, max = OUTPUT_TAIL_CHARS): string =>
  text.length > max ? text.slice(text.length - max) : text;

/** The process groups of the subprocesses running now, so a forced exit can stop them all. */
const activeGroups = new Set<number>();

/** Registers a detached subprocess until it ends; returns what unregisters it. */
export const trackGroup = (pid: number | undefined): (() => void) => {
  if (pid === undefined) {
    return () => {};
  }
  activeGroups.add(pid);

  return () => {
    activeGroups.delete(pid);
  };
};

/** Signals every group that is still running; for a forced exit, where nobody waits for them. */
export const killActiveGroups = (signal: 'SIGTERM' | 'SIGKILL' = 'SIGKILL'): void => {
  for (const pid of activeGroups) {
    try {
      process.kill(-pid, signal);
    } catch {
      // The group is already gone.
    }
  }
};

/** Stops a subprocess started with `detached` together with everything it spawned. */
export const killGroup = (pid: number | undefined): void => {
  if (pid === undefined) {
    return;
  }
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    // The group is already gone, or the platform has no process groups: the cancel signal covers it.
  }
};

const groupAlive = (pid: number): boolean => {
  try {
    process.kill(-pid, 0);

    return true;
  } catch {
    // The group is gone, or the platform has no process groups: nothing left to wait for.
    return false;
  }
};

const groupGoneWithin = async (pid: number, ms: number): Promise<boolean> => {
  for (let waited = 0; groupAlive(pid); waited += GROUP_POLL_MS) {
    if (waited >= ms) {
      return false;
    }
    await delay(GROUP_POLL_MS);
  }

  return true;
};

/**
 * Waits until every process of a stopped group has ended, so nothing of it writes after the caller
 * moves on. What ignores the stop is killed after `GROUP_EXIT_GRACE_MS`; it never waits forever.
 */
export const waitGroupExit = async (pid: number | undefined): Promise<void> => {
  if (pid === undefined || (await groupGoneWithin(pid, GROUP_EXIT_GRACE_MS))) {
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // The group ended between the last look and the kill.
  }
  await groupGoneWithin(pid, GROUP_EXIT_GRACE_MS);
};

/**
 * Runs a command without throwing on a non-zero exit; stdout and stderr come back interleaved and cut to the tail.
 * The command gets its own process group, so a Ctrl+C on the terminal reaches only the runner.
 */
export const exec: Exec = async (command, args, options = {}) => {
  const subprocess = execa(command, args, {
    cwd: options.cwd,
    shell: options.shell ?? false,
    input: options.input,
    cancelSignal: options.signal,
    detached: true,
    reject: false,
    all: true,
    maxBuffer: MAX_BUFFER_CHARS,
    stripFinalNewline: true,
    extendEnv: !options.cleanEnv,
    env: {
      GIT_TERMINAL_PROMPT: '0',
      ...options.env,
    },
  });

  const untrack = trackGroup(subprocess.pid);
  const stop = () => killGroup(subprocess.pid);
  options.signal?.addEventListener('abort', stop, {
    once: true,
  });
  // The time limit stops the whole group, and escalates to SIGKILL: a child that keeps the output
  // open would otherwise keep the command from ever ending.
  let timedOut = false;
  let leaving: Promise<void> | null = null;
  const timer =
    options.timeoutMs === undefined
      ? null
      : setTimeout(() => {
          timedOut = true;
          killGroup(subprocess.pid);
          leaving ??= waitGroupExit(subprocess.pid);
        }, options.timeoutMs);

  let result: Awaited<typeof subprocess>;
  try {
    if (options.onLine) {
      for await (const line of subprocess.iterable({
        from: 'all',
      })) {
        options.onLine(line);
      }
    }
    result = await subprocess;
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
    untrack();
    options.signal?.removeEventListener('abort', stop);
  }
  if (options.signal?.aborted) {
    await waitGroupExit(subprocess.pid);
  }
  await leaving;
  const output = result.all ?? '';

  return {
    exitCode: result.exitCode ?? 1,
    output: options.full ? output : tail(output),
    timedOut,
    truncated: result.isMaxBuffer,
  };
};

export class CommandError extends Error {
  constructor(
    readonly command: string,
    readonly result: ExecResult,
  ) {
    super(`\`${command}\` exited with ${result.exitCode}: ${tail(result.output, 2_000)}`);
  }
}

/** Runs a command and throws `CommandError` when it fails. Returns the trimmed output. */
export const run = async (
  execImpl: Exec,
  command: string,
  args: string[],
  options?: ExecOptions,
): Promise<string> => {
  const result = await execImpl(command, args, options);
  if (result.exitCode !== 0) {
    throw new CommandError(
      [
        command,
        ...args,
      ].join(' '),
      result,
    );
  }

  return result.output.trim();
};
