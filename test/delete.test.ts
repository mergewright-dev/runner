import { existsSync } from 'node:fs';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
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

const job = (type: string, payload: object) => ({
  id: 1,
  type,
  step: type,
  payload,
});

const put = async (root: string, file: string, content = `${file}\n`) => {
  await mkdir(dirname(join(root, file)), {
    recursive: true,
  });
  await writeFile(join(root, file), content);
};

/** Ends with the given `delete` list, after writing the given files. */
const answering =
  (paths: unknown, files: string[] = []): RunClaude =>
  async (request) => {
    for (const file of files) {
      await put(request.cwd, file);
    }

    return {
      status: 'completed',
      text: JSON.stringify({
        summary: 's',
        delete: paths,
      }),
      tokens: {
        in: 1,
        cacheWrite: 0,
        cacheRead: 0,
        out: 1,
      },
    };
  };

const tracked = [
  'src/old.ts',
  'src/keep.ts',
  'src/nested/deep.ts',
  'docs/a.md',
  'src/.env.local',
  'src/server.key',
  '.husky/pre-commit',
  'src/.githooks/hook',
];

const setup = async (runClaude: RunClaude) => {
  const ctx = await createContext({
    runClaude,
  });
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
  for (const file of tracked) {
    await put(worktree, file);
  }
  await gitIn(worktree, 'add', '-f', '.');
  await gitIn(worktree, 'commit', '-m', 'files');

  return {
    ctx,
    origin,
    worktree,
  };
};

const run = (
  extra: object = {
    delete_allow: [
      '**',
    ],
  },
  tools = [
    'Read',
    'Edit',
    'Write',
  ],
) =>
  job('agent', {
    execution_id: 7,
    prompt: 'x',
    tools,
    max_tokens: 1000,
    ...extra,
  });

describe('agent delete', () => {
  it('removes the files before the diff and reports them', async () => {
    const { ctx, worktree } = await setup(
      answering(
        [
          'src/old.ts',
          './src/nested/deep.ts',
          'src/gone.ts',
        ],
        [
          'src/new.ts',
        ],
      ),
    );

    const outcome = await executeJob(
      run({
        delete_allow: [
          'src/**',
        ],
      }),
      ctx,
    );

    expect(outcome.ok).toBe(true);
    expect(outcome.deleted).toEqual([
      'src/old.ts',
      'src/nested/deep.ts',
    ]);
    expect(outcome.files_changed).toEqual([
      'src/nested/deep.ts',
      'src/new.ts',
      'src/old.ts',
    ]);
    expect(outcome.diff).toContain('deleted file mode');
    expect(existsSync(join(worktree, 'src/old.ts'))).toBe(false);
    expect(existsSync(join(worktree, 'src/keep.ts'))).toBe(true);
  });

  it.each([
    [
      'outside the list',
      'docs/a.md',
    ],
    [
      'a parent folder',
      '../outside.txt',
    ],
    [
      'a dot segment',
      'src/./old.ts',
    ],
    [
      'an absolute path',
      '/etc/hosts',
    ],
    [
      'a backslash',
      'src\\old.ts',
    ],
    [
      'the git folder',
      '.git',
    ],
    [
      'the git folder in another case',
      'src/.GIT/config',
    ],
    [
      'the husky hooks',
      '.husky/pre-commit',
    ],
    [
      'the hooks of a nested folder',
      'src/.githooks/hook',
    ],
    [
      'an env file',
      'src/.env.local',
    ],
    [
      'a key file',
      'src/server.key',
    ],
    [
      'a folder',
      'src/nested',
    ],
    [
      'another spelling of a folder',
      'src/NESTED/deep.ts',
    ],
  ])('refuses %s and deletes nothing', async (_, path) => {
    const { ctx, worktree } = await setup(
      answering([
        'src/old.ts',
        path,
      ]),
    );

    const outcome = await executeJob(
      run({
        delete_allow: [
          'src/**',
          '.husky/**',
          '.git*',
        ],
      }),
      ctx,
    );

    // A case sensitive file system has no such file, which is simply ignored.
    if (outcome.ok) {
      expect(path).toBe('src/NESTED/deep.ts');
      expect(existsSync(join(worktree, 'src/nested/deep.ts'))).toBe(true);

      return;
    }
    expect(outcome).toMatchObject({
      error_reason: 'scope_violation',
      output: {
        paths: [
          path,
        ],
        delete_refused: true,
      },
    });
    expect(existsSync(join(worktree, 'src/old.ts'))).toBe(true);
  });

  it('refuses symlinks, both as the file and as a folder on the way', async () => {
    const outside = await tempDir();
    await put(outside, 'victim.txt');
    const { ctx, worktree } = await setup(
      answering([
        'src/out/victim.txt',
        'src/in/a.md',
        'src/link.ts',
      ]),
    );
    await symlink(outside, join(worktree, 'src/out'));
    await symlink(join(worktree, 'docs'), join(worktree, 'src/in'));
    await symlink('keep.ts', join(worktree, 'src/link.ts'));

    const outcome = await executeJob(
      run({
        delete_allow: [
          'src/**',
        ],
      }),
      ctx,
    );

    expect(outcome.output?.paths).toEqual([
      'src/out/victim.txt',
      'src/in/a.md',
      'src/link.ts',
    ]);
    expect(existsSync(join(outside, 'victim.txt'))).toBe(true);
    expect(existsSync(join(worktree, 'docs/a.md'))).toBe(true);
  });

  it.each([
    [
      'the job does not allow deleting',
      {},
      [
        'Edit',
      ],
    ],
    [
      'the agent cannot edit',
      {
        delete_allow: [
          '**',
        ],
      },
      [
        'Read',
      ],
    ],
  ])('ignores the list when %s', async (_, extra, tools) => {
    const { ctx, worktree } = await setup(
      answering([
        'src/old.ts',
      ]),
    );

    const outcome = await executeJob(run(extra, tools), ctx);

    expect(outcome.ok).toBe(true);
    expect(outcome.deleted).toBeUndefined();
    expect(existsSync(join(worktree, 'src/old.ts'))).toBe(true);
  });

  it('only deletes files in conflict while a merge is open, and commits the deletion', async () => {
    const { ctx, origin, worktree } = await setup(
      answering([
        'src/keep.ts',
      ]),
    );
    // The branch deletes nothing yet: it edits a file that the base branch deleted.
    await gitIn(worktree, 'push', 'origin', 'HEAD:main');
    await put(worktree, 'src/old.ts', 'edited on the branch\n');
    await gitIn(worktree, 'commit', '-am', 'edit');
    const clone = join(await tempDir(), 'clone');
    await gitIn(await tempDir(), 'clone', origin, clone);
    await configureIdentity(clone);
    await gitIn(clone, 'rm', 'src/old.ts');
    await gitIn(clone, 'commit', '-m', 'delete');
    await gitIn(clone, 'push', 'origin', 'main');
    const sync = (mode: string, extra = {}) =>
      executeJob(
        job('sync', {
          execution_id: 7,
          base_branch: 'main',
          mode,
          ...extra,
        }),
        ctx,
      );
    expect((await sync('keep_conflicts')).output?.files).toEqual([
      'src/old.ts',
    ]);

    const refused = await executeJob(run(), ctx);
    expect(refused).toMatchObject({
      ok: false,
      output: {
        paths: [
          'src/keep.ts',
        ],
      },
    });

    const outcome = await executeJob(run(), {
      ...ctx,
      runClaude: answering([
        'src/old.ts',
      ]),
    });
    expect(outcome.deleted).toEqual([
      'src/old.ts',
    ]);

    const concluded = await sync('conclude', {
      conflicted: [
        'src/old.ts',
      ],
    });
    expect(concluded.output?.status).toBe('merged');
    expect(await gitIn(worktree, 'ls-files', 'src/old.ts')).toBe('');
  });
});
