import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { changedFiles, git, gitFull, gitSucceeds } from '../tools/git.js';
import type { ChecksPayload } from './schemas.js';
import type { JobContext, JobOutcome } from './types.js';
import { requireWorktree } from './worktree.js';

type CommandResult = { command: string; exit_code: number; output: string };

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
  const paths = new Set([...before.keys(), ...after.keys()]);
  const changed = [...paths].filter((path) => before.get(path) !== after.get(path));

  return changed.sort();
};

export const checks = async (payload: ChecksPayload, ctx: JobContext): Promise<JobOutcome> => {
  const worktree = requireWorktree(payload.execution_id, ctx);

  const runCommand = async (command: string): Promise<CommandResult> => {
    ctx.log(`$ ${command}`);
    const result = await ctx.exec(command, [], {
      cwd: worktree,
      shell: true,
      timeoutMs: payload.timeout_s * 1000,
      signal: ctx.signal,
      env: { NO_COLOR: '1', FORCE_COLOR: '0' },
    });
    const plain = stripVTControlCharacters(result.output);
    const output = result.timedOut ? `${plain}\n[timed out after ${payload.timeout_s}s]` : plain;
    ctx.log(`exit ${result.exitCode}`);

    return { command, exit_code: result.exitCode, output };
  };

  const formatting: { formatted?: string[]; format_results?: CommandResult[] } = {};
  const changes: { files_changed?: string[]; diff?: string } = {};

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
      changes.files_changed = [...after.keys()];
      changes.diff = await gitFull(ctx.exec, worktree, 'diff', base);
    }
  }

  const results: CommandResult[] = [];
  for (const command of payload.commands) {
    results.push(await runCommand(command));
  }

  const ok = results.every((result) => result.exit_code === 0);
  const output = { results, ...formatting };

  if (!ok) {
    return { ok, error_reason: 'checks_failed', output, ...changes };
  }

  return { ok, output, ...changes };
};
