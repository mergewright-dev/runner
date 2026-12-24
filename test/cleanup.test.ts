import { existsSync } from 'node:fs';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ApiError, UnauthorizedError } from '../src/api/client.js';
import { createPaths } from '../src/config/paths.js';
import { executeJob } from '../src/jobs/execute.js';
import type { JobContext } from '../src/jobs/types.js';
import { exec } from '../src/tools/exec.js';
import { cleanWorktrees, MAX_CLEANUP_IDS } from '../src/worker/cleanup.js';
import { createContext, createOrigin, gitIn, originUrl, tempDir } from './helpers.js';

/** Runs a real `prepare` job, which clones the origin and creates the worktree of the execution. */
const prepareWorktree = async (
  ctx: JobContext,
  origin: string,
  executionId: number,
): Promise<string> => {
  const outcome = await executeJob(
    {
      id: executionId,
      type: 'prepare',
      step: 'prepare',
      payload: {
        execution_id: executionId,
        repo_url: originUrl(origin),
        base_branch: 'main',
        branch: `mergewright/task-${executionId}`,
      },
    },
    ctx,
  );
  expect(outcome.ok).toBe(true);

  return ctx.paths.worktree(executionId);
};

const fakeApi = (answer: (ids: number[]) => number[]) => ({
  removableWorktrees: vi.fn(async (ids: number[]) => answer(ids)),
});

const clean = async (ctx: JobContext, api: ReturnType<typeof fakeApi>): Promise<string[]> => {
  const lines: string[] = [];
  const print = (line: string) => lines.push(line);
  await cleanWorktrees({
    api,
    paths: ctx.paths,
    exec: ctx.exec,
    print,
  });

  return lines;
};

describe('cleanWorktrees', () => {
  it('removes the worktree the backend released and keeps the others', async () => {
    const ctx = await createContext();
    const origin = await createOrigin();
    const released = await realpath(await prepareWorktree(ctx, origin, 7));
    const kept = await realpath(await prepareWorktree(ctx, origin, 8));
    const api = fakeApi(() => [
      7,
    ]);

    const lines = await clean(ctx, api);

    expect(existsSync(released)).toBe(false);
    expect(existsSync(kept)).toBe(true);
    const listed = await gitIn(
      ctx.paths.repo(originUrl(origin)),
      'worktree',
      'list',
      '--porcelain',
    );
    expect(listed).not.toContain(released);
    expect(listed).toContain(kept);
    expect(lines).toEqual([
      'removed the worktree of execution 7',
      'worktree cleanup removed 1 of 2 worktrees',
    ]);
  });

  it('after a restart, removes the old cancelled and failed worktrees the backend released', async () => {
    const ctx = await createContext();
    const origin = await createOrigin();
    // Left on disk by a previous run: cancelled (4), failed for over 7 days (5), failed recently (6), open (7).
    const cancelled = await realpath(await prepareWorktree(ctx, origin, 4));
    const oldFailure = await realpath(await prepareWorktree(ctx, origin, 5));
    const recentFailure = await realpath(await prepareWorktree(ctx, origin, 6));
    const open = await realpath(await prepareWorktree(ctx, origin, 7));
    const api = fakeApi((ids) => ids.filter((id) => id === 4 || id === 5));

    const lines = await clean(ctx, api);

    expect(api.removableWorktrees).toHaveBeenCalledWith([
      4,
      5,
      6,
      7,
    ]);
    expect(
      [
        cancelled,
        oldFailure,
      ].map((path) => existsSync(path)),
    ).toEqual([
      false,
      false,
    ]);
    expect(
      [
        recentFailure,
        open,
      ].map((path) => existsSync(path)),
    ).toEqual([
      true,
      true,
    ]);
    expect(lines).toEqual([
      'removed the worktree of execution 4',
      'removed the worktree of execution 5',
      'worktree cleanup removed 2 of 4 worktrees',
    ]);
  });

  it('sends only the numeric folders, in ascending order', async () => {
    const ctx = await createContext();
    for (const name of [
      '10',
      '9',
      '2',
      'notes',
      '07',
      '0',
      '3.5',
    ]) {
      await mkdir(join(ctx.paths.worktrees, name), {
        recursive: true,
      });
    }
    await writeFile(join(ctx.paths.worktrees, '4'), 'a file, not a worktree');
    const api = fakeApi(() => []);

    await clean(ctx, api);

    expect(api.removableWorktrees.mock.calls).toEqual([
      [
        [
          2,
          9,
          10,
        ],
      ],
    ]);
    expect(existsSync(join(ctx.paths.worktrees, 'notes'))).toBe(true);
  });

  it('asks in batches the backend accepts', async () => {
    const ctx = await createContext();
    for (let id = 1; id <= MAX_CLEANUP_IDS + 1; id++) {
      await mkdir(ctx.paths.worktree(id), {
        recursive: true,
      });
    }
    const api = fakeApi(() => []);

    await clean(ctx, api);

    expect(api.removableWorktrees).toHaveBeenCalledTimes(2);
    expect(api.removableWorktrees.mock.calls[0]?.[0]).toHaveLength(MAX_CLEANUP_IDS);
    expect(api.removableWorktrees.mock.calls[1]?.[0]).toEqual([
      MAX_CLEANUP_IDS + 1,
    ]);
  });

  it('ignores an id the backend answered without being asked', async () => {
    const ctx = await createContext();
    await mkdir(ctx.paths.worktree(2), {
      recursive: true,
    });
    await mkdir(join(ctx.paths.worktrees, 'notes'), {
      recursive: true,
    });
    const api = fakeApi(() => [
      3,
      Number.NaN,
    ]);

    const lines = await clean(ctx, api);

    expect(existsSync(ctx.paths.worktree(2))).toBe(true);
    expect(existsSync(join(ctx.paths.worktrees, 'notes'))).toBe(true);
    expect(lines).toEqual([
      'worktree cleanup removed 0 of 1 worktrees',
    ]);
  });

  it('does not call the backend without worktrees on the machine', async () => {
    const ctx = await createContext();
    const api = fakeApi(() => []);

    expect(await clean(ctx, api)).toEqual([]);
    await mkdir(join(ctx.paths.worktrees, 'notes'), {
      recursive: true,
    });
    expect(await clean(ctx, api)).toEqual([]);

    expect(api.removableWorktrees).not.toHaveBeenCalled();
  });

  it.each([
    [
      'a backend without the route',
      new ApiError(404, 'Backend answered 404'),
    ],
    [
      'a network error',
      new TypeError('fetch failed'),
    ],
  ])('removes nothing and goes on after %s', async (_name, error) => {
    const ctx = await createContext();
    await mkdir(ctx.paths.worktree(2), {
      recursive: true,
    });
    const api = fakeApi(() => {
      throw error;
    });

    const lines = await clean(ctx, api);

    expect(existsSync(ctx.paths.worktree(2))).toBe(true);
    expect(api.removableWorktrees).toHaveBeenCalledTimes(1);
    expect(lines).toEqual([
      `worktree cleanup skipped: ${error.message}`,
    ]);
  });

  it('lets a 401 out, so the runner stops', async () => {
    const ctx = await createContext();
    await mkdir(ctx.paths.worktree(2), {
      recursive: true,
    });
    const api = fakeApi(() => {
      throw new UnauthorizedError();
    });

    await expect(clean(ctx, api)).rejects.toBeInstanceOf(UnauthorizedError);
    expect(existsSync(ctx.paths.worktree(2))).toBe(true);
  });

  it('leaves the worktrees of another backend alone', async () => {
    const home = await tempDir();
    const origin = await createOrigin();
    const ours = await createContext({
      paths: createPaths(home, 'https://ours.test'),
    });
    const theirs = await createContext({
      paths: createPaths(home, 'https://theirs.test'),
    });
    const released = await prepareWorktree(ours, origin, 7);
    const foreign = await prepareWorktree(theirs, origin, 8);
    await mkdir(theirs.paths.worktree(7), {
      recursive: true,
    });
    const api = fakeApi(() => [
      7,
      8,
    ]);

    await clean(ours, api);

    expect(api.removableWorktrees.mock.calls).toEqual([
      [
        [
          7,
        ],
      ],
    ]);
    expect(existsSync(released)).toBe(false);
    expect(existsSync(foreign)).toBe(true);
    expect(existsSync(theirs.paths.worktree(7))).toBe(true);
  });

  it('deletes a broken folder that git does not know', async () => {
    const ctx = await createContext();
    const broken = ctx.paths.worktree(3);
    await mkdir(broken, {
      recursive: true,
    });
    await writeFile(join(broken, 'leftover.txt'), 'x');
    const api = fakeApi(() => [
      3,
    ]);

    const lines = await clean(ctx, api);

    expect(existsSync(broken)).toBe(false);
    expect(lines[0]).toBe('removed the worktree of execution 3');
  });

  it('goes on to the next worktree when one cannot be removed', async () => {
    const ctx = await createContext({
      exec: async (command, args, options) => {
        if (options?.cwd?.endsWith('/2')) {
          throw new Error('git is gone');
        }
        return exec(command, args, options);
      },
    });
    await mkdir(ctx.paths.worktree(2), {
      recursive: true,
    });
    await mkdir(ctx.paths.worktree(3), {
      recursive: true,
    });
    const api = fakeApi(() => [
      2,
      3,
    ]);

    const lines = await clean(ctx, api);

    expect(existsSync(ctx.paths.worktree(2))).toBe(true);
    expect(existsSync(ctx.paths.worktree(3))).toBe(false);
    expect(lines).toEqual([
      'could not remove the worktree of execution 2: git is gone',
      'removed the worktree of execution 3',
      'worktree cleanup removed 1 of 2 worktrees',
    ]);
  });
});
