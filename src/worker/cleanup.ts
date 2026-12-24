import { existsSync } from 'node:fs';
import { readdir, rm } from 'node:fs/promises';
import { type RunnerApi, UnauthorizedError } from '../api/client.js';
import type { Paths } from '../config/paths.js';
import type { Exec } from '../tools/exec.js';

/** The most execution ids the backend takes in one request. */
export const MAX_CLEANUP_IDS = 500;

export type CleanupDeps = {
  api: Pick<RunnerApi, 'removableWorktrees'>;
  paths: Pick<Paths, 'worktrees' | 'worktree'>;
  exec: Exec;
  print: (line: string) => void;
};

const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The execution ids that have a worktree folder on this machine, in ascending order. */
const localExecutionIds = async (folder: string): Promise<number[]> => {
  if (!existsSync(folder)) {
    return [];
  }
  const entries = await readdir(folder, {
    withFileTypes: true,
  });

  return entries
    .filter((entry) => entry.isDirectory() && /^[1-9]\d*$/.test(entry.name))
    .map((entry) => Number(entry.name))
    .filter((id) => Number.isSafeInteger(id))
    .sort((a, b) => a - b);
};

/** Removes the worktree through its clone; a folder git no longer knows is just deleted. */
const removeWorktree = async (exec: Exec, worktree: string): Promise<void> => {
  const findClone = [
    'rev-parse',
    '--path-format=absolute',
    '--git-common-dir',
  ];
  const commonDir = await exec('git', findClone, {
    cwd: worktree,
  });
  if (commonDir.exitCode === 0) {
    const removed = await exec(
      'git',
      [
        'worktree',
        'remove',
        '--force',
        worktree,
      ],
      {
        cwd: commonDir.output.trim(),
      },
    );
    if (removed.exitCode === 0) {
      return;
    }
  }
  await rm(worktree, {
    recursive: true,
    force: true,
  });
};

/**
 * Deletes the worktrees the backend says are no longer needed. It runs before the loop, while no job is running.
 * Only a 401 gets out: any other failure is printed and the runner goes on to the loop.
 */
export const cleanWorktrees = async ({ api, paths, exec, print }: CleanupDeps): Promise<void> => {
  try {
    const ids = await localExecutionIds(paths.worktrees);
    if (ids.length === 0) {
      return;
    }

    let removed = 0;
    for (let start = 0; start < ids.length; start += MAX_CLEANUP_IDS) {
      const sent = ids.slice(start, start + MAX_CLEANUP_IDS);
      const answered = new Set(await api.removableWorktrees(sent));

      for (const id of sent.filter((candidate) => answered.has(candidate))) {
        try {
          await removeWorktree(exec, paths.worktree(id));
          removed++;
          print(`removed the worktree of execution ${id}`);
        } catch (error) {
          print(`could not remove the worktree of execution ${id}: ${reason(error)}`);
        }
      }
    }
    print(`worktree cleanup removed ${removed} of ${ids.length} worktrees`);
  } catch (error) {
    if (error instanceof UnauthorizedError) {
      throw error;
    }
    print(`worktree cleanup skipped: ${reason(error)}`);
  }
};
