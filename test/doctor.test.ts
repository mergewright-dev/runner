import { describe, expect, it } from 'vitest';
import { doctor, windowsWarning } from '../src/cli/doctor.js';
import { nodeRequirement } from '../src/cli/version.js';
import { writeConfig } from '../src/config/config.js';
import { createPaths } from '../src/config/paths.js';
import type { Exec } from '../src/tools/exec.js';
import { tempDir } from './helpers.js';

const minimum = Number(/(\d+)/.exec(nodeRequirement)?.[1]);

const fakeExec: Exec = async () => ({
  exitCode: 0,
  output: 'ok',
  timedOut: false,
});

const nodeLine = async (nodeVersion: string) => {
  const lines: string[] = [];
  const passed = await doctor(
    createPaths(await tempDir()),
    fakeExec,
    (line) => lines.push(line),
    nodeVersion,
  );

  return {
    passed,
    line: lines.find((line) => line.includes(' node:')),
  };
};

describe('doctor node check', () => {
  it('shows the version when it meets the engines range', async () => {
    const version = `${minimum}.1.0`;

    expect((await nodeLine(version)).line).toBe(`✓ node: ${version}`);
  });

  it('fails with an update hint when the version is older', async () => {
    const version = `${minimum - 1}.9.0`;
    const { passed, line } = await nodeLine(version);

    expect(passed).toBe(false);
    expect(line).toBe(`✗ node: found ${version}, update Node to ${nodeRequirement}`);
  });
});

describe('doctor platform warning', () => {
  const run = async (platform: NodeJS.Platform) => {
    const lines: string[] = [];
    const passed = await doctor(
      createPaths(await tempDir()),
      fakeExec,
      (line) => lines.push(line),
      `${minimum}.1.0`,
      fetch,
      platform,
    );

    return {
      passed,
      lines,
    };
  };

  it('warns on Windows without failing the check on its own', async () => {
    const { lines } = await run('win32');

    expect(lines[0]).toBe(`! platform: ${windowsWarning}`);
    expect(lines.filter((line) => line.startsWith('!'))).toHaveLength(1);
  });

  it.each([
    'darwin',
    'linux',
  ] as const)('says nothing on %s', async (platform) => {
    const { lines } = await run(platform);

    expect(lines.some((line) => line.includes('platform'))).toBe(false);
  });
});

const ok = {
  exitCode: 0,
  output: 'ok',
  timedOut: false,
};

/** Runs the doctor against a fake backend answering `status`, with `exec` overridable per command line. */
const runDoctor = async (
  status: number | 'down',
  exec: (line: string) => Partial<typeof ok> | undefined = () => undefined,
) => {
  const paths = createPaths(await tempDir());
  await writeConfig(paths.config, {
    url: 'https://mergewright.test',
    token: 'tok',
  });
  const lines: string[] = [];
  const fetchImpl = (async () => {
    if (status === 'down') {
      throw new TypeError('fetch failed');
    }

    return new Response(status === 200 ? '{"execution_ids":[]}' : '{}', {
      status,
    });
  }) as typeof fetch;
  const passed = await doctor(
    paths,
    async (command, args) => ({
      ...ok,
      ...exec(`${command} ${args.join(' ')}`),
    }),
    (line) => lines.push(line),
    `${minimum}.1.0`,
    fetchImpl,
  );

  return {
    passed,
    lines,
  };
};

describe('doctor environment checks', () => {
  it('passes when everything is in place', async () => {
    const { passed, lines } = await runDoctor(200);

    expect(passed).toBe(true);
    expect(lines).toContain('✓ backend: https://mergewright.test, token accepted');
    expect(lines).toContain('✓ claude login: logged in');
  });

  it.each([
    'user.name',
    'user.email',
  ])('fails when git %s is not set', async (key) => {
    const { passed, lines } = await runDoctor(200, (line) =>
      line === `git config ${key}`
        ? {
            exitCode: 1,
            output: '',
          }
        : undefined,
    );

    expect(passed).toBe(false);
    expect(lines.find((line) => line.startsWith(`✗ git ${key}`))).toContain(key);
  });

  it('fails when claude is not logged in', async () => {
    const { passed, lines } = await runDoctor(200, (line) =>
      line === 'claude auth status'
        ? {
            exitCode: 1,
          }
        : undefined,
    );

    expect(passed).toBe(false);
    expect(lines).toContain('✗ claude login: run `claude auth login`');
  });

  it('says when the token is refused', async () => {
    const { passed, lines } = await runDoctor(401);

    expect(passed).toBe(false);
    expect(lines.find((line) => line.startsWith('✗ backend'))).toContain('401');
  });

  it('says when the backend is unreachable', async () => {
    const { passed, lines } = await runDoctor('down');

    expect(passed).toBe(false);
    expect(lines.find((line) => line.startsWith('✗ backend'))).toContain('cannot reach');
  });

  it('says when the backend answers an error', async () => {
    const { lines } = await runDoctor(500);

    expect(lines.find((line) => line.startsWith('✗ backend'))).toContain('500');
  });
});
