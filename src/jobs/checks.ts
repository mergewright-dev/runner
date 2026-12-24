import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { mask } from '../mask/mask.js';
import { tail } from '../tools/exec.js';
import { changedFiles, git, gitDiff, gitSucceeds } from '../tools/git.js';
import type { ChecksPayload } from './schemas.js';
import type { JobContext, JobOutcome } from './types.js';
import { requireWorktree } from './worktree.js';

/** The variables a check command keeps from the runner's environment; the rest (tokens, keys) stays out. */
const CHECKS_ENV_NAMES = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LANGUAGE',
  'TERM',
  'TMPDIR',
  'TMP',
  'TEMP',
  'TZ',
  'PWD',
  'CI',
  'NVM_DIR',
  'NVM_BIN',
  'PNPM_HOME',
  'VOLTA_HOME',
  'FNM_DIR',
  'ASDF_DIR',
  'ASDF_DATA_DIR',
  'COMPOSER_HOME',
  'JAVA_HOME',
  'GOPATH',
  'GOROOT',
  'CARGO_HOME',
  'RUSTUP_HOME',
  'PYENV_ROOT',
  'RBENV_ROOT',
]);
const CHECKS_ENV_PREFIXES = [
  'LC_',
  'XDG_',
];

/** Names the user of the runner adds to what the checks keep, comma separated. */
const EXTRA_ENV_VARIABLE = 'MERGEWRIGHT_CHECKS_ENV';

/** The environment of a check command: the short list above, plus the names in `MERGEWRIGHT_CHECKS_ENV`. */
export const checksEnv = (source: NodeJS.ProcessEnv = process.env): Record<string, string> => {
  const extra = new Set(
    (source[EXTRA_ENV_VARIABLE] ?? '')
      .split(',')
      .map((name) => name.trim())
      .filter((name) => name !== ''),
  );

  return Object.fromEntries(
    Object.entries(source).filter(
      (
        entry,
      ): entry is [
        string,
        string,
      ] =>
        entry[1] !== undefined &&
        (CHECKS_ENV_NAMES.has(entry[0]) ||
          extra.has(entry[0]) ||
          CHECKS_ENV_PREFIXES.some((prefix) => entry[0].startsWith(prefix))),
    ),
  );
};

/** A failed check keeps more of its output: the backend looks in it for what names the failures. */
const FAILED_CHECK_TAIL_CHARS = 200_000;

type CommandResult = {
  command: string;
  exit_code: number;
  output: string;
};

/** The content hash of each path that differs from the base; `null` when it cannot be read. */
type Snapshot = Map<string, string | null>;

const hashOf = async (path: string): Promise<string | null> => {
  try {
    const content = await readFile(path);

    return createHash('sha256').update(content).digest('hex');
  } catch {
    return null;
  }
};

const snapshot = async (ctx: JobContext, worktree: string, base: string): Promise<Snapshot> => {
  const hashes: Snapshot = new Map();
  for (const path of await changedFiles(ctx.exec, worktree, base)) {
    hashes.set(path, await hashOf(join(worktree, path)));
  }

  return hashes;
};

/** The paths that are in only one of the snapshots or whose content changed between them. */
const differing = (before: Snapshot, after: Snapshot): string[] => {
  const paths = new Set([
    ...before.keys(),
    ...after.keys(),
  ]);
  const changed = [
    ...paths,
  ].filter((path) => before.get(path) !== after.get(path));

  return changed.sort();
};

export const checks = async (payload: ChecksPayload, ctx: JobContext): Promise<JobOutcome> => {
  const worktree = requireWorktree(payload.execution_id, ctx);

  const runCommand = async (command: string, failedTail?: number): Promise<CommandResult> => {
    ctx.log(`$ ${command}`);
    const result = await ctx.exec(command, [], {
      cwd: worktree,
      shell: true,
      timeoutMs: payload.timeout_s * 1000,
      signal: ctx.signal,
      full: true,
      cleanEnv: true,
      env: {
        ...checksEnv(),
        NO_COLOR: '1',
        FORCE_COLOR: '0',
      },
    });
    // Masked before it is cut: a secret cut in half no longer matches its pattern.
    const masked = mask(stripVTControlCharacters(result.output));
    const plain = tail(masked, result.exitCode === 0 ? undefined : failedTail);
    const notes = [
      ...(result.truncated
        ? [
            '[output truncated: the command wrote too much]',
          ]
        : []),
      ...(result.timedOut
        ? [
            `[timed out after ${payload.timeout_s}s]`,
          ]
        : []),
    ];
    const output = [
      plain,
      ...notes,
    ].join('\n');
    ctx.log(`exit ${result.exitCode}`);

    return {
      command,
      exit_code: result.exitCode,
      output,
    };
  };

  const formatting: {
    formatted?: string[];
    format_results?: CommandResult[];
  } = {};
  const changes: {
    files_changed?: string[];
    diff?: string;
  } = {};

  if (payload.format_commands.length > 0) {
    const base = payload.base_ref ?? 'HEAD';
    const before = await snapshot(ctx, worktree, base);

    // The exit code of a format command fails nothing: the checks that run next decide.
    const formatResults: CommandResult[] = [];
    for (const command of payload.format_commands) {
      formatResults.push(await runCommand(command));
    }

    // The diff only shows a new file once the index knows it. With a merge open the index stays as
    // it is: `git add` would mark the files in conflict as resolved.
    const merging = await gitSucceeds(
      ctx.exec,
      worktree,
      'rev-parse',
      '--verify',
      '--quiet',
      'MERGE_HEAD',
    );
    if (!merging) {
      await git(ctx.exec, worktree, 'add', '--intent-to-add', '--all');
    }

    const after = await snapshot(ctx, worktree, base);
    const formatted = differing(before, after);
    formatting.formatted = formatted;
    formatting.format_results = formatResults;
    if (formatted.length > 0) {
      ctx.log(`format commands changed ${formatted.length} file(s)`);
      changes.files_changed = [
        ...after.keys(),
      ];
      changes.diff = await gitDiff(ctx.exec, worktree, base);
    }
  }

  const results: CommandResult[] = [];
  for (const command of payload.commands) {
    results.push(await runCommand(command, FAILED_CHECK_TAIL_CHARS));
  }

  const ok = results.every((result) => result.exit_code === 0);
  const output = {
    results,
    ...formatting,
  };

  if (!ok) {
    return {
      ok,
      error_reason: 'checks_failed',
      output,
      ...changes,
    };
  }

  return {
    ok,
    output,
    ...changes,
  };
};
