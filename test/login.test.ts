import { readFile } from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { login } from '../src/cli/login.js';
import { createPaths } from '../src/config/paths.js';
import { tempDir } from './helpers.js';

afterEach(() => vi.restoreAllMocks());

describe('login', () => {
  it.each([
    ['https://mergewright.test'],
    ['http://localhost:8000'],
    ['http://127.0.0.1'],
    ['http://[::1]:8000'],
  ])('saves %s', async (url) => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const paths = createPaths(await tempDir());
    await login(paths, { url, token: 't' });

    expect(await readFile(paths.config, 'utf8')).toContain(url);
  });

  it.each([
    ['http://mergewright.test'],
    ['http://localhost.evil.test'],
    ['ftp://x.test'],
    ['nope'],
  ])('refuses %s and saves nothing', async (url) => {
    const paths = createPaths(await tempDir());

    await expect(login(paths, { url, token: 't' })).rejects.toThrow();
    await expect(readFile(paths.config, 'utf8')).rejects.toThrow();
  });
});
