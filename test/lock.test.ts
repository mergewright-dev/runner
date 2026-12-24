import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createPaths } from '../src/config/paths.js';
import { AlreadyRunningError, acquireLock } from '../src/worker/lock.js';
import { tempDir } from './helpers.js';

const lockPath = async (): Promise<string> => join(await tempDir(), 'runner.lock');

/** The PID of a process that already ended. */
const deadPid = (): number =>
  spawnSync(process.execPath, [
    '-e',
    '',
  ]).pid;

/** The process that started the tests: alive for as long as they run, and not this process. */
const livePid = process.ppid;

describe('acquireLock', () => {
  it('writes the PID in the lock file of the runner folder', async () => {
    const home = await tempDir();
    const paths = createPaths(home);

    await acquireLock(paths.lock);

    expect(paths.lock).toBe(join(home, 'runner.lock'));
    expect((await readFile(paths.lock, 'utf8')).trim()).toBe(String(process.pid));
  });

  it('creates the runner folder when it does not exist yet', async () => {
    const path = join(await tempDir(), 'home', 'runner.lock');

    await acquireLock(path);

    expect(existsSync(path)).toBe(true);
  });

  it('refuses the lock held by a live process and leaves the file as it was', async () => {
    const path = await lockPath();
    await acquireLock(path, livePid);

    const second = acquireLock(path);

    await expect(second).rejects.toBeInstanceOf(AlreadyRunningError);
    await expect(second).rejects.toThrow(`PID ${livePid}`);
    await expect(second).rejects.toThrow('MERGEWRIGHT_HOME');
    expect((await readFile(path, 'utf8')).trim()).toBe(String(livePid));
  });

  it('takes over the lock of a dead process', async () => {
    const path = await lockPath();
    await writeFile(path, `${deadPid()}\n`);

    await acquireLock(path);

    expect((await readFile(path, 'utf8')).trim()).toBe(String(process.pid));
  });

  it.each([
    [
      'unreadable content',
      'not a pid',
    ],
    [
      'an empty file',
      '',
    ],
    [
      'the PID of this same process',
      `${process.pid}\n`,
    ],
  ])('treats %s as a dead lock', async (_name, content) => {
    const path = await lockPath();
    await writeFile(path, content);

    await acquireLock(path);

    expect((await readFile(path, 'utf8')).trim()).toBe(String(process.pid));
  });

  it('deletes the file on release, so the next start takes the lock', async () => {
    const path = await lockPath();
    const release = await acquireLock(path);

    await release();

    expect(existsSync(path)).toBe(false);
    await acquireLock(path);
    expect(existsSync(path)).toBe(true);
  });

  it('does not delete on release a lock that now belongs to another process', async () => {
    const path = await lockPath();
    const release = await acquireLock(path);
    await writeFile(path, `${livePid}\n`);

    await release();

    expect((await readFile(path, 'utf8')).trim()).toBe(String(livePid));
  });
});
