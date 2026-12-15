import { type Exec, run } from './exec.js';

export const git = (execImpl: Exec, cwd: string, ...args: string[]): Promise<string> =>
  run(execImpl, 'git', args, { cwd });

/** Like `git`, with the output whole: for a diff or a list the backend reads from the start. */
export const gitFull = (execImpl: Exec, cwd: string, ...args: string[]): Promise<string> =>
  run(execImpl, 'git', args, { cwd, full: true });

export const gitSucceeds = async (
  execImpl: Exec,
  cwd: string,
  ...args: string[]
): Promise<boolean> => (await execImpl('git', args, { cwd })).exitCode === 0;

const names = (text: string): string[] => (text === '' ? [] : text.split('\n'));

/**
 * Lists the paths that differ from `base`, untracked files included. It never touches the index:
 * during an open merge, `git add` would mark the files in conflict as resolved.
 */
export const changedFiles = async (
  execImpl: Exec,
  cwd: string,
  base: string,
): Promise<string[]> => {
  const tracked = names(await gitFull(execImpl, cwd, 'diff', '--name-only', base));
  const untracked = names(
    await gitFull(execImpl, cwd, 'ls-files', '--others', '--exclude-standard'),
  );

  return [...new Set([...tracked, ...untracked])].sort();
};
