import { stat, writeFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { MissingConfigError, readConfig, writeConfig } from '../src/config/config.js';
import { createPaths } from '../src/config/paths.js';
import { tempDir } from './helpers.js';

describe('config', () => {
  it('writes a config only its owner can read and reads it back', async () => {
    const paths = createPaths(await tempDir());
    await writeConfig(paths.config, {
      url: 'https://mergewright.test',
      token: '1|secret',
    });

    expect(await readConfig(paths.config)).toEqual({
      url: 'https://mergewright.test',
      token: '1|secret',
    });
    expect((await stat(paths.config)).mode & 0o777).toBe(0o600);
  });

  it('explains how to log in when there is no config', async () => {
    const paths = createPaths(await tempDir());

    await expect(readConfig(paths.config)).rejects.toBeInstanceOf(MissingConfigError);
  });

  it('refuses an invalid URL', async () => {
    const paths = createPaths(await tempDir());

    await expect(
      writeConfig(paths.config, {
        url: 'not a url',
        token: 'x',
      }),
    ).rejects.toThrow();
  });

  it.each([
    [
      'http://localhost:8000',
    ],
    [
      'http://127.0.0.1',
    ],
    [
      'http://[::1]:8000',
    ],
    [
      'https://mergewright.test',
    ],
  ])('reads a hand-edited config with %s', async (url) => {
    const paths = createPaths(await tempDir());
    await writeFile(
      paths.config,
      JSON.stringify({
        url,
        token: 't',
      }),
    );

    expect((await readConfig(paths.config)).url).toBe(url);
  });

  it.each([
    [
      'http://mergewright.test',
    ],
    [
      'http://localhost.evil.test',
    ],
    [
      'ftp://x.test',
    ],
  ])('refuses a hand-edited config with %s', async (url) => {
    const paths = createPaths(await tempDir());
    await writeFile(
      paths.config,
      JSON.stringify({
        url,
        token: 't',
      }),
    );

    await expect(readConfig(paths.config)).rejects.toThrow(/https/);
  });
});
