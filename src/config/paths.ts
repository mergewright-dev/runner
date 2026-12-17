import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

export type Paths = {
  home: string;
  config: string;
  /** Holds the PID of the `start` that is running in this folder. */
  lock: string;
  repo: (repoUrl: string) => string;
  /** The folder that holds the worktrees of the executions of this backend, one per execution id. */
  worktrees: string;
  worktree: (executionId: number) => string;
};

const shortHash = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 16);

/** `backendUrl` keeps apart the worktrees of backends that number their executions on their own. */
export const createPaths = (
  home = process.env.MERGEWRIGHT_HOME ?? join(homedir(), '.mergewright'),
  backendUrl = '',
): Paths => {
  const worktrees = join(home, 'worktrees', shortHash(backendUrl));

  return {
    home,
    config: join(home, 'config.json'),
    lock: join(home, 'runner.lock'),
    repo: (repoUrl) => join(home, 'repos', shortHash(repoUrl)),
    worktrees,
    worktree: (executionId) => join(worktrees, String(executionId)),
  };
};
