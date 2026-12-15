import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { executeJob } from '../src/jobs/execute.js';
import { configureIdentity, createContext, createOrigin, gitIn, tempDir } from './helpers.js';

const job = (type: string, payload: object) => ({ id: 1, type, step: type, payload });

const setup = async () => {
  const ctx = await createContext();
  const origin = await createOrigin();
  await executeJob(
    job('prepare', {
      execution_id: 7,
      repo_url: origin,
      base_branch: 'main',
      branch: 'mergewright/task-1',
    }),
    ctx,
  );
  const worktree = ctx.paths.worktree(7);
  await configureIdentity(worktree);

  return { ctx, origin, worktree };
};

/** Commits a file on the base branch of the origin, as another pull request merging would. */
const landOnMain = async (origin: string, file: string, content: string) => {
  const clone = join(await tempDir('mergewright-main-'), 'clone');
  await gitIn(await tempDir(), 'clone', origin, clone);
  await configureIdentity(clone);
  await writeFile(join(clone, file), content);
  await gitIn(clone, 'add', '.');
  await gitIn(clone, 'commit', '-m', `main changes ${file}`);
  await gitIn(clone, 'push', 'origin', 'main');

  return gitIn(clone, 'rev-parse', 'HEAD');
};

const commitOnBranch = async (worktree: string, file: string, content: string) => {
  await writeFile(join(worktree, file), content);
  await gitIn(worktree, 'add', '.');
  await gitIn(worktree, 'commit', '-m', `branch changes ${file}`);
};

const runSync = (ctx: Awaited<ReturnType<typeof createContext>>) =>
  executeJob(job('sync', { execution_id: 7, base_branch: 'main' }), ctx);

describe('sync', () => {
  it('reports up_to_date when the branch already has the base branch', async () => {
    const { ctx, worktree } = await setup();
    await commitOnBranch(worktree, 'a.txt', 'a\n');

    const outcome = await runSync(ctx);

    expect(outcome.ok).toBe(true);
    expect(outcome.output).toMatchObject({ status: 'up_to_date' });
    expect(outcome.diff).toBeUndefined();
  });

  it('merges the base branch and keeps what came from it out of the changed files', async () => {
    const { ctx, origin, worktree } = await setup();
    await commitOnBranch(worktree, 'a.txt', 'a\n');
    const newBase = await landOnMain(origin, 'from-main.txt', 'main\n');

    const outcome = await runSync(ctx);

    expect(outcome.ok).toBe(true);
    expect(outcome.output).toMatchObject({ status: 'merged', base_sha: newBase });
    expect(outcome.output?.commits).toEqual([
      expect.stringContaining('main changes from-main.txt'),
    ]);
    expect(await gitIn(worktree, 'rev-parse', 'HEAD')).toBe(outcome.output?.head_sha);
    expect(await gitIn(worktree, 'rev-list', '--merges', '--count', 'HEAD')).toBe('1');
    expect(await gitIn(worktree, 'status', '--porcelain')).toBe('');
    expect(outcome.files_changed).toEqual(['a.txt']);
    expect(outcome.diff).toContain('a.txt');
    expect(outcome.diff).not.toContain('from-main.txt');
  });

  it('aborts a conflicting merge, leaves the worktree clean and lists the files', async () => {
    const { ctx, origin, worktree } = await setup();
    await commitOnBranch(worktree, 'README.md', '# branch\n');
    const headBefore = await gitIn(worktree, 'rev-parse', 'HEAD');
    await landOnMain(origin, 'README.md', '# main\n');

    const outcome = await runSync(ctx);

    expect(outcome.ok).toBe(true);
    expect(outcome.output).toMatchObject({
      status: 'conflict',
      files: ['README.md'],
      branch_head: headBefore,
    });
    expect(await gitIn(worktree, 'status', '--porcelain')).toBe('');
    expect(await gitIn(worktree, 'rev-parse', 'HEAD')).toBe(headBefore);
    const mergeHead = await ctx.exec('git', ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'], {
      cwd: worktree,
    });
    expect(mergeHead.exitCode).not.toBe(0);
  });

  it('refuses to merge over uncommitted changes', async () => {
    const { ctx, worktree } = await setup();
    await writeFile(join(worktree, 'loose.txt'), 'x');

    expect(await runSync(ctx)).toMatchObject({ ok: false, error_reason: 'unknown' });
  });
});
