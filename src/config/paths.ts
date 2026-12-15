import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

export type Paths = {
  home: string;
  config: string;
  repo: (repoUrl: string) => string;
  worktree: (executionId: number) => string;
};

const shortHash = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 16);

/** `backendUrl` keeps apart the worktrees of backends that number their executions on their own. */
export const createPaths = (
  home = process.env.MERGEWRIGHT_HOME ?? join(homedir(), '.mergewright'),
  backendUrl = '',
): Paths => ({
  home,
  config: join(home, 'config.json'),
  repo: (repoUrl) => join(home, 'repos', shortHash(repoUrl)),
  worktree: (executionId) => join(home, 'worktrees', shortHash(backendUrl), String(executionId)),
});
