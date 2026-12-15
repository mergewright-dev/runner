import { execa } from 'execa';

export const OUTPUT_TAIL_CHARS = 20_000;

export type ExecOptions = {
  cwd?: string;
  shell?: boolean;
  timeoutMs?: number;
  input?: string;
  signal?: AbortSignal;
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

/** Runs a command without throwing on a non-zero exit; stdout and stderr come back interleaved and cut to the tail. */
export const exec: Exec = async (command, args, options = {}) => {
  const subprocess = execa(command, args, {
    cwd: options.cwd,
    shell: options.shell ?? false,
    timeout: options.timeoutMs,
    input: options.input,
    cancelSignal: options.signal,
    reject: false,
    all: true,
    stripFinalNewline: true,
    env: { GIT_TERMINAL_PROMPT: '0', ...options.env },
  });

  if (options.onLine) {
    for await (const line of subprocess.iterable({ from: 'all' })) {
      options.onLine(line);
    }
  }

  const result = await subprocess;

  return {
    exitCode: result.exitCode ?? 1,
    output: tail(result.all ?? ''),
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
