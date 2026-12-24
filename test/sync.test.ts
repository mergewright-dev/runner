import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { matchesGlob } from '../src/jobs/conclude.js';
import { executeJob } from '../src/jobs/execute.js';
import type { RunClaude } from '../src/tools/claude.js';
import {
  configureIdentity,
  createContext,
  createOrigin,
  gitIn,
  originUrl,
  tempDir,
} from './helpers.js';

type Context = Awaited<ReturnType<typeof createContext>>;

const job = (type: string, payload: object) => ({
  id: 1,
  type,
  step: type,
  payload,
});

/** Writes a file of the repository, creating its folder. */
const put = async (root: string, file: string, content: string) => {
  await mkdir(dirname(join(root, file)), {
    recursive: true,
  });
  await writeFile(join(root, file), content);
};

const setup = async () => {
  const ctx = await createContext();
  const origin = await createOrigin();
  await executeJob(
    job('prepare', {
      execution_id: 7,
      repo_url: originUrl(origin),
      base_branch: 'main',
      branch: 'mergewright/task-1',
    }),
    ctx,
  );
  const worktree = ctx.paths.worktree(7);
  await configureIdentity(worktree);

  return {
    ctx,
    origin,
    worktree,
  };
};

/** Commits a file on the base branch of the origin, as another pull request merging would. */
const landOnMain = async (origin: string, file: string, content: string) => {
  const clone = join(await tempDir('mergewright-main-'), 'clone');
  await gitIn(await tempDir(), 'clone', origin, clone);
  await configureIdentity(clone);
  await put(clone, file, content);
  await gitIn(clone, 'add', '.');
  await gitIn(clone, 'commit', '-m', `main changes ${file}`);
  await gitIn(clone, 'push', 'origin', 'main');

  return gitIn(clone, 'rev-parse', 'HEAD');
};

const commitOnBranch = async (worktree: string, file: string, content: string) => {
  await put(worktree, file, content);
  await gitIn(worktree, 'add', '.');
  await gitIn(worktree, 'commit', '-m', `branch changes ${file}`);
};

const runSync = (ctx: Awaited<ReturnType<typeof createContext>>) =>
  executeJob(
    job('sync', {
      execution_id: 7,
      base_branch: 'main',
    }),
    ctx,
  );

describe('sync', () => {
  it('reports up_to_date when the branch already has the base branch', async () => {
    const { ctx, worktree } = await setup();
    await commitOnBranch(worktree, 'a.txt', 'a\n');

    const outcome = await runSync(ctx);

    expect(outcome.ok).toBe(true);
    expect(outcome.output).toMatchObject({
      status: 'up_to_date',
    });
    expect(outcome.diff).toBeUndefined();
  });

  it('merges the base branch and keeps what came from it out of the changed files', async () => {
    const { ctx, origin, worktree } = await setup();
    await commitOnBranch(worktree, 'a.txt', 'a\n');
    const newBase = await landOnMain(origin, 'from-main.txt', 'main\n');

    const outcome = await runSync(ctx);

    expect(outcome.ok).toBe(true);
    expect(outcome.output).toMatchObject({
      status: 'merged',
      base_sha: newBase,
    });
    expect(outcome.output?.commits).toEqual([
      expect.stringContaining('main changes from-main.txt'),
    ]);
    expect(await gitIn(worktree, 'rev-parse', 'HEAD')).toBe(outcome.output?.head_sha);
    expect(await gitIn(worktree, 'rev-list', '--merges', '--count', 'HEAD')).toBe('1');
    expect(await gitIn(worktree, 'status', '--porcelain')).toBe('');
    expect(outcome.files_changed).toEqual([
      'a.txt',
    ]);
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
      files: [
        'README.md',
      ],
      branch_head: headBefore,
    });
    expect(await gitIn(worktree, 'status', '--porcelain')).toBe('');
    expect(await gitIn(worktree, 'rev-parse', 'HEAD')).toBe(headBefore);
    const mergeHead = await ctx.exec(
      'git',
      [
        'rev-parse',
        '--verify',
        '--quiet',
        'MERGE_HEAD',
      ],
      {
        cwd: worktree,
      },
    );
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
      executeJob(
        job('sync', {
          execution_id: 7,
          base_branch: 'main',
          mode,
        }),
        ctx,
      );
    const mergeHead = async (ctx: Awaited<ReturnType<typeof createContext>>, worktree: string) =>
      (
        await ctx.exec(
          'git',
          [
            'rev-parse',
            '--verify',
            '--quiet',
            'MERGE_HEAD',
          ],
          {
            cwd: worktree,
          },
        )
      ).exitCode === 0;

    it('keeps the merge open with the markers and lists the files and hunks', async () => {
      const { ctx, worktree } = await conflicting();

      const outcome = await runMode(ctx, 'keep_conflicts');

      expect(outcome.output).toMatchObject({
        status: 'conflict',
        merge_in_progress: true,
        files: [
          'README.md',
        ],
        conflicts: [
          {
            path: 'README.md',
            hunks: [
              expect.stringContaining('<<<<<<< HEAD'),
            ],
          },
        ],
      });
      expect(await mergeHead(ctx, worktree)).toBe(true);
    });

    it('aborts the merge an interrupted job left open and merges again', async () => {
      const { ctx, worktree } = await conflicting();
      const first = await runMode(ctx, 'keep_conflicts');
      await writeFile(join(worktree, 'README.md'), '# half resolved\n');

      const second = await runMode(ctx, 'keep_conflicts');

      expect(second.output).toMatchObject({
        status: 'conflict',
        merge_in_progress: true,
        files: first.output?.files,
        conflicts: [
          {
            path: 'README.md',
            hunks: [
              expect.stringContaining('<<<<<<< HEAD'),
            ],
          },
        ],
      });
      expect(await mergeHead(ctx, worktree)).toBe(true);
      expect(ctx.lines).toContain('merge left open by an interrupted job; aborting it');
    });

    it('concludes a resolved merge with two parents and only what the branch changed', async () => {
      const { ctx, worktree } = await conflicting();
      await runMode(ctx, 'keep_conflicts');
      await writeFile(join(worktree, 'README.md'), '# branch\n# main\n');

      const outcome = await runMode(ctx, 'conclude');

      expect(outcome.ok).toBe(true);
      expect(outcome.output).toMatchObject({
        status: 'merged',
        resolved: true,
      });
      expect(outcome.output?.head_sha).toBe(await gitIn(worktree, 'rev-parse', 'HEAD'));
      expect(await gitIn(worktree, 'rev-list', '--merges', '--count', 'HEAD')).toBe('1');
      expect(await gitIn(worktree, 'status', '--porcelain')).toBe('');
      expect(outcome.files_changed).toEqual([
        'README.md',
      ]);
      expect(outcome.diff).toContain('# branch');
    });

    it('refuses leftover markers and keeps the merge open', async () => {
      const { ctx, worktree } = await conflicting();
      await runMode(ctx, 'keep_conflicts');

      const outcome = await runMode(ctx, 'conclude');

      expect(outcome).toMatchObject({
        ok: true,
        output: {
          status: 'unresolved',
          files: [
            'README.md',
          ],
        },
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
        output: {
          status: 'unresolved',
          files: [],
          touched: [
            'stray.txt',
          ],
        },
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

      expect(second.output).toMatchObject({
        status: 'merged',
      });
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

    describe('after the agent job, with the lists of the backend', () => {
      /** Runs the real agent job with a Claude that only edits files, as the pipeline does. */
      const runAgent = (ctx: Context, edit: (cwd: string) => Promise<void>) => {
        const runClaude: RunClaude = async (request) => {
          await edit(request.cwd);

          return {
            status: 'completed',
            text: '{"summary": "resolved", "files": []}',
            tokens: {
              in: 1,
              cacheWrite: 0,
              cacheRead: 0,
              out: 1,
            },
          };
        };
        const payload = {
          execution_id: 7,
          prompt: 'resolve',
          tools: [
            'Edit',
          ],
          max_tokens: 1000,
        };

        return executeJob(job('agent', payload), {
          ...ctx,
          runClaude,
        });
      };
      const conclude = (ctx: Context, lists: object = {}) => {
        const payload = {
          execution_id: 7,
          base_branch: 'main',
          mode: 'conclude',
          ...lists,
        };

        return executeJob(job('sync', payload), ctx);
      };

      it('does not count a file in conflict as touched; a new file needs allowed', async () => {
        const { ctx, worktree } = await conflicting();
        await runMode(ctx, 'keep_conflicts');

        const agent = await runAgent(ctx, async (cwd) => {
          await put(cwd, 'README.md', '# branch\n# main\n');
          await put(cwd, 'new.txt', 'new\n');
        });

        expect(agent.ok).toBe(true);
        expect(await gitIn(worktree, 'diff', '--name-only', '--diff-filter=U')).toBe('README.md');

        const refused = await conclude(ctx, {
          conflicted: [
            'README.md',
          ],
        });

        expect(refused.output).toEqual({
          status: 'unresolved',
          files: [],
          touched: [
            'new.txt',
          ],
        });
        expect(await mergeHead(ctx, worktree)).toBe(true);

        const merged = await conclude(ctx, {
          conflicted: [
            'README.md',
          ],
          allowed: [
            '*.txt',
          ],
        });

        expect(merged.output).toMatchObject({
          status: 'merged',
          resolved: true,
        });
        expect(await gitIn(worktree, 'rev-list', '--merges', '--count', 'HEAD')).toBe('1');
        expect(await gitIn(worktree, 'status', '--porcelain')).toBe('');
        expect(await gitIn(worktree, 'ls-files', 'new.txt')).toBe('new.txt');
        expect(merged.files_changed).toEqual([
          'README.md',
          'new.txt',
        ]);
        expect(merged.diff).toContain('+new');
      });

      it('finds a marker left in a file in conflict after the agent job', async () => {
        const { ctx, worktree } = await conflicting();
        await runMode(ctx, 'keep_conflicts');
        await runAgent(ctx, (cwd) => put(cwd, 'new.txt', 'new\n'));

        const outcome = await conclude(ctx, {
          conflicted: [
            'README.md',
          ],
          allowed: [
            '*.txt',
          ],
        });

        expect(outcome.output).toEqual({
          status: 'unresolved',
          files: [
            'README.md',
          ],
        });
        expect(await mergeHead(ctx, worktree)).toBe(true);
      });

      it('refuses a marker in an accepted file', async () => {
        const { ctx, worktree } = await conflicting();
        await runMode(ctx, 'keep_conflicts');
        await runAgent(ctx, async (cwd) => {
          await put(cwd, 'README.md', '# both\n');
          await put(cwd, 'new.txt', '<<<<<<< HEAD\nnew\n');
        });

        const outcome = await conclude(ctx, {
          conflicted: [
            'README.md',
          ],
          allowed: [
            '*.txt',
          ],
        });

        expect(outcome.output).toEqual({
          status: 'unresolved',
          files: [
            'new.txt',
          ],
        });
        expect(await mergeHead(ctx, worktree)).toBe(true);
      });

      it('refuses a file outside the allowed paths', async () => {
        const { ctx, worktree } = await conflicting();
        await runMode(ctx, 'keep_conflicts');
        await runAgent(ctx, async (cwd) => {
          await put(cwd, 'README.md', '# both\n');
          await put(cwd, 'docs/a.md', 'a\n');
          await put(cwd, 'stray.txt', 'new\n');
        });

        const outcome = await conclude(ctx, {
          conflicted: [
            'README.md',
          ],
          allowed: [
            'docs/**',
          ],
        });

        expect(outcome.output).toEqual({
          status: 'unresolved',
          files: [],
          touched: [
            'stray.txt',
          ],
        });
        expect(await mergeHead(ctx, worktree)).toBe(true);
      });

      describe('numbering a lesson again', () => {
        const index = 'lessons/README.md';
        const lists = {
          conflicted: [
            index,
          ],
          allowed: [
            'lessons/**',
          ],
          renames: [
            {
              from: 'lessons/0001-b.md',
              to: 'lessons/0002-b.md',
            },
          ],
        };
        const sameNumber = async () => {
          const fixture = await setup();
          await commitOnBranch(fixture.worktree, 'lessons/0001-b.md', 'lesson b\n');
          await commitOnBranch(fixture.worktree, index, '| 0001 | b |\n');
          await landOnMain(fixture.origin, 'lessons/0001-a.md', 'lesson a\n');
          await landOnMain(fixture.origin, index, '| 0001 | a |\n');
          await runMode(fixture.ctx, 'keep_conflicts');

          return fixture;
        };
        const lessons = [
          'lessons/0001-a.md',
          'lessons/0002-b.md',
          index,
        ];

        it('accepts the new lesson file and removes the old one', async () => {
          const { ctx, worktree } = await sameNumber();
          await runAgent(ctx, async (cwd) => {
            await put(cwd, index, '| 0001 | a |\n| 0002 | b |\n');
            await put(cwd, 'lessons/0002-b.md', 'lesson b, number 2\n');
          });

          const outcome = await conclude(ctx, lists);
          const content = await readFile(join(worktree, 'lessons/0002-b.md'), 'utf8');

          expect(outcome.output).toMatchObject({
            status: 'merged',
            resolved: true,
          });
          expect((await gitIn(worktree, 'ls-files', 'lessons')).split('\n')).toEqual(lessons);
          expect(await gitIn(worktree, 'status', '--porcelain')).toBe('');
          expect(content).toBe('lesson b, number 2\n');
          expect(outcome.files_changed).toEqual([
            'lessons/0002-b.md',
            index,
          ]);
        });

        it('moves the old lesson file when the agent did not create the new one', async () => {
          const { ctx, worktree } = await sameNumber();
          await runAgent(ctx, (cwd) => put(cwd, index, '| 0001 | a |\n| 0002 | b |\n'));

          const outcome = await conclude(ctx, lists);
          const content = await readFile(join(worktree, 'lessons/0002-b.md'), 'utf8');

          expect(outcome.output).toMatchObject({
            status: 'merged',
          });
          expect((await gitIn(worktree, 'ls-files', 'lessons')).split('\n')).toEqual(lessons);
          expect(content).toBe('lesson b\n');
          expect(await gitIn(worktree, 'status', '--porcelain')).toBe('');
        });

        it('does not apply a rename outside the allowed paths', async () => {
          const { ctx, worktree } = await sameNumber();
          await runAgent(ctx, (cwd) => put(cwd, index, '| 0001 | a |\n| 0002 | b |\n'));

          const outcome = await conclude(ctx, {
            ...lists,
            renames: [
              {
                from: 'lessons/0001-b.md',
                to: 'other/0002-b.md',
              },
            ],
          });

          expect(outcome.output).toMatchObject({
            status: 'merged',
          });
          expect(existsSync(join(worktree, 'lessons/0001-b.md'))).toBe(true);
          expect(existsSync(join(worktree, 'other/0002-b.md'))).toBe(false);
        });

        it('does not rename through a symlink that leaves the worktree', async () => {
          const { ctx, worktree } = await sameNumber();
          await runAgent(ctx, (cwd) => put(cwd, index, '| 0001 | a |\n| 0002 | b |\n'));
          const outside = await tempDir('mergewright-outside-');
          await writeFile(join(outside, 'old.md'), 'not yours\n');
          await symlink(outside, join(worktree, 'lessons/sub'));

          await conclude(ctx, {
            ...lists,
            renames: [
              {
                from: 'lessons/0001-b.md',
                to: 'lessons/sub/0002-b.md',
              },
              {
                from: 'lessons/sub/old.md',
                to: 'lessons/0003.md',
              },
            ],
          });

          expect(await readdir(outside)).toEqual([
            'old.md',
          ]);
          expect(await readFile(join(outside, 'old.md'), 'utf8')).toBe('not yours\n');
          expect(existsSync(join(worktree, 'lessons/0001-b.md'))).toBe(true);
          expect(ctx.lines.join('\n')).toContain('resolves outside the worktree');
        });

        it('refuses the new lesson file when the lists do not come', async () => {
          const { ctx, worktree } = await sameNumber();
          await runAgent(ctx, async (cwd) => {
            await put(cwd, index, '| 0001 | a |\n| 0002 | b |\n');
            await put(cwd, 'lessons/0002-b.md', 'lesson b\n');
          });

          const outcome = await conclude(ctx);

          expect(outcome.output).toEqual({
            status: 'unresolved',
            files: [],
            touched: [
              'lessons/0002-b.md',
            ],
          });
          expect(await mergeHead(ctx, worktree)).toBe(true);
        });
      });
    });
  });

  describe('matchesGlob', () => {
    it.each([
      {
        glob: 'lessons/**',
        path: 'lessons/0001-a.md',
        expected: true,
      },
      {
        glob: 'lessons/**',
        path: 'lessons/deep/0001-a.md',
        expected: true,
      },
      {
        glob: 'lessons/**',
        path: 'lessons',
        expected: false,
      },
      {
        glob: 'lessons/**',
        path: 'other/lessons/0001-a.md',
        expected: false,
      },
      {
        glob: 'lessons/*.md',
        path: 'lessons/0001-a.md',
        expected: true,
      },
      {
        glob: 'lessons/*.md',
        path: 'lessons/deep/0001-a.md',
        expected: false,
      },
      {
        glob: '**/*.md',
        path: 'README.md',
        expected: true,
      },
      {
        glob: '**/*.md',
        path: 'docs/deep/README.md',
        expected: true,
      },
      {
        glob: 'src/?.ts',
        path: 'src/a.ts',
        expected: true,
      },
      {
        glob: 'src/?.ts',
        path: 'src/ab.ts',
        expected: false,
      },
      {
        glob: 'a.txt',
        path: 'aXtxt',
        expected: false,
      },
      {
        glob: 'a+(b).txt',
        path: 'a+(b).txt',
        expected: true,
      },
      ...[
        'src/x.ts',
        'packages/a/src/x.ts',
        'packages/a/b/lib/y.php',
        'app/X.php',
      ].map((path) => ({
        glob: '**/src/**',
        path,
        expected: path.includes('src/'),
      })),
      ...[
        '**/src/**',
        '**/app/**',
        '**/lib/**',
      ].flatMap((glob) =>
        [
          '.github/x.yml',
          'package.json',
          'composer.lock',
          '.env',
          '.git/config',
        ].map((path) => ({
          glob,
          path,
          expected: false,
        })),
      ),
    ])('matches $glob against $path: $expected', ({ glob, path, expected }) => {
      expect(matchesGlob(glob, path)).toBe(expected);
    });

    it('answers a hostile glob in linear time', () => {
      const glob = `${'**/'.repeat(40)}*.md`;
      const path = `${'a/'.repeat(300)}file.txt`;
      const started = Date.now();

      expect(matchesGlob(glob, path)).toBe(false);
      expect(matchesGlob(glob, `${'a/'.repeat(300)}file.md`)).toBe(true);
      expect(matchesGlob(`${'*'.repeat(60)}x`, 'a'.repeat(2_000))).toBe(false);
      expect(Date.now() - started).toBeLessThan(1_000);
    });
  });

  it('drops the loose files an interrupted job left before merging', async () => {
    const { ctx, worktree } = await setup();
    await writeFile(join(worktree, 'loose.txt'), 'x');

    const outcome = await runSync(ctx);

    expect(outcome).toMatchObject({
      ok: true,
      output: {
        status: 'up_to_date',
      },
    });
    expect(existsSync(join(worktree, 'loose.txt'))).toBe(false);
    expect(ctx.lines).toContain('cleaning what an interrupted job left in the worktree');
  });
});
