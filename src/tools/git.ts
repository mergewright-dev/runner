import { type Exec, run } from './exec.js';

export const git = (execImpl: Exec, cwd: string, ...args: string[]): Promise<string> =>
  run(execImpl, 'git', args, { cwd });

export const gitSucceeds = async (
  execImpl: Exec,
  cwd: string,
  ...args: string[]
): Promise<boolean> => (await execImpl('git', args, { cwd })).exitCode === 0;

/** Lists the paths that differ from `base`, untracked files included. */
export const changedFiles = async (
  execImpl: Exec,
  cwd: string,
  base: string,
): Promise<string[]> => {
  await git(execImpl, cwd, 'add', '--intent-to-add', '--all');
  const names = await git(execImpl, cwd, 'diff', '--name-only', base);

  return names === '' ? [] : names.split('\n');
};
