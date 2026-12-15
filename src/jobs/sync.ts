import { CommandError } from '../tools/exec.js';
import { changedFiles, git, gitSucceeds } from '../tools/git.js';
import type { SyncPayload } from './schemas.js';
import { failure, type JobContext, type JobOutcome } from './types.js';
import { requireWorktree } from './worktree.js';

/** How many of the commits that came from the base branch go back to the backend. */
const MAX_COMMITS = 50;

/** How much of the refused merge's output goes back, from its end, where the hook says why. */
const MAX_REJECTION_CHARS = 4_000;

const lines = (text: string): string[] => (text === '' ? [] : text.split('\n'));

/**
 * Merges the base branch into the branch of the worktree. It never decides anything and never pushes:
 * a merge that conflicts is aborted, leaving the worktree clean, and the files in conflict go back.
 */
export const sync = async (payload: SyncPayload, ctx: JobContext): Promise<JobOutcome> => {
  const worktree = requireWorktree(payload.execution_id, ctx);
  const base = `origin/${payload.base_branch}`;

  try {
    if ((await git(ctx.exec, worktree, 'status', '--porcelain')) !== '') {
      ctx.log('the worktree has uncommitted changes; refusing to merge');

      return failure('unknown', { message: 'the worktree has uncommitted changes' });
    }

    ctx.log(`fetching ${base}`);
    await git(ctx.exec, worktree, 'fetch', '--prune', 'origin');

    const baseSha = await git(ctx.exec, worktree, 'rev-parse', base);
    const branchHead = await git(ctx.exec, worktree, 'rev-parse', 'HEAD');

    if (await gitSucceeds(ctx.exec, worktree, 'merge-base', '--is-ancestor', base, 'HEAD')) {
      ctx.log(`the branch already has ${base}`);

      return {
        ok: true,
        output: { status: 'up_to_date', base_sha: baseSha, branch_head: branchHead },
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
    const merge = await ctx.exec('git', ['merge', '--no-edit', base], { cwd: worktree });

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
        diff: await git(ctx.exec, worktree, 'diff', baseSha),
      };
    }

    const files = lines(await git(ctx.exec, worktree, 'diff', '--name-only', '--diff-filter=U'));
    await ctx.exec('git', ['merge', '--abort'], { cwd: worktree });

    if (files.length === 0) {
      ctx.log(`merge refused: ${merge.output}`);

      return failure('commit_rejected', { message: merge.output.slice(-MAX_REJECTION_CHARS) });
    }

    ctx.log(`conflict in ${files.length} file(s); merge aborted`);

    return {
      ok: true,
      output: { status: 'conflict', files, commits, base_sha: baseSha, branch_head: branchHead },
    };
  } catch (error) {
    if (error instanceof CommandError) {
      ctx.log(error.message);

      return failure('host_error');
    }
    throw error;
  }
};
