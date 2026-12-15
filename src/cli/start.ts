import { createApi, UnauthorizedError } from '../api/client.js';
import { readConfig } from '../config/config.js';
import { createPaths, type Paths } from '../config/paths.js';
import { runClaude } from '../tools/claude.js';
import { exec } from '../tools/exec.js';
import { runLoop } from '../worker/loop.js';
import { sleep } from '../worker/retry.js';
import { createUsageTracker } from '../worker/usage.js';
import { version } from './version.js';

export const start = async (paths: Paths): Promise<void> => {
  const config = await readConfig(paths.config);
  const stop = new AbortController();
  const kill = new AbortController();
  const usage = createUsageTracker(runClaude);

  process.on('SIGINT', () => {
    if (stop.signal.aborted) {
      console.log('\nkilling the current job');
      kill.abort();
      return;
    }
    console.log('\nfinishing the current job, then stopping (Ctrl+C again to kill it)');
    stop.abort();
  });

  try {
    await runLoop(
      {
        api: createApi(config),
        version,
        paths: createPaths(paths.home, config.url),
        exec,
        runClaude: usage.runClaude,
        usage,
        sleep,
        print: (line) => console.log(`${new Date().toISOString()} ${line}`),
      },
      { stop: stop.signal, kill: kill.signal },
    );
  } catch (error) {
    if (error instanceof UnauthorizedError) {
      console.error(error.message);
      process.exitCode = 1;
      return;
    }
    throw error;
  }
};
