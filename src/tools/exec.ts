import { setTimeout as delay } from 'node:timers/promises';
import { execa } from 'execa';

export const OUTPUT_TAIL_CHARS = 20_000;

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
  onLine?: (line: string) => void;
};

export type ExecResult = {
  exitCode: number;
  output: string;
  timedOut: boolean;
};

export type Exec = (command: string, args: string[], options?: ExecOptions) => Promise<ExecResult>;

export const tail = (text: string, max = OUTPUT_TAIL_CHARS): string =>
  text.length > max ? text.slice(text.length - max) : text;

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
    timeout: options.timeoutMs,
    input: options.input,
    cancelSignal: options.signal,
    detached: true,
    reject: false,
    all: true,
    stripFinalNewline: true,
    env: { GIT_TERMINAL_PROMPT: '0', ...options.env },
  });

  const stop = () => killGroup(subprocess.pid);
  options.signal?.addEventListener('abort', stop, { once: true });

  if (options.onLine) {
    for await (const line of subprocess.iterable({ from: 'all' })) {
      options.onLine(line);
    }
  }

  const result = await subprocess;
  options.signal?.removeEventListener('abort', stop);
  if (options.signal?.aborted) {
    await waitGroupExit(subprocess.pid);
  }
  const output = result.all ?? '';

  return {
    exitCode: result.exitCode ?? 1,
    output: options.full ? output : tail(output),
    timedOut: result.timedOut,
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
    throw new CommandError([command, ...args].join(' '), result);
  }

  return result.output.trim();
};
