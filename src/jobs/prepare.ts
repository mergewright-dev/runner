import { existsSync } from 'node:fs';
import { mkdir, realpath, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { git, gitRemote, gitSucceeds } from '../tools/git.js';
import type { PreparePayload } from './schemas.js';
import type { JobContext, JobOutcome } from './types.js';
import { cleanInterrupted } from './worktree.js';

export const prepare = async (payload: PreparePayload, ctx: JobContext): Promise<JobOutcome> => {
  const repo = ctx.paths.repo(payload.repo_url);
  const worktree = ctx.paths.worktree(payload.execution_id);

  const warnings: string[] = [];

  if (existsSync(repo) && !(await isRepository(ctx, repo))) {
    ctx.log(`${repo} is not a valid repository (an interrupted clone?); cloning again`);
    await rm(repo, {
      recursive: true,
      force: true,
    });
    // Its worktrees pointed into the folder that is gone.
    await rm(worktree, {
      recursive: true,
      force: true,
    });
  }

  if (existsSync(repo)) {
    ctx.log(`fetching ${payload.repo_url}`);
    await gitRemote(ctx.exec, repo, ctx.signal, 'fetch', '--prune', '--', 'origin');
  } else {
    ctx.log(`cloning ${payload.repo_url}`);
    await mkdir(dirname(repo), {
      recursive: true,
    });
    // Into a folder of its own and renamed at the end: a clone that stops halfway never takes the place of the repository.
    const partial = `${repo}.cloning`;
    await rm(partial, {
      recursive: true,
      force: true,
    });
    await gitRemote(
      ctx.exec,
      dirname(repo),
      ctx.signal,
      'clone',
      '--no-checkout',
      '--',
      payload.repo_url,
      partial,
    );
    await rename(partial, repo);
  }

  if (
    existsSync(worktree) &&
    (await git(ctx.exec, worktree, 'rev-parse', '--abbrev-ref', 'HEAD')) !== payload.branch
  ) {
    ctx.log(`worktree is on another branch; recreating it on ${payload.branch}`);
    await rm(worktree, {
      recursive: true,
      force: true,
    });
  }

  if (existsSync(worktree)) {
    await cleanInterrupted(payload.execution_id, ctx);
  }

  if (!existsSync(worktree)) {
    await git(ctx.exec, repo, 'worktree', 'prune');
    const kept = await keepUnpublished(ctx, repo, payload);
    if (kept !== null) {
      warnings.push(kept);
    }
    for (const stale of await worktreesOn(ctx, repo, payload.branch)) {
      ctx.log(`removing the worktree of an earlier execution at ${stale}`);
      await git(ctx.exec, repo, 'worktree', 'remove', '--force', stale);
    }
    const remoteBranch = `origin/${payload.branch}`;
    const start = (await gitSucceeds(
      ctx.exec,
      repo,
      'rev-parse',
      '--verify',
      '--quiet',
      remoteBranch,
    ))
      ? remoteBranch
      : `origin/${payload.base_branch}`;
    ctx.log(`creating worktree on ${payload.branch} from ${start}`);
    await mkdir(dirname(worktree), {
      recursive: true,
    });
    await git(ctx.exec, repo, 'worktree', 'add', '-B', payload.branch, '--', worktree, start);
  }

  return {
    ok: true,
    output: {
      worktree,
      head_sha: await git(ctx.exec, worktree, 'rev-parse', 'HEAD'),
      ...(warnings.length > 0
        ? {
            warnings,
          }
        : {}),
    },
  };
};

/** Whether `repo` is the root of a git repository of its own, and not a half-made folder inside another one. */
const isRepository = async (ctx: JobContext, repo: string): Promise<boolean> => {
  const top = await ctx.exec(
    'git',
    [
      'rev-parse',
      '--show-toplevel',
    ],
    {
      cwd: repo,
    },
  );
  if (top.exitCode !== 0) {
    return false;
  }
  const real = (path: string) => realpath(path).catch(() => null);

  return (await real(top.output.trim())) === (await real(repo));
};

/**
 * Commits of the local branch that no remote has: the start of the worktree resets the branch and
 * would lose them. They are kept under `refs/mergewright/backup/`, and the job says so.
 */
const keepUnpublished = async (
  ctx: JobContext,
  repo: string,
  payload: PreparePayload,
): Promise<string | null> => {
  const local = `refs/heads/${payload.branch}`;
  if (!(await gitSucceeds(ctx.exec, repo, 'rev-parse', '--verify', '--quiet', local))) {
    return null;
  }
  const remote = `origin/${payload.branch}`;
  const published = (await gitSucceeds(ctx.exec, repo, 'rev-parse', '--verify', '--quiet', remote))
    ? remote
    : `origin/${payload.base_branch}`;
  const ahead = Number(await git(ctx.exec, repo, 'rev-list', '--count', `${published}..${local}`));
  if (!(ahead > 0)) {
    return null;
  }

  const backup = `refs/mergewright/backup/${payload.branch}/${new Date().toISOString().replace(/[:.]/g, '-')}`;
  await git(ctx.exec, repo, 'update-ref', backup, local);
  const message = `${ahead} unpublished commit(s) of ${payload.branch} were replaced; the old tip is kept at ${backup}`;
  ctx.log(message);

  return message;
};

/** The worktrees of the repository that have `branch` checked out. */
const worktreesOn = async (ctx: JobContext, repo: string, branch: string): Promise<string[]> => {
  const blocks = (await git(ctx.exec, repo, 'worktree', 'list', '--porcelain')).split('\n\n');

  return blocks
    .filter((block) => block.split('\n').includes(`branch refs/heads/${branch}`))
    .map((block) => (block.split('\n')[0] ?? '').replace(/^worktree /, ''));
};
