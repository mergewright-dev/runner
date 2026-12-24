import { mkdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { logout } from '../src/cli/logout.js';
import { writeConfig } from '../src/config/config.js';
import { createPaths } from '../src/config/paths.js';
import { tempDir } from './helpers.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('logout', () => {
  it('deletes only the config, keeping clones and worktrees', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const dir = await tempDir();
    const paths = createPaths(dir);
    await writeConfig(paths.config, {
      url: 'https://mergewright.test',
      token: '1|secret',
    });
    const markers = [
      join(dir, 'repos', 'abc', 'marker'),
      join(dir, 'worktrees', 'x', '1', 'marker'),
    ];
    for (const marker of markers) {
      await mkdir(join(marker, '..'), {
        recursive: true,
      });
      await writeFile(marker, 'keep');
    }

    await logout(paths);

    await expect(stat(paths.config)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    for (const marker of markers) {
      expect((await stat(marker)).isFile()).toBe(true);
    }
  });

  it('says there is no login when there is no config', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const paths = createPaths(await tempDir());

    await expect(logout(paths)).resolves.toBeUndefined();

    expect(log).toHaveBeenCalledWith('Not logged in: no config found.');
  });

  it('respects MERGEWRIGHT_HOME', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const dir = await tempDir();
    vi.stubEnv('MERGEWRIGHT_HOME', dir);
    const paths = createPaths();
    await writeConfig(paths.config, {
      url: 'https://mergewright.test',
      token: '1|secret',
    });

    await logout(paths);

    expect(paths.config.startsWith(dir)).toBe(true);
    await expect(stat(join(dir, 'config.json'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });
});
