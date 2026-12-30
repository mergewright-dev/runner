import { existsSync } from 'node:fs';
import { mkdir, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createPaths } from '../src/config/paths.js';
import { parseAgentJson } from '../src/jobs/agent.js';
import { executeJob } from '../src/jobs/execute.js';
import type { RunClaude } from '../src/tools/claude.js';
import { type Exec, exec, MAX_BUFFER_CHARS, OUTPUT_TAIL_CHARS } from '../src/tools/exec.js';
import { MAX_DIFF_CHARS, NETWORK_TIMEOUT_MS } from '../src/tools/git.js';
import {
  configureIdentity,
  createContext,
  createOrigin,
  gitIn,
  originUrl,
  tempDir,
  withFakeGh,
} from './helpers.js';

const job = (type: string, payload: object, id = 1) => ({
  id,
  type,
  step: type,
  payload,
});

const prepared = async (overrides = {}) => {
  const ctx = await createContext(overrides);
  const origin = await createOrigin();
  const outcome = await executeJob(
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
    outcome,
    worktree,
  };
};

describe('exec', () => {
  it('stops what a timed out command spawned, not only the command', async () => {
    const pids: number[] = [];

    const result = await exec(
      'sh',
      [
        '-c',
        'sleep 300 & echo $! ; wait',
      ],
      {
        timeoutMs: 500,
        onLine: (line) => pids.push(Number(line)),
      },
    );

    expect(result.timedOut).toBe(true);
    expect(() => process.kill(pids[0] as number, 0)).toThrow();
  });

  it('stops a command that writes more than it may keep, and says so', async () => {
    const result = await exec(
      'sh',
      [
        '-c',
        'yes | head -c 80000000',
      ],
      {
        full: true,
      },
    );

    expect(result.truncated).toBe(true);
    expect(result.output.length).toBeLessThan(MAX_BUFFER_CHARS + 1_000_000);
  }, 120_000);

  it('runs the command in a process group of its own', async () => {
    const own = await exec('ps', [
      '-o',
      'pgid=',
      '-p',
      String(process.pid),
    ]);
    const child = await exec('ps -o pgid= -p $$', [], {
      shell: true,
    });

    expect(child.exitCode).toBe(0);
    expect(child.output.trim()).not.toBe(own.output.trim());
  });

  it('stops the command and what it spawned when the signal aborts', async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const startedAt = Date.now();

    const result = await exec('sleep 30 & wait', [], {
      shell: true,
      signal: controller.signal,
    });

    expect(result.exitCode).not.toBe(0);
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });

  it('comes back only after what the stopped command spawned has ended', async () => {
    const cwd = await tempDir();
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const startedAt = Date.now();

    await exec("(trap '' TERM; sleep 1; echo late > late.txt) & wait", [], {
      shell: true,
      cwd,
      signal: controller.signal,
    });

    expect(existsSync(join(cwd, 'late.txt'))).toBe(true);
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });
});

describe('executeJob', () => {
  it('refuses an unknown type or an invalid payload without running anything', async () => {
    const ctx = await createContext();

    expect(await executeJob(job('deploy', {}), ctx)).toEqual({
      ok: false,
      error_reason: 'invalid_output',
    });
    expect(
      await executeJob(
        job('checks', {
          execution_id: 1,
        }),
        ctx,
      ),
    ).toEqual({
      ok: false,
      error_reason: 'invalid_output',
    });
  });

  it.each([
    [
      'constructor',
    ],
    [
      'toString',
    ],
    [
      '__proto__',
    ],
    [
      'hasOwnProperty',
    ],
    [
      42,
    ],
    [
      null,
    ],
  ])('refuses the hostile job type %s without throwing', async (type) => {
    const ctx = await createContext();

    expect(await executeJob(job(type as string, {}), ctx)).toEqual({
      ok: false,
      error_reason: 'invalid_output',
    });
  });

  it('reports a missing worktree as unknown', async () => {
    const ctx = await createContext();

    expect(
      await executeJob(
        job('checks', {
          execution_id: 99,
          commands: [
            'true',
          ],
        }),
        ctx,
      ),
    ).toMatchObject({
      ok: false,
      error_reason: 'unknown',
    });
  });
});

describe('prepare', () => {
  it('clones and creates the worktree on the branch from the base branch', async () => {
    const { outcome, worktree } = await prepared();

    expect(outcome.ok).toBe(true);
    expect(outcome.output).toMatchObject({
      worktree,
    });
    expect(await gitIn(worktree, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('mergewright/task-1');
  });

  it('is idempotent and starts from the remote branch when it already exists', async () => {
    const { ctx, origin, worktree } = await prepared();
    await writeFile(join(worktree, 'a.txt'), 'a');
    await gitIn(worktree, 'add', '.');
    await gitIn(worktree, 'commit', '-m', 'work');
    await gitIn(worktree, 'push', 'origin', 'mergewright/task-1');
    const head = await gitIn(worktree, 'rev-parse', 'HEAD');

    const again = await executeJob(
      job('prepare', {
        execution_id: 7,
        repo_url: originUrl(origin),
        base_branch: 'main',
        branch: 'mergewright/task-1',
      }),
      ctx,
    );
    const otherMachine = await createContext();
    const fresh = await executeJob(
      job('prepare', {
        execution_id: 8,
        repo_url: originUrl(origin),
        base_branch: 'main',
        branch: 'mergewright/task-1',
      }),
      otherMachine,
    );

    expect(again.output).toMatchObject({
      head_sha: head,
    });
    expect(fresh.output).toMatchObject({
      head_sha: head,
    });
  });
});

describe('network commands', () => {
  it('run with a timeout and the cancel signal of the job', async () => {
    const seen: {
      command: string;
      args: string[];
      timeoutMs?: number;
      signal?: AbortSignal;
    }[] = [];
    const recording: Exec = (command, args, options) => {
      seen.push({
        command,
        args,
        timeoutMs: options?.timeoutMs,
        signal: options?.signal,
      });

      return exec(command, args, options);
    };
    const { ctx, origin, worktree } = await prepared({
      exec: recording,
    });
    await executeJob(
      job('prepare', {
        execution_id: 7,
        repo_url: originUrl(origin),
        base_branch: 'main',
        branch: 'mergewright/task-1',
      }),
      ctx,
    );
    await writeFile(join(worktree, 'a.txt'), 'a');
    await executeJob(
      job('publish', {
        execution_id: 7,
        base_branch: 'main',
        title: 'feat: a',
        body: 'b',
      }),
      ctx,
    );

    const remote = seen.filter(
      (call) =>
        call.command === 'git' &&
        [
          'clone',
          'fetch',
          'push',
        ].some((verb) => call.args.includes(verb)),
    );
    expect(
      remote.map((call) =>
        call.args.find((arg) =>
          [
            'clone',
            'fetch',
            'push',
          ].includes(arg),
        ),
      ),
    ).toEqual(
      expect.arrayContaining([
        'clone',
        'fetch',
        'push',
      ]),
    );
    for (const call of remote) {
      expect(call.timeoutMs).toBe(NETWORK_TIMEOUT_MS);
      expect(call.signal).toBe(ctx.signal);
    }
  });
});

describe('prepare after trouble', () => {
  const prepareJob = (origin: string, branch = 'mergewright/task-1', executionId = 7) =>
    job('prepare', {
      execution_id: executionId,
      repo_url: originUrl(origin),
      base_branch: 'main',
      branch,
    });

  it('clones again when an interrupted clone left a folder that is not a repository', async () => {
    const ctx = await createContext();
    const origin = await createOrigin();
    const repo = ctx.paths.repo(originUrl(origin));
    await mkdir(join(repo, 'objects'), {
      recursive: true,
    });
    await writeFile(join(repo, 'HEAD'), 'garbage');

    const outcome = await executeJob(prepareJob(origin), ctx);

    expect(outcome.ok).toBe(true);
    expect(await gitIn(repo, 'rev-parse', '--show-toplevel')).toContain('repos');
    expect(existsSync(`${repo}.cloning`)).toBe(false);
  });

  it('does not clone again over a valid repository when the fetch fails', async () => {
    const { ctx, origin } = await prepared();
    const repo = ctx.paths.repo(originUrl(origin));
    await gitIn(repo, 'remote', 'set-url', 'origin', '/nowhere/at/all.git');
    await gitIn(repo, 'config', 'marker.kept', 'yes');

    const outcome = await executeJob(prepareJob(origin, 'mergewright/task-3', 8), ctx);

    expect(outcome).toMatchObject({
      ok: false,
      error_reason: 'unknown',
    });
    expect(await gitIn(repo, 'config', 'marker.kept')).toBe('yes');
  });

  it('keeps and reports local commits that were never published', async () => {
    const { ctx, origin, worktree } = await prepared();
    await writeFile(join(worktree, 'work.txt'), 'unpublished');
    await gitIn(worktree, 'add', '.');
    await gitIn(worktree, 'commit', '-m', 'local work');
    const lost = await gitIn(worktree, 'rev-parse', 'HEAD');
    await rm(worktree, {
      recursive: true,
      force: true,
    });

    const outcome = await executeJob(prepareJob(origin), ctx);

    expect(outcome.ok).toBe(true);
    expect(outcome.output).toMatchObject({
      warnings: [
        expect.stringContaining('1 unpublished commit(s) of mergewright/task-1'),
      ],
    });
    const repo = ctx.paths.repo(originUrl(origin));
    const backups = await gitIn(
      repo,
      'for-each-ref',
      '--format=%(objectname)',
      'refs/mergewright/backup/',
    );
    expect(backups).toBe(lost);
    expect(existsSync(join(worktree, 'work.txt'))).toBe(false);
  });

  it('says nothing when there is nothing unpublished', async () => {
    const { ctx, origin } = await prepared();

    const outcome = await executeJob(prepareJob(origin), ctx);

    expect(outcome.output).not.toHaveProperty('warnings');
  });
});

describe('prepare with a stale worktree', () => {
  it('recreates a worktree left on another branch', async () => {
    const { ctx, origin, worktree } = await prepared();
    await writeFile(join(worktree, 'leftover.txt'), 'old');

    const outcome = await executeJob(
      job('prepare', {
        execution_id: 7,
        repo_url: originUrl(origin),
        base_branch: 'main',
        branch: 'mergewright/task-2',
      }),
      ctx,
    );

    expect(outcome.ok).toBe(true);
    expect(await gitIn(worktree, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('mergewright/task-2');
    expect(existsSync(join(worktree, 'leftover.txt'))).toBe(false);
    expect(ctx.lines).toContain(
      'worktree is on another branch; recreating it on mergewright/task-2',
    );
  });

  it('frees the branch held by the worktree of an earlier execution', async () => {
    const { ctx, origin, worktree } = await prepared();

    const outcome = await executeJob(
      job('prepare', {
        execution_id: 9,
        repo_url: originUrl(origin),
        base_branch: 'main',
        branch: 'mergewright/task-1',
      }),
      ctx,
    );

    expect(outcome.ok).toBe(true);
    expect(existsSync(worktree)).toBe(false);
    expect(await gitIn(ctx.paths.worktree(9), 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(
      'mergewright/task-1',
    );
  });

  it('aborts the merge and drops the loose files an interrupted job left', async () => {
    const { ctx, origin, worktree } = await prepared();
    await writeFile(join(worktree, 'README.md'), '# branch\n');
    await gitIn(worktree, 'commit', '-am', 'branch changes README.md');
    const head = await gitIn(worktree, 'rev-parse', 'HEAD');
    const clone = join(await tempDir('mergewright-main-'), 'clone');
    await gitIn(await tempDir(), 'clone', origin, clone);
    await configureIdentity(clone);
    await writeFile(join(clone, 'README.md'), '# main\n');
    await gitIn(clone, 'commit', '-am', 'main changes README.md');
    await gitIn(clone, 'push', 'origin', 'main');
    await gitIn(worktree, 'fetch', 'origin');
    const merge = await exec(
      'git',
      [
        'merge',
        '--no-edit',
        'origin/main',
      ],
      {
        cwd: worktree,
      },
    );
    await writeFile(join(worktree, 'loose.txt'), 'x');
    const mergeHead = () =>
      exec(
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

    expect(merge.exitCode).not.toBe(0);
    expect((await mergeHead()).exitCode).toBe(0);

    const outcome = await executeJob(
      job('prepare', {
        execution_id: 7,
        repo_url: originUrl(origin),
        base_branch: 'main',
        branch: 'mergewright/task-1',
      }),
      ctx,
    );

    expect(outcome.ok).toBe(true);
    expect(outcome.output).toMatchObject({
      head_sha: head,
    });
    expect((await mergeHead()).exitCode).not.toBe(0);
    expect(await gitIn(worktree, 'status', '--porcelain')).toBe('');
    expect(existsSync(join(worktree, 'loose.txt'))).toBe(false);
    expect(ctx.lines).toContain('merge left open by an interrupted job; aborting it');
    expect(ctx.lines).toContain('cleaning what an interrupted job left in the worktree');
  });

  it('cleans nothing in a worktree that has only commits', async () => {
    const { ctx, origin, worktree } = await prepared();
    await writeFile(join(worktree, 'a.txt'), 'a');
    await gitIn(worktree, 'add', '.');
    await gitIn(worktree, 'commit', '-m', 'work');
    const head = await gitIn(worktree, 'rev-parse', 'HEAD');

    const outcome = await executeJob(
      job('prepare', {
        execution_id: 7,
        repo_url: originUrl(origin),
        base_branch: 'main',
        branch: 'mergewright/task-1',
      }),
      ctx,
    );

    expect(outcome.output).toMatchObject({
      head_sha: head,
    });
    expect(ctx.lines.some((line) => line.includes('interrupted job'))).toBe(false);
    expect(ctx.lines).not.toContain('not a worktree of this runner; leaving it as it is');
  });

  it('keeps the worktrees of different backends apart', () => {
    const production = createPaths('/home', 'https://prod.test');
    const local = createPaths('/home', 'http://localhost:8000');

    expect(production.worktree(2)).not.toBe(local.worktree(2));
    expect(production.worktree(2)).toMatch(/^\/home\/worktrees\/[0-9a-f]{16}\/2$/);
  });
});

describe('checks', () => {
  it('runs without color and strips the color codes left in the output', async () => {
    const { ctx } = await prepared();

    const outcome = await executeJob(
      job('checks', {
        execution_id: 7,
        commands: [
          'printf "\\033[31mred\\033[0m $NO_COLOR $FORCE_COLOR"',
        ],
      }),
      ctx,
    );

    expect(outcome.output).toEqual({
      results: [
        {
          command: expect.any(String),
          exit_code: 0,
          output: 'red 1 0',
        },
      ],
    });
  });

  it('hands the commands a reduced environment, keeping the tools they need', async () => {
    const secret = [
      'ghp',
      '_',
      'x'.repeat(30),
    ].join('');
    process.env.MERGEWRIGHT_TEST_TOKEN = secret;
    process.env.MERGEWRIGHT_TEST_EXTRA = 'kept';
    process.env.MERGEWRIGHT_CHECKS_ENV = 'MERGEWRIGHT_TEST_EXTRA';
    try {
      const { ctx } = await prepared();

      const outcome = await executeJob(
        job('checks', {
          execution_id: 7,
          commands: [
            'env',
            'git --version',
            'node --version',
          ],
        }),
        ctx,
      );

      expect(outcome.ok).toBe(true);
      const [env, gitVersion, nodeVersion] = (
        outcome.output as {
          results: {
            output: string;
          }[];
        }
      ).results;
      expect(env?.output).not.toContain('MERGEWRIGHT_TEST_TOKEN');
      expect(env?.output).toContain('MERGEWRIGHT_TEST_EXTRA=kept');
      expect(env?.output).toContain(`HOME=${process.env.HOME}`);
      expect(gitVersion?.output).toContain('git version');
      expect(nodeVersion?.output).toMatch(/^v\d+/);
    } finally {
      delete process.env.MERGEWRIGHT_TEST_TOKEN;
      delete process.env.MERGEWRIGHT_TEST_EXTRA;
      delete process.env.MERGEWRIGHT_CHECKS_ENV;
    }
  });

  it('masks the output before cutting it to its tail', async () => {
    const { ctx } = await prepared();
    const dashes = '-----';
    const begin = `${dashes}BEGIN RSA PRIVATE KEY${dashes}`;
    const end = `${dashes}END RSA PRIVATE KEY${dashes}`;

    const outcome = await executeJob(
      job('checks', {
        execution_id: 7,
        commands: [
          `echo '${begin}'; head -c 30000 /dev/zero | tr '\\0' 'a'; echo; echo '${end}'; echo done`,
        ],
      }),
      ctx,
    );

    const [result] = (
      outcome.output as {
        results: {
          output: string;
        }[];
      }
    ).results;
    expect(result?.output).not.toContain('aaaa');
    expect(result?.output).toBe('***\ndone');
  });

  it('keeps more of the output of a check that fails than of one that passes', async () => {
    const { ctx } = await prepared();
    const long = "echo start; head -c 30000 /dev/zero | tr '\\0' '.'; echo; echo end";

    const outcome = await executeJob(
      job('checks', {
        execution_id: 7,
        commands: [
          long,
          `${long}; exit 1`,
        ],
      }),
      ctx,
    );

    const [passed, failed] = (
      outcome.output as {
        results: {
          output: string;
        }[];
      }
    ).results;
    expect(passed?.output).toHaveLength(20_000);
    expect(passed?.output).not.toContain('start');
    expect(failed?.output).toContain('start');
    expect(failed?.output).toContain('end');
  });

  it('runs every command and fails when one exits non-zero', async () => {
    const { ctx } = await prepared();

    const outcome = await executeJob(
      job('checks', {
        execution_id: 7,
        commands: [
          'echo lint ok',
          'echo broken >&2; exit 3',
          'echo still runs',
        ],
      }),
      ctx,
    );

    expect(outcome).toMatchObject({
      ok: false,
      error_reason: 'checks_failed',
    });
    expect(outcome.output).toEqual({
      results: [
        {
          command: 'echo lint ok',
          exit_code: 0,
          output: 'lint ok',
        },
        {
          command: 'echo broken >&2; exit 3',
          exit_code: 3,
          output: 'broken',
        },
        {
          command: 'echo still runs',
          exit_code: 0,
          output: 'still runs',
        },
      ],
    });
  });

  it('passes when every command passes', async () => {
    const { ctx } = await prepared();

    expect(
      await executeJob(
        job('checks', {
          execution_id: 7,
          commands: [
            'true',
          ],
        }),
        ctx,
      ),
    ).toMatchObject({
      ok: true,
    });
  });

  const runChecks = (ctx: Awaited<ReturnType<typeof createContext>>, payload: object) =>
    executeJob(
      job('checks', {
        execution_id: 7,
        ...payload,
      }),
      ctx,
    );
  const tidy = 'printf "hello\\n" > new.txt';
  const tidyReadme = 'printf "# app formatted\\n" > README.md';

  it('runs the format commands first, so a check failing on the format passes', async () => {
    const { ctx, worktree } = await prepared();
    await writeFile(join(worktree, 'new.txt'), 'hello   \n');

    const outcome = await runChecks(ctx, {
      format_commands: [
        tidy,
      ],
      commands: [
        'grep -qx hello new.txt',
      ],
    });

    expect(outcome).toMatchObject({
      ok: true,
      files_changed: [
        'new.txt',
      ],
    });
    expect(outcome.output).toEqual({
      results: [
        {
          command: 'grep -qx hello new.txt',
          exit_code: 0,
          output: '',
        },
      ],
      formatted: [
        'new.txt',
      ],
      format_results: [
        {
          command: tidy,
          exit_code: 0,
          output: '',
        },
      ],
    });
    expect(outcome.diff).toMatch(/^\+hello$/m);
    expect(ctx.lines).toContain('format commands changed 1 file(s)');
  });

  it('reports a file the format commands changed that the round had not touched', async () => {
    const { ctx, worktree } = await prepared();
    await writeFile(join(worktree, 'new.txt'), 'hello\n');

    const outcome = await runChecks(ctx, {
      format_commands: [
        tidyReadme,
      ],
      commands: [
        'true',
      ],
    });

    expect(outcome).toMatchObject({
      ok: true,
      files_changed: [
        'README.md',
        'new.txt',
      ],
    });
    expect(outcome.output).toMatchObject({
      formatted: [
        'README.md',
      ],
    });
    expect(outcome.diff).toContain('+# app formatted');
  });

  it('sends no files and no diff when the format commands change nothing', async () => {
    const { ctx, worktree } = await prepared();
    await writeFile(join(worktree, 'new.txt'), 'hello\n');

    const outcome = await runChecks(ctx, {
      format_commands: [
        tidy,
      ],
      commands: [
        'true',
      ],
    });

    expect(outcome.ok).toBe(true);
    expect(outcome.output).toMatchObject({
      formatted: [],
    });
    expect(outcome.files_changed).toBeUndefined();
    expect(outcome.diff).toBeUndefined();
  });

  it('does not fail the job when a format command exits non-zero', async () => {
    const { ctx } = await prepared();
    const failing = 'echo cannot fix >&2; exit 2';

    const outcome = await runChecks(ctx, {
      format_commands: [
        failing,
      ],
      commands: [
        'true',
      ],
    });

    expect(outcome.ok).toBe(true);
    expect(outcome.output).toMatchObject({
      formatted: [],
      format_results: [
        {
          command: failing,
          exit_code: 2,
          output: 'cannot fix',
        },
      ],
    });
  });

  it('still fails on a check that fails after the format commands ran', async () => {
    const { ctx, worktree } = await prepared();
    await writeFile(join(worktree, 'new.txt'), 'hello   \n');

    const outcome = await runChecks(ctx, {
      format_commands: [
        tidy,
      ],
      commands: [
        'echo broken; exit 1',
      ],
    });

    expect(outcome).toMatchObject({
      ok: false,
      error_reason: 'checks_failed',
      files_changed: [
        'new.txt',
      ],
    });
    expect(outcome.output).toMatchObject({
      results: [
        {
          command: 'echo broken; exit 1',
          exit_code: 1,
          output: 'broken',
        },
      ],
      formatted: [
        'new.txt',
      ],
    });
    expect(outcome.diff).toMatch(/^\+hello$/m);
  });

  it('reports the files and the diff against base_ref when it is given', async () => {
    const { ctx, worktree } = await prepared();
    const base = await gitIn(worktree, 'rev-parse', 'HEAD');
    await writeFile(join(worktree, 'a.txt'), 'a\n');
    await gitIn(worktree, 'add', '.');
    await gitIn(worktree, 'commit', '-m', 'work');

    const outcome = await runChecks(ctx, {
      format_commands: [
        tidyReadme,
      ],
      commands: [
        'true',
      ],
      base_ref: base,
    });

    expect(outcome).toMatchObject({
      ok: true,
      files_changed: [
        'README.md',
        'a.txt',
      ],
    });
    expect(outcome.output).toMatchObject({
      formatted: [
        'README.md',
      ],
    });
    expect(outcome.diff).toMatch(/^\+a$/m);
    expect(outcome.diff).toContain('+# app formatted');
  });

  it('answers as before when there are no format commands', async () => {
    const { ctx, worktree } = await prepared();
    await writeFile(join(worktree, 'new.txt'), 'hello   \n');

    const outcome = await runChecks(ctx, {
      commands: [
        'true',
      ],
      base_ref: 'HEAD',
    });

    expect(outcome).toEqual({
      ok: true,
      output: {
        results: [
          {
            command: 'true',
            exit_code: 0,
            output: '',
          },
        ],
      },
    });
  });
});

describe('agent', () => {
  const editingClaude =
    (text: string): RunClaude =>
    async (request) => {
      await writeFile(join(request.cwd, 'new.txt'), 'hello\n');
      return {
        status: 'completed',
        text,
        tokens: {
          in: 120,
          cacheWrite: 10,
          cacheRead: 500,
          out: 30,
        },
      };
    };

  it('returns the agent JSON, the changed files, the diff and the tokens', async () => {
    const { ctx } = await prepared({
      runClaude: editingClaude('```json\n{"approved": true}\n```'),
    });

    const outcome = await executeJob(
      job('agent', {
        execution_id: 7,
        prompt: 'do it',
        tools: [
          'Edit',
        ],
        max_tokens: 1000,
      }),
      ctx,
    );

    expect(outcome).toMatchObject({
      ok: true,
      output: {
        approved: true,
      },
      files_changed: [
        'new.txt',
      ],
      tokens_in: 120,
      tokens_cache_write: 10,
      tokens_cache_read: 500,
      tokens_out: 30,
    });
    expect(outcome.diff).toContain('+hello');
  });

  it('cuts a diff that is too large and says so', async () => {
    const huge: RunClaude = async (request) => {
      await writeFile(join(request.cwd, 'huge.txt'), 'x'.repeat(MAX_DIFF_CHARS + 50_000));

      return {
        status: 'completed',
        text: '{}',
        tokens: {
          in: 1,
          cacheWrite: 0,
          cacheRead: 0,
          out: 1,
        },
      };
    };
    const { ctx } = await prepared({
      runClaude: huge,
    });

    const outcome = await executeJob(
      job('agent', {
        execution_id: 7,
        prompt: 'x',
        tools: [
          'Edit',
        ],
        max_tokens: 1000,
      }),
      ctx,
    );

    expect(outcome.ok).toBe(true);
    expect(outcome.diff?.length).toBeLessThan(MAX_DIFF_CHARS + 200);
    expect(outcome.diff).toContain('[diff truncated');
    expect(outcome.files_changed).toEqual([
      'huge.txt',
    ]);
  });

  it.each([
    [
      'Bash',
    ],
    [
      'WebFetch',
    ],
    [
      'Read',
      'Bash',
    ],
    [
      'mcp__x__y',
    ],
  ])('refuses the tools %s without running the agent', async (...tools) => {
    const { ctx } = await prepared();

    const outcome = await executeJob(
      job('agent', {
        execution_id: 7,
        prompt: 'x',
        tools,
        max_tokens: 1000,
      }),
      ctx,
    );

    expect(outcome).toMatchObject({
      ok: false,
      error_reason: 'invalid_output',
      output: {
        message: expect.stringContaining(tools.at(-1) as string),
      },
    });
  });

  it('returns a diff longer than the output tail from its start', async () => {
    const writingClaude: RunClaude = async (request) => {
      await writeFile(join(request.cwd, 'big.txt'), 'line\n'.repeat(OUTPUT_TAIL_CHARS));
      return {
        status: 'completed',
        text: '{}',
        tokens: {
          in: 0,
          cacheWrite: 0,
          cacheRead: 0,
          out: 0,
        },
      };
    };
    const { ctx } = await prepared({
      runClaude: writingClaude,
    });

    const outcome = await executeJob(
      job('agent', {
        execution_id: 7,
        prompt: 'do it',
        tools: [
          'Edit',
        ],
        max_tokens: 1000,
      }),
      ctx,
    );

    expect(outcome.diff?.startsWith('diff --git')).toBe(true);
    expect(outcome.diff?.length).toBeGreaterThan(OUTPUT_TAIL_CHARS);
  });

  it('resets the worktree to base_ref before running', async () => {
    const { ctx, worktree } = await prepared({
      runClaude: editingClaude('{}'),
    });
    const base = await gitIn(worktree, 'rev-parse', 'HEAD');
    await writeFile(join(worktree, 'leftover.txt'), 'old attempt');

    const outcome = await executeJob(
      job('agent', {
        execution_id: 7,
        prompt: 'retry',
        tools: [
          'Edit',
        ],
        max_tokens: 1000,
        base_ref: base,
      }),
      ctx,
    );

    expect(outcome.files_changed).toEqual([
      'new.txt',
    ]);
  });

  describe('what the agent may change', () => {
    const writing =
      (files: Record<string, string>): RunClaude =>
      async (request) => {
        for (const [path, content] of Object.entries(files)) {
          await mkdir(dirname(join(request.cwd, path)), {
            recursive: true,
          });
          await writeFile(join(request.cwd, path), content);
        }

        return {
          status: 'completed',
          text: '{}',
          tokens: {
            in: 1,
            cacheWrite: 0,
            cacheRead: 0,
            out: 1,
          },
        };
      };
    const run = (allow?: string[]) =>
      job('agent', {
        execution_id: 7,
        prompt: 'x',
        tools: [
          'Edit',
        ],
        max_tokens: 1000,
        ...(allow === undefined
          ? {}
          : {
              allow,
            }),
      });

    it('hands the list to Claude Code', async () => {
      let seen: string[] | undefined;
      const spy: RunClaude = async (request) => {
        seen = request.allow;

        return {
          status: 'completed',
          text: '{}',
          tokens: {
            in: 0,
            cacheWrite: 0,
            cacheRead: 0,
            out: 0,
          },
        };
      };
      const { ctx } = await prepared({
        runClaude: spy,
      });

      await executeJob(
        run([
          'src/**',
        ]),
        ctx,
      );

      expect(seen).toEqual([
        'src/**',
      ]);
    });

    it('accepts changes covered by the list', async () => {
      const { ctx } = await prepared({
        runClaude: writing({
          'src/a.ts': 'a',
          'docs/x/b.md': 'b',
        }),
      });

      const outcome = await executeJob(
        run([
          'src/**',
          'docs/**/*.md',
        ]),
        ctx,
      );

      expect(outcome.ok).toBe(true);
      expect(outcome.files_changed).toEqual([
        'docs/x/b.md',
        'src/a.ts',
      ]);
    });

    it('fails as scope_violation, with the paths, when a change is outside the list', async () => {
      const { ctx } = await prepared({
        runClaude: writing({
          'src/a.ts': 'a',
          'package.json': '{}',
          'src/deep/b.ts': 'b',
        }),
      });

      const outcome = await executeJob(
        run([
          'src/*.ts',
        ]),
        ctx,
      );

      expect(outcome).toMatchObject({
        ok: false,
        error_reason: 'scope_violation',
        output: {
          paths: [
            'package.json',
            'src/deep/b.ts',
          ],
        },
        tokens_in: 1,
      });
      expect(ctx.lines.join('\n')).toContain('package.json');
    });

    it('denies everything when the list is empty', async () => {
      const { ctx } = await prepared({
        runClaude: writing({
          'src/a.ts': 'a',
        }),
      });

      expect(await executeJob(run([]), ctx)).toMatchObject({
        ok: false,
        error_reason: 'scope_violation',
        output: {
          paths: [
            'src/a.ts',
          ],
        },
      });
    });

    it('leaves the list out of it when the job has none', async () => {
      const { ctx } = await prepared({
        runClaude: writing({
          'anything.txt': 'a',
        }),
      });

      expect((await executeJob(run(), ctx)).ok).toBe(true);
    });

    it('refuses a symlink that leaves the repository even when the list covers it', async () => {
      const outside = await tempDir();
      const linking: RunClaude = async (request) => {
        await symlink(outside, join(request.cwd, 'src-link'));

        return {
          status: 'completed',
          text: '{}',
          tokens: {
            in: 0,
            cacheWrite: 0,
            cacheRead: 0,
            out: 0,
          },
        };
      };
      const { ctx } = await prepared({
        runClaude: linking,
      });

      expect(
        await executeJob(
          run([
            '**',
          ]),
          ctx,
        ),
      ).toMatchObject({
        ok: false,
        error_reason: 'scope_violation',
        output: {
          paths: [
            'src-link',
          ],
        },
      });
    });

    it('keeps the floor without a list: a symlink that leaves the repository still fails', async () => {
      const outside = await tempDir();
      const linking: RunClaude = async (request) => {
        await symlink(outside, join(request.cwd, 'link'));

        return {
          status: 'completed',
          text: '{}',
          tokens: {
            in: 0,
            cacheWrite: 0,
            cacheRead: 0,
            out: 0,
          },
        };
      };
      const { ctx } = await prepared({
        runClaude: linking,
      });

      expect(await executeJob(run(), ctx)).toMatchObject({
        ok: false,
        error_reason: 'scope_violation',
      });
    });

    it('accepts a symlink that stays inside the repository', async () => {
      const linking: RunClaude = async (request) => {
        await symlink('README.md', join(request.cwd, 'readme-link'));

        return {
          status: 'completed',
          text: '{}',
          tokens: {
            in: 0,
            cacheWrite: 0,
            cacheRead: 0,
            out: 0,
          },
        };
      };
      const { ctx } = await prepared({
        runClaude: linking,
      });

      expect(
        (
          await executeJob(
            run([
              '*-link',
            ]),
            ctx,
          )
        ).ok,
      ).toBe(true);
    });
  });

  it('fails as invalid_output when the agent does not end with JSON', async () => {
    const { ctx } = await prepared({
      runClaude: editingClaude('All done!'),
    });

    expect(
      await executeJob(
        job('agent', {
          execution_id: 7,
          prompt: 'x',
          tools: [
            'Edit',
          ],
          max_tokens: 10,
        }),
        ctx,
      ),
    ).toMatchObject({
      ok: false,
      error_reason: 'invalid_output',
      tokens_in: 120,
    });
  });

  const tools = [
    {
      name: 'Read',
      calls: 3,
      errors: 0,
      error_messages: [],
    },
    {
      name: 'Edit',
      calls: 2,
      errors: 1,
      error_messages: [
        'String to replace not found',
      ],
    },
  ];
  const withTools =
    (run: RunClaude): RunClaude =>
    async (request) => ({
      ...(await run(request)),
      tools,
    });
  const agentJob = () =>
    job('agent', {
      execution_id: 7,
      prompt: 'x',
      tools: [
        'Edit',
      ],
      max_tokens: 1000,
    });

  it('returns the tools the agent used and their errors', async () => {
    const { ctx } = await prepared({
      runClaude: withTools(editingClaude('{"approved": true}')),
    });

    expect(await executeJob(agentJob(), ctx)).toMatchObject({
      ok: true,
      tools,
    });
  });

  it('returns the tools also when the agent does not end with JSON', async () => {
    const { ctx } = await prepared({
      runClaude: withTools(editingClaude('All done!')),
    });

    expect(await executeJob(agentJob(), ctx)).toMatchObject({
      ok: false,
      error_reason: 'invalid_output',
      tools,
    });
  });

  it('returns the tools also when Claude Code fails', async () => {
    const { ctx } = await prepared({
      runClaude: async () => ({
        status: 'failed',
        message: 'crashed',
        tokens: {
          in: 1,
          cacheWrite: 0,
          cacheRead: 0,
          out: 0,
        },
        tools,
      }),
    });

    expect(await executeJob(agentJob(), ctx)).toMatchObject({
      ok: false,
      error_reason: 'unknown',
      tools,
    });
  });

  it('leaves the tools out when the agent used none', async () => {
    const { ctx } = await prepared({
      runClaude: editingClaude('{}'),
    });

    expect(await executeJob(agentJob(), ctx)).not.toHaveProperty('tools');
  });

  it('fails as budget_exceeded when Claude Code is stopped by the ceiling', async () => {
    const { ctx } = await prepared({
      runClaude: async () => ({
        status: 'budget_exceeded',
        message: 'over',
        tokens: {
          in: 900,
          cacheWrite: 0,
          cacheRead: 0,
          out: 200,
        },
      }),
    });

    expect(
      await executeJob(
        job('agent', {
          execution_id: 7,
          prompt: 'x',
          tools: [
            'Edit',
          ],
          max_tokens: 1000,
        }),
        ctx,
      ),
    ).toEqual({
      ok: false,
      error_reason: 'budget_exceeded',
      tokens_in: 900,
      tokens_cache_write: 0,
      tokens_cache_read: 0,
      tokens_out: 200,
    });
  });
});

describe('agent without a worktree', () => {
  const tokens = {
    in: 40,
    cacheWrite: 2,
    cacheRead: 7,
    out: 9,
  };
  const directJob = (extra: object = {}) =>
    job('agent', {
      prompt: 'answer',
      tools: [
        'Read',
      ],
      max_tokens: 1000,
      ...extra,
    });
  /** A fake `runClaude` that records the request and the state of its `cwd`. */
  const recording = (
    result: Awaited<ReturnType<RunClaude>> = {
      status: 'completed',
      text: '{"answer": "ok"}',
      tokens,
    },
  ) => {
    const seen: {
      cwd?: string;
      entries?: string[];
      timeoutMs?: number;
      calls: number;
    } = {
      calls: 0,
    };
    const runClaude: RunClaude = async (request) => {
      seen.calls += 1;
      seen.cwd = request.cwd;
      seen.entries = await readdir(request.cwd);
      seen.timeoutMs = request.timeoutMs;

      return result;
    };

    return {
      seen,
      runClaude,
    };
  };
  const noGit: Exec = async () => {
    throw new Error('git must not run without a worktree');
  };

  it('runs in an empty directory inside the home, without git, and removes it', async () => {
    const { seen, runClaude } = recording();
    const ctx = await createContext({
      runClaude,
      exec: noGit,
    });

    const outcome = await executeJob(directJob(), ctx);

    expect(outcome).toMatchObject({
      ok: true,
      output: {
        answer: 'ok',
      },
      tokens_in: 40,
      tokens_cache_write: 2,
      tokens_cache_read: 7,
      tokens_out: 9,
    });
    expect(outcome).not.toHaveProperty('files_changed');
    expect(outcome).not.toHaveProperty('diff');
    expect(seen.entries).toEqual([]);
    expect(dirname(seen.cwd ?? '')).toBe(ctx.paths.home);
    expect(existsSync(seen.cwd ?? '')).toBe(false);
  });

  it.each([
    [
      'budget_exceeded',
      {
        status: 'budget_exceeded',
        message: 'over',
        tokens,
      } as const,
      {
        error_reason: 'budget_exceeded',
      },
    ],
    [
      'unknown',
      {
        status: 'failed',
        message: 'crashed',
        tokens,
      } as const,
      {
        error_reason: 'unknown',
      },
    ],
    [
      'invalid_output',
      {
        status: 'completed',
        text: 'no json here',
        tokens,
      } as const,
      {
        error_reason: 'invalid_output',
        output: {
          text: 'no json here',
        },
      },
    ],
  ])('removes the directory when the agent fails as %s', async (_name, result, expected) => {
    const { seen, runClaude } = recording(result);
    const ctx = await createContext({
      runClaude,
      exec: noGit,
    });

    expect(await executeJob(directJob(), ctx)).toMatchObject({
      ok: false,
      ...expected,
      tokens_in: 40,
    });
    expect(existsSync(seen.cwd ?? '')).toBe(false);
  });

  it('removes the directory when the agent throws', async () => {
    let cwd = '';
    const ctx = await createContext({
      exec: noGit,
      runClaude: async (request) => {
        cwd = request.cwd;
        throw new Error('boom');
      },
    });

    expect(await executeJob(directJob(), ctx)).toMatchObject({
      ok: false,
      error_reason: 'unknown',
    });
    expect(cwd).not.toBe('');
    expect(existsSync(cwd)).toBe(false);
  });

  it.each([
    [
      'Write',
      {
        tools: [
          'Read',
          'Write',
        ],
      },
    ],
    [
      'Edit',
      {
        tools: [
          'Edit',
        ],
      },
    ],
    [
      'allow',
      {
        allow: [
          'src/**',
        ],
      },
    ],
    [
      'delete_allow',
      {
        delete_allow: [
          'src/**',
        ],
      },
    ],
    [
      'base_ref',
      {
        base_ref: 'main',
      },
    ],
  ])('refuses a payload with %s without calling the agent', async (_name, extra) => {
    const { seen, runClaude } = recording();
    const ctx = await createContext({
      runClaude,
      exec: noGit,
    });

    expect(await executeJob(directJob(extra), ctx)).toMatchObject({
      ok: false,
      error_reason: 'invalid_output',
    });
    expect(seen.calls).toBe(0);
    expect(ctx.lines.length).toBeGreaterThan(0);
  });

  it('passes timeout_s to Claude Code as timeoutMs', async () => {
    const { seen, runClaude } = recording();
    const ctx = await createContext({
      runClaude,
      exec: noGit,
    });

    await executeJob(
      directJob({
        timeout_s: 90,
      }),
      ctx,
    );

    expect(seen.timeoutMs).toBe(90_000);
  });

  it('leaves timeoutMs unset without timeout_s', async () => {
    const { seen, runClaude } = recording();
    const ctx = await createContext({
      runClaude,
      exec: noGit,
    });

    await executeJob(directJob(), ctx);

    expect(seen.timeoutMs).toBeUndefined();
  });
});

describe('parseAgentJson', () => {
  it.each([
    [
      '{"a":1}',
      {
        a: 1,
      },
    ],
    [
      'Here it is:\n```json\n{"a":1}\n```',
      {
        a: 1,
      },
    ],
    [
      '```json\n{"plan_md":"run:\\n```ts\\nfoo();\\n```\\ndone"}\n```',
      {
        plan_md: 'run:\n```ts\nfoo();\n```\ndone',
      },
    ],
    [
      'Done. {"a":1}',
      {
        a: 1,
      },
    ],
    [
      '[1,2]',
      null,
    ],
    [
      'not json',
      null,
    ],
  ])('parses %j', (text, expected) => {
    expect(parseAgentJson(text)).toEqual(expected);
  });
});

describe('publish', () => {
  const payload = {
    execution_id: 7,
    base_branch: 'main',
    title: 'feat: add file',
    body: 'Plan and summary',
  };

  it('commits, pushes and opens a pull request when there is none', async () => {
    const calls: string[][] = [];
    const exec = withFakeGh(
      (args) =>
        args[1] === 'list'
          ? {
              exitCode: 0,
              output: '',
            }
          : {
              exitCode: 0,
              output: 'https://github.test/pr/1',
            },
      calls,
    );
    const { ctx, origin, worktree } = await prepared({
      exec,
    });
    await writeFile(join(worktree, 'feature.txt'), 'x');

    const outcome = await executeJob(
      job('publish', {
        ...payload,
        comment: 'Ready for review',
      }),
      ctx,
    );

    expect(outcome).toMatchObject({
      ok: true,
      output: {
        pr_url: 'https://github.test/pr/1',
      },
    });
    expect(await gitIn(origin, 'log', '-1', '--format=%s', 'mergewright/task-1')).toBe(
      'feat: add file',
    );
    expect(calls.map((args) => args.slice(0, 2).join(' '))).toEqual([
      'pr list',
      'pr create',
      'pr comment',
    ]);
    expect(calls[0]).toEqual(
      expect.arrayContaining([
        '--head',
        'mergewright/task-1',
        '--state',
        'open',
      ]),
    );
    expect(calls[1]).toEqual(
      expect.arrayContaining([
        '--base',
        'main',
      ]),
    );
    expect(calls[1]).not.toContain('--draft');
  });

  it('edits the open pull request of the branch and skips the commit when nothing changed', async () => {
    const calls: string[][] = [];
    const exec = withFakeGh(
      () => ({
        exitCode: 0,
        output: 'https://github.test/pr/9',
      }),
      calls,
    );
    const { ctx, worktree } = await prepared({
      exec,
    });
    const head = await gitIn(worktree, 'rev-parse', 'HEAD');

    const outcome = await executeJob(job('publish', payload), ctx);

    expect(outcome).toMatchObject({
      ok: true,
      output: {
        pr_url: 'https://github.test/pr/9',
        head_sha: head,
      },
    });
    expect(calls.map((args) => args.slice(0, 2).join(' '))).toEqual([
      'pr list',
      'pr edit',
    ]);
  });

  it('writes the given files before the commit', async () => {
    const exec = withFakeGh((args) =>
      args[1] === 'list'
        ? {
            exitCode: 0,
            output: '',
          }
        : {
            exitCode: 0,
            output: 'https://github.test/pr/2',
          },
    );
    const { ctx, origin } = await prepared({
      exec,
    });

    const outcome = await executeJob(
      job('publish', {
        ...payload,
        files: {
          '.mergewright/plans/T-1.md': '# Plan\n',
        },
      }),
      ctx,
    );

    expect(outcome.ok).toBe(true);
    expect(await gitIn(origin, 'show', 'mergewright/task-1:.mergewright/plans/T-1.md')).toBe(
      '# Plan',
    );
  });

  it.each([
    [
      '../outside.md',
    ],
    [
      '/etc/passwd',
    ],
  ])('refuses to write %s', async (path) => {
    const ctx = await createContext();

    expect(
      await executeJob(
        job('publish', {
          ...payload,
          files: {
            [path]: 'x',
          },
        }),
        ctx,
      ),
    ).toEqual({
      ok: false,
      error_reason: 'invalid_output',
    });
  });

  it('refuses to write through a symlink that points outside the worktree', async () => {
    const { ctx, worktree } = await prepared({
      exec: withFakeGh(() => ({
        exitCode: 0,
        output: '',
      })),
    });
    const outside = await tempDir('mergewright-outside-');
    await symlink(outside, join(worktree, 'link'));
    await symlink(join(outside, 'target.md'), join(worktree, 'file-link.md'));

    for (const path of [
      'link/stolen.md',
      'link/new/stolen.md',
      'file-link.md',
    ]) {
      const outcome = await executeJob(
        job('publish', {
          ...payload,
          files: {
            [path]: 'x',
          },
        }),
        ctx,
      );

      expect(outcome).toMatchObject({
        ok: false,
        error_reason: 'invalid_output',
      });
    }
    expect(await readdir(outside)).toEqual([]);
  });

  it('reports a commit refused by a hook as commit_rejected, without pushing', async () => {
    const calls: string[][] = [];
    const exec = withFakeGh(
      () => ({
        exitCode: 0,
        output: '',
      }),
      calls,
    );
    const { ctx, origin, worktree } = await prepared({
      exec,
    });
    await writeFile(join(worktree, 'feature.txt'), 'x');
    const hook = join(worktree, '.git-hooks');
    await mkdir(hook, {
      recursive: true,
    });
    await writeFile(
      join(hook, 'commit-msg'),
      '#!/bin/sh\necho "subject must be type: subject"\nexit 1\n',
      {
        mode: 0o755,
      },
    );
    await gitIn(worktree, 'config', 'core.hooksPath', hook);

    const outcome = await executeJob(job('publish', payload), ctx);

    expect(outcome).toMatchObject({
      ok: false,
      error_reason: 'commit_rejected',
      output: {
        message: expect.stringContaining('subject must be type: subject'),
        hook: 'commit-msg',
      },
    });
    expect(calls).toEqual([]);
    expect(await gitIn(origin, 'branch', '--list', 'mergewright/task-1')).toBe('');
  });

  it('names pre-commit when the check on the files is what refused the commit', async () => {
    const { ctx, worktree } = await prepared();
    await writeFile(join(worktree, 'feature.txt'), 'x');
    const hook = join(worktree, '.git-hooks');
    await mkdir(hook, {
      recursive: true,
    });
    // The git command inside the hook writes to the same trace and must not be taken for the commit.
    await writeFile(
      join(hook, 'pre-commit'),
      '#!/bin/sh\ngit status --short\necho "docs are wrong"\nexit 1\n',
      {
        mode: 0o755,
      },
    );
    await gitIn(worktree, 'config', 'core.hooksPath', hook);

    const outcome = await executeJob(job('publish', payload), ctx);

    expect(outcome).toMatchObject({
      ok: false,
      error_reason: 'commit_rejected',
      output: {
        message: expect.stringContaining('docs are wrong'),
        hook: 'pre-commit',
      },
    });
  });

  it('refuses to publish from the base branch or a detached HEAD, without pushing', async () => {
    const calls: string[][] = [];
    const exec = withFakeGh(
      () => ({
        exitCode: 0,
        output: '',
      }),
      calls,
    );
    const { ctx, origin, worktree } = await prepared({
      exec,
    });
    await writeFile(join(worktree, 'feature.txt'), 'x');

    expect(
      await executeJob(
        job('publish', {
          ...payload,
          base_branch: 'mergewright/task-1',
        }),
        ctx,
      ),
    ).toMatchObject({
      ok: false,
      error_reason: 'invalid_output',
    });

    await gitIn(worktree, 'checkout', '--detach');
    expect(await executeJob(job('publish', payload), ctx)).toMatchObject({
      ok: false,
      error_reason: 'invalid_output',
    });
    expect(calls).toEqual([]);
    expect(await gitIn(origin, 'branch', '--list', 'mergewright/task-1')).toBe('');
    expect(await gitIn(origin, 'log', '-1', '--format=%s', 'main')).toBe('init');
  });

  it('refuses to commit a new file that holds a secret, without repeating it', async () => {
    const calls: string[][] = [];
    const exec = withFakeGh(
      () => ({
        exitCode: 0,
        output: '',
      }),
      calls,
    );
    const { ctx, origin, worktree } = await prepared({
      exec,
    });
    // Built in pieces so the pre-push scan does not flag this file.
    const token = [
      'ghp',
      '_',
      'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8',
    ].join('');
    await writeFile(join(worktree, 'notes.md'), `deploy with ${token}\n`);
    await writeFile(join(worktree, '.env'), 'APP_KEY=base64:abc\n');
    await writeFile(join(worktree, '.env.example'), 'APP_KEY=\n');
    await writeFile(join(worktree, 'fine.md'), 'nothing here\n');

    const outcome = await executeJob(job('publish', payload), ctx);

    expect(outcome).toMatchObject({
      ok: false,
      error_reason: 'invalid_output',
      output: {
        message: expect.stringContaining('notes.md'),
      },
    });
    expect(JSON.stringify(outcome)).not.toContain(token);
    expect(JSON.stringify(outcome)).toContain('.env,');
    expect(JSON.stringify(outcome)).not.toContain('.env.example');
    expect(JSON.stringify(outcome)).not.toContain('fine.md');
    expect(ctx.lines.join('\n')).not.toContain(token);
    expect(calls).toEqual([]);
    expect(await gitIn(origin, 'branch', '--list', 'mergewright/task-1')).toBe('');
  });

  it('refuses to commit a secret added to a tracked environment template', async () => {
    const { ctx, origin, worktree } = await prepared({
      exec: withFakeGh(() => ({
        exitCode: 0,
        output: '',
      })),
    });
    await writeFile(join(worktree, '.env.example'), 'APP_KEY=\n');
    await gitIn(worktree, 'add', '--all');
    await gitIn(worktree, 'commit', '--message', 'chore: add the template');
    // Built in pieces so the pre-push scan does not flag this file.
    const token = [
      'ghp',
      '_',
      'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8',
    ].join('');
    await writeFile(join(worktree, '.env.example'), `APP_KEY=\nGITHUB_TOKEN=${token}\n`);

    const outcome = await executeJob(job('publish', payload), ctx);

    expect(outcome).toMatchObject({
      ok: false,
      error_reason: 'invalid_output',
      output: {
        message: expect.stringContaining('.env.example'),
      },
    });
    expect(JSON.stringify(outcome)).not.toContain(token);
    expect(await gitIn(origin, 'branch', '--list', 'mergewright/task-1')).toBe('');
  });

  it('reports a failing gh as host_error', async () => {
    const exec = withFakeGh((args) =>
      args[1] === 'list'
        ? {
            exitCode: 0,
            output: '',
          }
        : {
            exitCode: 1,
            output: 'HTTP 403',
          },
    );
    const { ctx } = await prepared({
      exec,
    });

    expect(await executeJob(job('publish', payload), ctx)).toEqual({
      ok: false,
      error_reason: 'host_error',
    });
  });
});
