import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CommandError } from '../tools/exec.js';
import { changedFiles, git, gitDiff, gitRemote, gitSucceeds } from '../tools/git.js';
import { concludeMerge } from './conclude.js';
import type { SyncPayload } from './schemas.js';
import { failure, type JobContext, type JobOutcome } from './types.js';
import { cleanInterrupted, requireWorktree } from './worktree.js';

/** How many of the commits that came from the base branch go back to the backend. */
const MAX_COMMITS = 50;

/** How much of the refused merge's output goes back, from its end, where the hook says why. */
const MAX_REJECTION_CHARS = 4_000;

/** How many lines of context go with each marked hunk, and how much text goes back per file and in all. */
const HUNK_CONTEXT = 3;
const MAX_HUNKS_CHARS = 6_000;
const MAX_TOTAL_HUNKS_CHARS = 30_000;

const lines = (text: string): string[] => (text === '' ? [] : text.split('\n'));

/** The marked stretches of each conflicted file, from `<<<<<<<` to `>>>>>>>` with a little context. */
const hunksOf = async (
  worktree: string,
  files: string[],
): Promise<
  {
    path: string;
    hunks: string[];
  }[]
> => {
  const result: {
    path: string;
    hunks: string[];
  }[] = [];
  let total = 0;
  for (const path of files) {
    const content = (await readFile(join(worktree, path), 'utf8').catch(() => '')).split('\n');
    const hunks: string[] = [];
    let used = 0;
    for (let start = 0; start < content.length; start++) {
      if (!content[start]?.startsWith('<<<<<<< ')) {
        continue;
      }
      let end = start;
      while (end < content.length && !content[end]?.startsWith('>>>>>>> ')) {
        end++;
      }
      const hunk = content
        .slice(Math.max(0, start - HUNK_CONTEXT), end + 1 + HUNK_CONTEXT)
        .join('\n');
      if (used + hunk.length > MAX_HUNKS_CHARS || total + hunk.length > MAX_TOTAL_HUNKS_CHARS) {
        hunks.push('[more hunks cut]');
        break;
      }
      used += hunk.length;
      total += hunk.length;
      hunks.push(hunk);
      start = end;
    }
    result.push({
      path,
      hunks,
    });
  }

  return result;
};

/**
 * Merges the base branch into the branch of the worktree. It never decides anything and never pushes:
 * a merge that conflicts is aborted, leaving the worktree clean, and the files in conflict go back.
 * A merge or loose files left by an interrupted job are dropped first; `conclude` keeps them.
 */
export const sync = async (payload: SyncPayload, ctx: JobContext): Promise<JobOutcome> => {
  const worktree = requireWorktree(payload.execution_id, ctx);
  const base = `origin/${payload.base_branch}`;

  if (payload.mode === 'conclude') {
    return concludeMerge(payload, ctx, worktree);
  }

  try {
    await cleanInterrupted(payload.execution_id, ctx);

    if ((await git(ctx.exec, worktree, 'status', '--porcelain')) !== '') {
      ctx.log('the worktree has uncommitted changes; refusing to merge');

      return failure('unknown', {
        message: 'the worktree has uncommitted changes',
      });
    }

    ctx.log(`fetching ${base}`);
    await gitRemote(ctx.exec, worktree, ctx.signal, 'fetch', '--prune', '--', 'origin');

    const baseSha = await git(ctx.exec, worktree, 'rev-parse', base);
    const branchHead = await git(ctx.exec, worktree, 'rev-parse', 'HEAD');

    if (await gitSucceeds(ctx.exec, worktree, 'merge-base', '--is-ancestor', base, 'HEAD')) {
      ctx.log(`the branch already has ${base}`);

      return {
        ok: true,
        output: {
          status: 'up_to_date',
          base_sha: baseSha,
          branch_head: branchHead,
        },
      };
    }

    const commits = lines(
      await git(
        ctx.exec,
        worktree,
        'log',
        `--max-count=${MAX_COMMITS}`,
        '--format=%h %s',
        `HEAD..${base}`,
      ),
    );

    ctx.log(`merging ${base}`);
    const merge = await ctx.exec(
      'git',
      [
        'merge',
        '--no-edit',
        base,
      ],
      {
        cwd: worktree,
      },
    );

    if (merge.exitCode === 0) {
      return {
        ok: true,
        output: {
          status: 'merged',
          head_sha: await git(ctx.exec, worktree, 'rev-parse', 'HEAD'),
          base_sha: baseSha,
          branch_head: branchHead,
          commits,
        },
        // Against the new tip of the base branch, so only what the branch changed is checked and reviewed.
        files_changed: await changedFiles(ctx.exec, worktree, baseSha),
        diff: await gitDiff(ctx.exec, worktree, baseSha),
      };
    }

    const files = lines(await git(ctx.exec, worktree, 'diff', '--name-only', '--diff-filter=U'));
    const keep = payload.mode === 'keep_conflicts' && files.length > 0;
    const conflicts = keep ? await hunksOf(worktree, files) : [];
    if (!keep) {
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

    if (files.length === 0) {
      ctx.log(`merge refused: ${merge.output}`);

      return failure('commit_rejected', {
        message: merge.output.slice(-MAX_REJECTION_CHARS),
      });
    }

    ctx.log(`conflict in ${files.length} file(s); merge ${keep ? 'kept open' : 'aborted'}`);

    return {
      ok: true,
      output: {
        status: 'conflict',
        files,
        commits,
        base_sha: baseSha,
        branch_head: branchHead,
        ...(keep
          ? {
              merge_in_progress: true,
              conflicts,
            }
          : {}),
      },
    };
  } catch (error) {
    if (error instanceof CommandError) {
      ctx.log(error.message);

      return failure('host_error');
    }
    throw error;
  }
};
