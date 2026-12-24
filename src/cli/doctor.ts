import { ApiError, UnauthorizedError } from '../api/client.js';
import { readConfig } from '../config/config.js';
import type { Paths } from '../config/paths.js';
import type { Exec } from '../tools/exec.js';
import { checkBackend } from './login.js';
import { nodeRequirement } from './version.js';

type Check = {
  name: string;
  run: () => Promise<string>;
};

const command =
  (execImpl: Exec, name: string, args: string[], hint: string) => async (): Promise<string> => {
    const result = await execImpl(name, args).catch(() => null);
    if (result === null || result.exitCode !== 0) {
      throw new Error(hint);
    }

    return result.output.split('\n')[0] ?? '';
  };

const gitIdentity =
  (execImpl: Exec, key: 'user.name' | 'user.email') => async (): Promise<string> => {
    const result = await execImpl('git', [
      'config',
      key,
    ]).catch(() => null);
    const value = result?.exitCode === 0 ? result.output.split('\n')[0]?.trim() : '';
    if (!value) {
      throw new Error(`run \`git config --global ${key} "<value>"\`; the runner commits with it`);
    }

    return value;
  };

const backendCheck = (configPath: string, fetchImpl: typeof fetch) => async (): Promise<string> => {
  const config = await readConfig(configPath);
  try {
    await checkBackend(config, fetchImpl);
  } catch (error) {
    if (error instanceof UnauthorizedError) {
      throw new Error('the token was refused (401); run `mergewright login` with a new one');
    }
    if (error instanceof ApiError) {
      throw new Error(`${config.url} answered an error: ${error.message}`);
    }
    const cause = error instanceof Error ? error.message : String(error);

    throw new Error(`cannot reach ${config.url} (${cause})`);
  }

  return `${config.url}, token accepted`;
};

const minimumMajor = (range: string): number => Number(/(\d+)/.exec(range)?.[1] ?? 0);

const nodeCheck = (current: string) => async (): Promise<string> => {
  if (Number(current.split('.')[0]) < minimumMajor(nodeRequirement)) {
    throw new Error(`found ${current}, update Node to ${nodeRequirement}`);
  }

  return current;
};

export const windowsWarning = 'macOS and Linux are supported; Windows is experimental and untested';

/** Prints one line per check and returns whether all passed; a `!` line is a warning and does not count. */
export const doctor = async (
  paths: Paths,
  execImpl: Exec,
  print = console.log,
  nodeVersion = process.versions.node,
  fetchImpl: typeof fetch = fetch,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> => {
  const checks: Check[] = [
    {
      name: 'node',
      run: nodeCheck(nodeVersion),
    },
    {
      name: 'config',
      run: async () => (await readConfig(paths.config)).url,
    },
    {
      name: 'git',
      run: command(
        execImpl,
        'git',
        [
          '--version',
        ],
        'install git',
      ),
    },
    {
      name: 'git user.name',
      run: gitIdentity(execImpl, 'user.name'),
    },
    {
      name: 'git user.email',
      run: gitIdentity(execImpl, 'user.email'),
    },
    {
      name: 'gh',
      run: command(
        execImpl,
        'gh',
        [
          'auth',
          'status',
        ],
        'install the GitHub CLI and run `gh auth login`',
      ),
    },
    {
      name: 'claude',
      run: command(
        execImpl,
        'claude',
        [
          '--version',
        ],
        'install Claude Code',
      ),
    },
    {
      name: 'claude login',
      run: async () => {
        await command(
          execImpl,
          'claude',
          [
            'auth',
            'status',
          ],
          'run `claude auth login`',
        )();

        return 'logged in';
      },
    },
    {
      name: 'backend',
      run: backendCheck(paths.config, fetchImpl),
    },
  ];

  // A warning, not a failure: it never changes the result.
  if (platform === 'win32') {
    print(`! platform: ${windowsWarning}`);
  }

  let allPassed = true;
  for (const check of checks) {
    try {
      print(`✓ ${check.name}: ${await check.run()}`);
    } catch (error) {
      allPassed = false;
      print(`✗ ${check.name}: ${error instanceof Error ? error.message : error}`);
    }
  }

  return allPassed;
};
