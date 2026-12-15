import { existsSync } from 'node:fs';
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
