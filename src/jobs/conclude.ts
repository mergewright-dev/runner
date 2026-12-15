import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CommandError } from '../tools/exec.js';
import { changedFiles, git, gitSucceeds } from '../tools/git.js';
import type { SyncPayload } from './schemas.js';
import { failure, type JobContext, type JobOutcome } from './types.js';

const MAX_COMMITS = 50;
const MAX_REJECTION_CHARS = 4_000;

const lines = (text: string): string[] => (text === '' ? [] : text.split('\n'));

/** A conflict marker: the opening and closing lines of a hunk, or the separator alone on its line. */
export const hasConflictMarker = (content: string): boolean =>
  content
    .split('\n')
    .some(
      (line) =>
        line.startsWith('<<<<<<< ') || line.startsWith('>>>>>>> ') || line.trimEnd() === '=======',
    );

/** The files among `paths` that still hold a conflict marker. */
const withMarkers = async (worktree: string, paths: string[]): Promise<string[]> => {
  const found: string[] = [];
  for (const path of paths) {
    const content = await readFile(join(worktree, path), 'utf8').catch(() => '');
    if (hasConflictMarker(content)) {
      found.push(path);
    }
  }

  return found;
};

/**
 * Closes a merge the agent resolved, without deciding anything: it refuses leftover markers, commits the
 * merge and returns what the branch changed against the base branch. Run again after the merge is
 * committed, it amends the commit with what changed in the worktree since.
 */
export const concludeMerge = async (
  payload: SyncPayload,
  ctx: JobContext,
  worktree: string,
): Promise<JobOutcome> => {
  const base = `origin/${payload.base_branch}`;

  try {
    const merging = await gitSucceeds(
      ctx.exec,
      worktree,
      'rev-parse',
      '--verify',
      '--quiet',
      'MERGE_HEAD',
    );

    if (merging) {
      const conflicted = lines(
        await git(ctx.exec, worktree, 'diff', '--name-only', '--diff-filter=U'),
      );
      const left = await withMarkers(worktree, conflicted);
      if (left.length > 0) {
        ctx.log(`conflict markers left in ${left.join(', ')}; merge kept open`);

        return { ok: true, output: { status: 'unresolved', files: left } };
      }

      // Auto-merged files are staged and match the worktree; what the agent edited outside the
      // conflict shows up as unstaged (second column) or untracked.
      const touched = lines(await git(ctx.exec, worktree, 'status', '--porcelain'))
        .filter((line) => line.startsWith('??') || line[1] !== ' ')
        .map((line) => line.slice(3))
        .filter((path) => !conflicted.includes(path));
      if (touched.length > 0) {
        ctx.log(`files without conflict were changed: ${touched.join(', ')}; merge kept open`);

        return { ok: true, output: { status: 'unresolved', files: [], touched } };
      }

      await git(ctx.exec, worktree, 'add', '--', ...conflicted);
      const commit = await ctx.exec('git', ['commit', '--no-edit'], { cwd: worktree });
      if (commit.exitCode !== 0) {
        ctx.log(`merge commit refused: ${commit.output}`);

        return failure('commit_rejected', { message: commit.output.slice(-MAX_REJECTION_CHARS) });
      }
    } else {
      const status = lines(await git(ctx.exec, worktree, 'status', '--porcelain'));
      if (status.length > 0) {
        const touched = status.map((line) => line.slice(3));
        const left = await withMarkers(worktree, touched);
        if (left.length > 0) {
          return { ok: true, output: { status: 'unresolved', files: left } };
        }

        await git(ctx.exec, worktree, 'add', '--all');
        const amend = await ctx.exec('git', ['commit', '--amend', '--no-edit'], { cwd: worktree });
        if (amend.exitCode !== 0) {
          return failure('commit_rejected', { message: amend.output.slice(-MAX_REJECTION_CHARS) });
        }
      }
    }

    const baseSha = await git(ctx.exec, worktree, 'rev-parse', base);
    const parents =
      lines(await git(ctx.exec, worktree, 'rev-list', '--parents', '-n', '1', 'HEAD'))[0]?.split(
        ' ',
      ) ?? [];
    const branchHead = parents[1] ?? '';
    const commits =
      parents.length > 2
        ? lines(
            await git(
              ctx.exec,
              worktree,
              'log',
              `--max-count=${MAX_COMMITS}`,
              '--format=%h %s',
              `${parents[1]}..${parents[2]}`,
            ),
          )
        : [];

    return {
      ok: true,
      output: {
        status: 'merged',
        resolved: true,
        head_sha: await git(ctx.exec, worktree, 'rev-parse', 'HEAD'),
        base_sha: baseSha,
        branch_head: branchHead,
        commits,
      },
      files_changed: await changedFiles(ctx.exec, worktree, baseSha),
      diff: await git(ctx.exec, worktree, 'diff', baseSha),
    };
  } catch (error) {
    if (error instanceof CommandError) {
      ctx.log(error.message);

      return failure('host_error');
    }
    throw error;
  }
};
