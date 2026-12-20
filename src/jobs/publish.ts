import { lstat, mkdir, realpath, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { CommandError, run } from '../tools/exec.js';
import { git, gitSucceeds } from '../tools/git.js';
import type { PublishPayload } from './schemas.js';
import { failure, type JobContext, type JobOutcome } from './types.js';
import { requireWorktree } from './worktree.js';

/** How much of the refused commit's output goes back, from its end, where the hook says why. */
const MAX_REJECTION_CHARS = 4_000;

/** The closest folder of `path` that exists, so a symlink on the way can be resolved before anything is created. */
const existingAncestor = async (path: string): Promise<string> => {
  let current = path;
  while (!(await lstat(current).catch(() => null))) {
    current = dirname(current);
  }

  return current;
};

/** Whether `target`, with every symlink on its way resolved, still lies inside the worktree. */
const staysInside = async (worktree: string, target: string): Promise<boolean> => {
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

export const publish = async (payload: PublishPayload, ctx: JobContext): Promise<JobOutcome> => {
  const worktree = requireWorktree(payload.execution_id, ctx);
  const gh = (...args: string[]) => run(ctx.exec, 'gh', args, { cwd: worktree });

  try {
    for (const [path, content] of Object.entries(payload.files ?? {})) {
      const target = join(worktree, path);
      if (!(await staysInside(worktree, target))) {
        ctx.log(`refusing to write ${path}: it resolves outside the worktree`);

        return failure('invalid_output', { message: `${path} resolves outside the worktree` });
      }
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, content);
      ctx.log(`wrote ${path}`);
    }

    await git(ctx.exec, worktree, 'add', '--all');
    if (!(await gitSucceeds(ctx.exec, worktree, 'diff', '--cached', '--quiet'))) {
      ctx.log('committing changes');
      const message = payload.commit_message ?? payload.title;
      const commit = await ctx.exec('git', ['commit', '--message', message], { cwd: worktree });
      if (commit.exitCode !== 0) {
        ctx.log(`commit refused: ${commit.output}`);

        return failure('commit_rejected', { message: commit.output.slice(-MAX_REJECTION_CHARS) });
      }
    }

    const branch = await git(ctx.exec, worktree, 'rev-parse', '--abbrev-ref', 'HEAD');
    ctx.log(`pushing ${branch}`);
    await git(ctx.exec, worktree, 'push', '--set-upstream', '--', 'origin', branch);

    const existing = await gh(
      'pr',
      'list',
      '--head',
      branch,
      '--state',
      'open',
      '--json',
      'url',
      '--jq',
      '.[0].url // empty',
    );
    let prUrl: string;
    if (existing !== '') {
      prUrl = existing;
      ctx.log(`updating ${prUrl}`);
      await gh('pr', 'edit', prUrl, '--title', payload.title, '--body', payload.body);
    } else {
      ctx.log('opening draft pull request');
      prUrl = await gh(
        'pr',
        'create',
        '--draft',
        '--head',
        branch,
        '--base',
        payload.base_branch,
        '--title',
        payload.title,
        '--body',
        payload.body,
      );
    }

    if (payload.comment) {
      await gh('pr', 'comment', prUrl, '--body', payload.comment);
    }

    return {
      ok: true,
      output: { pr_url: prUrl, head_sha: await git(ctx.exec, worktree, 'rev-parse', 'HEAD') },
    };
  } catch (error) {
    if (error instanceof CommandError) {
      ctx.log(error.message);

      return failure('host_error');
    }
    throw error;
  }
};
