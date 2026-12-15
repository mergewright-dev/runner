import { readConfig } from '../config/config.js';
import type { Paths } from '../config/paths.js';
import type { Exec } from '../tools/exec.js';
import { nodeRequirement } from './version.js';

type Check = { name: string; run: () => Promise<string> };

const command =
  (execImpl: Exec, name: string, args: string[], hint: string) => async (): Promise<string> => {
    const result = await execImpl(name, args).catch(() => null);
    if (result === null || result.exitCode !== 0) {
      throw new Error(hint);
    }

    return result.output.split('\n')[0] ?? '';
  };

const minimumMajor = (range: string): number => Number(/(\d+)/.exec(range)?.[1] ?? 0);

const nodeCheck = (current: string) => async (): Promise<string> => {
  if (Number(current.split('.')[0]) < minimumMajor(nodeRequirement)) {
    throw new Error(`found ${current}, update Node to ${nodeRequirement}`);
  }

  return current;
};

/** Prints one line per check and returns whether all passed. */
export const doctor = async (
  paths: Paths,
  execImpl: Exec,
  print = console.log,
  nodeVersion = process.versions.node,
): Promise<boolean> => {
  const checks: Check[] = [
    { name: 'node', run: nodeCheck(nodeVersion) },
    { name: 'config', run: async () => (await readConfig(paths.config)).url },
    { name: 'git', run: command(execImpl, 'git', ['--version'], 'install git') },
    {
      name: 'gh',
      run: command(
        execImpl,
        'gh',
        ['auth', 'status'],
        'install the GitHub CLI and run `gh auth login`',
      ),
    },
    {
      name: 'claude',
      run: command(execImpl, 'claude', ['--version'], 'install Claude Code and log in'),
    },
  ];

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
