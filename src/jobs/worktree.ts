import { existsSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { git, gitSucceeds } from '../tools/git.js';
import type { JobContext } from './types.js';

export class MissingWorktreeError extends Error {}

export const requireWorktree = (executionId: number, ctx: JobContext): string => {
  const worktree = ctx.paths.worktree(executionId);
  if (!existsSync(worktree)) {
    throw new MissingWorktreeError(
      `No worktree for execution ${executionId}: the prepare job has not run on this machine`,
    );
  }

  return worktree;
};

const realPathOf = (path: string): Promise<string | null> => realpath(path).catch(() => null);

/**
 * Drops what an interrupted job left in the worktree of the execution: an open merge and the
 * uncommitted changes. Commits stay. Returns whether it cleaned anything.
 * It only acts when the folder is the root of its own git worktree: inside another repository,
 * the reset and the clean would hit files that are not the runner's.
 */
export const cleanInterrupted = async (executionId: number, ctx: JobContext): Promise<boolean> => {
  const worktree = ctx.paths.worktree(executionId);
  if (!existsSync(worktree)) {
    return false;
  }

  const top = await ctx.exec('git', ['rev-parse', '--show-toplevel'], { cwd: worktree });
  const root = top.exitCode === 0 ? await realPathOf(top.output.trim()) : null;
  if (root === null || root !== (await realPathOf(worktree))) {
    ctx.log('not a worktree of this runner; leaving it as it is');

    return false;
  }

  const merging = await gitSucceeds(
    ctx.exec,
    worktree,
    'rev-parse',
    '--verify',
    '--quiet',
    'MERGE_HEAD',
  );
  const dirty = (await git(ctx.exec, worktree, 'status', '--porcelain')) !== '';
  if (!merging && !dirty) {
    return false;
  }

  if (merging) {
    ctx.log('merge left open by an interrupted job; aborting it');
    await ctx.exec('git', ['merge', '--abort'], { cwd: worktree });
  }
  ctx.log('cleaning what an interrupted job left in the worktree');
  await git(ctx.exec, worktree, 'reset', '--hard');
  await git(ctx.exec, worktree, 'clean', '-fd');

  return true;
};
