import { randomUUID } from 'node:crypto';
import { createApi, UnauthorizedError } from '../api/client.js';
import { readConfig } from '../config/config.js';
import { createPaths, type Paths } from '../config/paths.js';
import { registerSecret } from '../mask/mask.js';
import { runClaude } from '../tools/claude.js';
import { exec, killActiveGroups } from '../tools/exec.js';
import { cleanWorktrees } from '../worker/cleanup.js';
import { acquireLock } from '../worker/lock.js';
import { runLoop } from '../worker/loop.js';
import { sleep } from '../worker/retry.js';
import { handleStopSignals } from '../worker/signals.js';
import { createUsageTracker } from '../worker/usage.js';
import { version } from './version.js';

export const start = async (paths: Paths): Promise<void> => {
  const config = await readConfig(paths.config);
  registerSecret(config.token);
  const releaseLock = await acquireLock(paths.lock);
  const stop = new AbortController();
  const kill = new AbortController();
  const usage = createUsageTracker(runClaude);

  handleStopSignals(process, stop, kill, console.log);
  // Whatever way the process ends, no job process is left behind writing to a worktree.
  process.once('exit', () => killActiveGroups('SIGKILL'));

  const api = createApi(config, fetch, randomUUID());
  const backendPaths = createPaths(paths.home, config.url);
  const print = (line: string) => console.log(`${new Date().toISOString()} ${line}`);

  try {
    await cleanWorktrees({
      api,
      paths: backendPaths,
      exec,
      print,
    });
    await runLoop(
      {
        api,
        version,
        paths: backendPaths,
        exec,
        runClaude: usage.runClaude,
        usage,
        sleep,
        print,
      },
      {
        stop: stop.signal,
        kill: kill.signal,
      },
    );
  } catch (error) {
    if (error instanceof UnauthorizedError) {
      console.error(error.message);
      process.exitCode = 1;
      return;
    }
    throw error;
  } finally {
    await releaseLock();
  }
};
