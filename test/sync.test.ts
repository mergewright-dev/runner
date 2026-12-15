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

  describe('resolving a conflict', () => {
    const conflicting = async () => {
      const fixture = await setup();
      await commitOnBranch(fixture.worktree, 'README.md', '# branch\n');
      await landOnMain(fixture.origin, 'README.md', '# main\n');

      return fixture;
    };
    const runMode = (ctx: Awaited<ReturnType<typeof createContext>>, mode: string) =>
      executeJob(job('sync', { execution_id: 7, base_branch: 'main', mode }), ctx);
    const mergeHead = async (ctx: Awaited<ReturnType<typeof createContext>>, worktree: string) =>
      (await ctx.exec('git', ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'], { cwd: worktree }))
        .exitCode === 0;

    it('keeps the merge open with the markers and lists the files and hunks', async () => {
      const { ctx, worktree } = await conflicting();

      const outcome = await runMode(ctx, 'keep_conflicts');

      expect(outcome.output).toMatchObject({
        status: 'conflict',
        merge_in_progress: true,
        files: ['README.md'],
        conflicts: [{ path: 'README.md', hunks: [expect.stringContaining('<<<<<<< HEAD')] }],
      });
      expect(await mergeHead(ctx, worktree)).toBe(true);
    });

    it('concludes a resolved merge with two parents and only what the branch changed', async () => {
      const { ctx, worktree } = await conflicting();
      await runMode(ctx, 'keep_conflicts');
      await writeFile(join(worktree, 'README.md'), '# branch\n# main\n');

      const outcome = await runMode(ctx, 'conclude');

      expect(outcome.ok).toBe(true);
      expect(outcome.output).toMatchObject({ status: 'merged', resolved: true });
      expect(outcome.output?.head_sha).toBe(await gitIn(worktree, 'rev-parse', 'HEAD'));
      expect(await gitIn(worktree, 'rev-list', '--merges', '--count', 'HEAD')).toBe('1');
      expect(await gitIn(worktree, 'status', '--porcelain')).toBe('');
      expect(outcome.files_changed).toEqual(['README.md']);
      expect(outcome.diff).toContain('# branch');
    });

    it('refuses leftover markers and keeps the merge open', async () => {
      const { ctx, worktree } = await conflicting();
      await runMode(ctx, 'keep_conflicts');

      const outcome = await runMode(ctx, 'conclude');

      expect(outcome).toMatchObject({
        ok: true,
        output: { status: 'unresolved', files: ['README.md'] },
      });
      expect(await mergeHead(ctx, worktree)).toBe(true);
    });

    it('refuses a change to a file without conflict and keeps the merge open', async () => {
      const { ctx, worktree } = await conflicting();
      await runMode(ctx, 'keep_conflicts');
      await writeFile(join(worktree, 'README.md'), '# both\n');
      await writeFile(join(worktree, 'stray.txt'), 'new\n');

      const outcome = await runMode(ctx, 'conclude');

      expect(outcome).toMatchObject({
        ok: true,
        output: { status: 'unresolved', files: [], touched: ['stray.txt'] },
      });
      expect(await mergeHead(ctx, worktree)).toBe(true);
    });

    it('amends the merge commit when run again after the merge was committed', async () => {
      const { ctx, worktree } = await conflicting();
      await runMode(ctx, 'keep_conflicts');
      await writeFile(join(worktree, 'README.md'), '# both\n');
      const first = await runMode(ctx, 'conclude');
      await writeFile(join(worktree, 'README.md'), '# both fixed\n');

      const second = await runMode(ctx, 'conclude');

      expect(second.output).toMatchObject({ status: 'merged' });
      expect(second.output?.head_sha).not.toBe(first.output?.head_sha);
      expect(await gitIn(worktree, 'rev-list', '--merges', '--count', 'HEAD')).toBe('1');
      expect(await gitIn(worktree, 'status', '--porcelain')).toBe('');
    });

    it('still aborts the merge by default', async () => {
      const { ctx, worktree } = await conflicting();

      const outcome = await runSync(ctx);

      expect(outcome.output?.merge_in_progress).toBeUndefined();
      expect(await mergeHead(ctx, worktree)).toBe(false);
    });
  });

  it('refuses to merge over uncommitted changes', async () => {
    const { ctx, worktree } = await setup();
    await writeFile(join(worktree, 'loose.txt'), 'x');

    expect(await runSync(ctx)).toMatchObject({ ok: false, error_reason: 'unknown' });
  });
});
