import { existsSync } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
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

/** The closest folder of `path` that exists, so a symlink on the way can be resolved before anything is created. */
const existingAncestor = async (path: string): Promise<string> => {
  let current = path;
  while (!(await lstat(current).catch(() => null))) {
    current = dirname(current);
  }

  return current;
};

/** Whether `target`, with every symlink on its way resolved, still lies inside the worktree. */
export const staysInside = async (worktree: string, target: string): Promise<boolean> => {
  const root = await realpath(worktree);
  const ancestor = await realpath(await existingAncestor(dirname(target)));
  const out = relative(root, ancestor);
  if (out.startsWith('..') || isAbsolute(out)) {
    return false;
  }
  // A symlink as the file itself would be followed by the write.
  const leaf = await lstat(target).catch(() => null);

  return leaf === null || !leaf.isSymbolicLink();
};

/**
 * Whether `path` (relative to the worktree) leaves it or enters the git folder: a `..` on the way, an
 * absolute path, `.git`, or a symlink, on the path or as the file itself, that points outside.
 * A file that no longer exists is judged by the closest folder that does.
 */
export const breaksFloor = async (worktree: string, path: string): Promise<boolean> => {
  const parts = path.split(/[\\/]/);
  if (isAbsolute(path) || parts.includes('..') || parts[0] === '.git') {
    return true;
  }
  const root = await realpath(worktree);
  const target = join(worktree, path);
  const leaf = await lstat(target).catch(() => null);
  const real = await realpath(
    leaf === null ? await existingAncestor(dirname(target)) : target,
  ).catch(() => null);
  if (real === null) {
    // A symlink that points nowhere: where it points is not the repository either.
    return true;
  }
  const out = relative(root, real);

  return out.startsWith('..') || isAbsolute(out) || out.split(sep)[0] === '.git';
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

  const top = await ctx.exec(
    'git',
    [
      'rev-parse',
      '--show-toplevel',
    ],
    {
      cwd: worktree,
    },
  );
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
    await ctx.exec(
      'git',
      [
        'merge',
        '--abort',
      ],
      {
        cwd: worktree,
      },
    );
  }
  ctx.log('cleaning what an interrupted job left in the worktree');
  await git(ctx.exec, worktree, 'reset', '--hard');
  await git(ctx.exec, worktree, 'clean', '-fd');

  return true;
};
