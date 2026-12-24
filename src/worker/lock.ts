import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export class AlreadyRunningError extends Error {
  constructor(
    readonly pid: number,
    home: string,
  ) {
    super(
      [
        `Another \`mergewright start\` is already running in ${home} (PID ${pid}).`,
        'Stop it first, or set MERGEWRIGHT_HOME to another folder to run a second runner.',
      ].join(' '),
    );
  }
}

export type ReleaseLock = () => Promise<void>;

const errorCode = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;

/** The PID written in the lock file, or null when the file is gone or does not hold one. */
const readPid = async (path: string): Promise<number | null> => {
  const raw = await readFile(path, 'utf8').catch(() => '');
  const pid = /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : 0;

  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
};

/** Signal 0 only checks the process: `EPERM` means it exists but belongs to another user. */
const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) === 'EPERM';
  }
};

/**
 * Writes the PID in the lock file, which only one live process can hold, and returns the function that releases it.
 * A lock left by a dead process, or by an earlier process with this same PID, is taken over.
 */
export const acquireLock = async (path: string, pid = process.pid): Promise<ReleaseLock> => {
  await mkdir(dirname(path), {
    recursive: true,
    mode: 0o700,
  });

  for (let attempt = 0; ; attempt++) {
    try {
      await writeFile(path, `${pid}\n`, {
        flag: 'wx',
        mode: 0o600,
      });
      break;
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') {
        throw error;
      }
      const owner = await readPid(path);
      if (owner !== null && owner !== pid && isAlive(owner)) {
        throw new AlreadyRunningError(owner, dirname(path));
      }
      if (attempt > 0) {
        throw error;
      }
      await rm(path, {
        force: true,
      });
    }
  }

  return async () => {
    if ((await readPid(path)) === pid) {
      await rm(path, {
        force: true,
      });
    }
  };
};
