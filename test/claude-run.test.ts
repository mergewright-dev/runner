import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createPaths } from '../src/config/paths.js';
import { agentTimeoutMs, runClaude } from '../src/tools/claude.js';
import { tempDir } from './helpers.js';

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);

    return true;
  } catch {
    return false;
  }
};

const waitFor = async (check: () => Promise<boolean>): Promise<void> => {
  for (let tries = 0; tries < 100 && !(await check()); tries++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};

describe('runClaude with a fake claude', () => {
  const originalPath = process.env.PATH;
  let bin: string;
  let work: string;

  /** A `claude` that starts a grandchild, records its PID and then runs `after`. */
  const fakeClaude = async (before: string, after: string) => {
    await writeFile(
      join(bin, 'claude'),
      `#!/bin/sh\ncat > /dev/null\n${before}\nsleep 300 &\necho $! > "${join(work, 'child.pid')}"\n${after}\nwait\n`,
    );
    await chmod(join(bin, 'claude'), 0o755);
  };

  const request = (overrides = {}) => ({
    cwd: work,
    prompt: 'go',
    tools: [
      'Read',
    ],
    maxTokens: 1_000,
    signal: new AbortController().signal,
    onLine: () => {},
    ...overrides,
  });

  const childGone = async (): Promise<boolean> => {
    const pid = Number((await readFile(join(work, 'child.pid'), 'utf8')).trim());
    await waitFor(async () => !alive(pid));

    return !alive(pid);
  };

  beforeEach(async () => {
    bin = await tempDir('mergewright-bin-');
    work = await tempDir('mergewright-work-');
    process.env.PATH = `${bin}:${originalPath}`;
  });

  afterEach(() => {
    process.env.PATH = originalPath;
  });

  it('hands Claude an argv that does not deny the worktree under ~/.mergewright', async () => {
    const originalHome = process.env.HOME;
    const home = await tempDir('mergewright-home-');
    const paths = createPaths(join(home, '.mergewright'), 'https://backend.test');
    const cwd = paths.worktree(1);
    await mkdir(cwd, {
      recursive: true,
    });
    await writeFile(
      join(bin, 'claude'),
      `#!/bin/sh\ncat > /dev/null\nfor a in "$@"; do echo "$a"; done > "${join(work, 'argv.txt')}"\necho '{"type":"result","subtype":"success","result":"ok"}'\n`,
    );
    await chmod(join(bin, 'claude'), 0o755);
    process.env.HOME = home;
    try {
      const outcome = await runClaude(
        request({
          cwd,
          tools: [
            'Read',
            'Grep',
            'Glob',
            'Edit',
          ],
          secrets: [
            paths.config,
            paths.lock,
          ],
        }),
      );
      expect(outcome.status).toBe('completed');
    } finally {
      process.env.HOME = originalHome;
    }
    const argv = (await readFile(join(work, 'argv.txt'), 'utf8')).split('\n');
    const denied = argv[argv.indexOf('--disallowed-tools') + 1]?.split(',') ?? [];

    expect(denied.some((rule) => /\.mergewright\/\*\*\)$/.test(rule))).toBe(false);
    expect(denied).toContain(`Read(/${paths.config})`);
    expect(denied).toContain(`Glob(/${paths.lock})`);
  });

  it('stops the whole group when the time limit passes', async () => {
    await fakeClaude('', '');

    const outcome = await runClaude(
      request({
        timeoutMs: 600,
      }),
    );

    expect(outcome).toMatchObject({
      status: 'failed',
      message: expect.stringContaining('time'),
    });
    expect(await childGone()).toBe(true);
  });

  it('stops the whole group when the token budget is exceeded', async () => {
    const big = JSON.stringify({
      type: 'assistant',
      message: {
        id: 'm1',
        usage: {
          input_tokens: 5_000,
          output_tokens: 1,
        },
        content: [],
      },
    });
    await fakeClaude('', `echo '${big}'`);

    const outcome = await runClaude(
      request({
        timeoutMs: 20_000,
      }),
    );

    expect(outcome).toMatchObject({
      status: 'budget_exceeded',
    });
    expect(await childGone()).toBe(true);
  });

  it('stops the whole group on cancel, even for a child that ignores SIGTERM', async () => {
    await fakeClaude('trap "" TERM', '');
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 500);

    const outcome = await runClaude(
      request({
        signal: controller.signal,
        timeoutMs: 20_000,
      }),
    );

    expect(outcome.status).toBe('failed');
    expect(await childGone()).toBe(true);
  }, 20_000);
});

describe('agentTimeoutMs', () => {
  it('defaults to 60 minutes and reads the runner environment variable', () => {
    expect(agentTimeoutMs({})).toBe(60 * 60_000);
    expect(
      agentTimeoutMs({
        MERGEWRIGHT_AGENT_TIMEOUT_MINUTES: '5',
      }),
    ).toBe(5 * 60_000);
    expect(
      agentTimeoutMs({
        MERGEWRIGHT_AGENT_TIMEOUT_MINUTES: 'abc',
      }),
    ).toBe(60 * 60_000);
    expect(
      agentTimeoutMs({
        MERGEWRIGHT_AGENT_TIMEOUT_MINUTES: '-1',
      }),
    ).toBe(60 * 60_000);
  });
});
