import { readFile, stat } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { login } from '../src/cli/login.js';
import { createPaths } from '../src/config/paths.js';
import { tempDir } from './helpers.js';

const servers: Server[] = [];
afterEach(() => Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r)))));

/** A fake backend answering `worktrees/removable` with `status`; records the Authorization header. */
const fakeBackend = async (status: number) => {
  const seen: string[] = [];
  const server = createServer((request, response) => {
    seen.push(`${request.url} ${request.headers.authorization}`);
    response.writeHead(status, {
      'Content-Type': 'application/json',
    });
    response.end(status === 200 ? '{"execution_ids":[]}' : '{}');
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));

  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    seen,
  };
};

const run = async (
  url: string,
  options: Parameters<typeof login>[1] = {
    url,
  },
  deps: Parameters<typeof login>[2] = {},
) => {
  const paths = createPaths(await tempDir());
  const lines: string[] = [];
  const result = await login(
    paths,
    {
      ...options,
      url,
    },
    {
      print: (l) => lines.push(l),
      ...deps,
    },
  )
    .then(() => null)
    .catch((error: Error) => error);

  return {
    paths,
    lines,
    error: result,
  };
};

describe('login', () => {
  it('saves a token the backend accepts, with the owner-only permission', async () => {
    const backend = await fakeBackend(200);
    const { paths, lines, error } = await run(backend.url, {
      url: '',
      token: 'abc',
    });

    expect(error).toBeNull();
    expect(JSON.parse(await readFile(paths.config, 'utf8'))).toEqual({
      url: backend.url,
      token: 'abc',
    });
    expect((await stat(paths.config)).mode & 0o777).toBe(0o600);
    expect(backend.seen).toEqual([
      '/api/runner/worktrees/removable Bearer abc',
    ]);
    expect(lines.some((line) => line.includes('shell history'))).toBe(true);
    expect(lines.some((line) => line.includes('not verified'))).toBe(false);
  });

  it('reads the token from stdin, without warning about the shell history', async () => {
    const backend = await fakeBackend(200);
    const { paths, lines } = await run(
      backend.url,
      {
        url: '',
        tokenStdin: true,
      },
      {
        readStdin: async () => '  from-stdin\n',
      },
    );

    expect(JSON.parse(await readFile(paths.config, 'utf8')).token).toBe('from-stdin');
    expect(lines.some((line) => line.includes('shell history'))).toBe(false);
  });

  it('reads the token from MERGEWRIGHT_TOKEN', async () => {
    const backend = await fakeBackend(200);
    const { paths } = await run(
      backend.url,
      {
        url: '',
      },
      {
        env: {
          MERGEWRIGHT_TOKEN: 'from-env',
        },
      },
    );

    expect(JSON.parse(await readFile(paths.config, 'utf8')).token).toBe('from-env');
  });

  it('prefers stdin, then --token, then the environment', async () => {
    const backend = await fakeBackend(200);
    const env = {
      MERGEWRIGHT_TOKEN: 'env',
    };
    const both = await run(
      backend.url,
      {
        url: '',
        tokenStdin: true,
        token: 'flag',
      },
      {
        env,
        readStdin: async () => 'stdin',
      },
    );
    const flag = await run(
      backend.url,
      {
        url: '',
        token: 'flag',
      },
      {
        env,
      },
    );

    expect(JSON.parse(await readFile(both.paths.config, 'utf8')).token).toBe('stdin');
    expect(JSON.parse(await readFile(flag.paths.config, 'utf8')).token).toBe('flag');
  });

  it('fails when no token is given anywhere, saving nothing', async () => {
    const backend = await fakeBackend(200);
    const { paths, error } = await run(
      backend.url,
      {
        url: '',
      },
      {
        env: {},
      },
    );

    expect(error?.message).toContain('--token-stdin');
    await expect(readFile(paths.config, 'utf8')).rejects.toThrow();
  });

  it('refuses a token the backend rejects with 401 and saves nothing', async () => {
    const backend = await fakeBackend(401);
    const { paths, error } = await run(backend.url, {
      url: '',
      token: 'bad',
    });

    expect(error?.message).toContain('401');
    await expect(readFile(paths.config, 'utf8')).rejects.toThrow();
  });

  it('saves and warns when the backend answers an error that is not a 401', async () => {
    const backend = await fakeBackend(500);
    const { paths, lines, error } = await run(backend.url, {
      url: '',
      token: 't',
    });

    expect(error).toBeNull();
    expect(await readFile(paths.config, 'utf8')).toContain('"t"');
    expect(lines.some((line) => line.includes('not verified'))).toBe(true);
  });

  it('saves and warns when the backend is unreachable', async () => {
    const backend = await fakeBackend(200);
    await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
    const { paths, lines, error } = await run(backend.url, {
      url: '',
      token: 't',
    });

    expect(error).toBeNull();
    expect(await readFile(paths.config, 'utf8')).toContain('"t"');
    expect(lines.some((line) => line.includes('not verified'))).toBe(true);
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
    [
      'nope',
    ],
  ])('refuses %s and saves nothing', async (url) => {
    const { paths, error } = await run(url, {
      url,
      token: 't',
    });

    expect(error).not.toBeNull();
    await expect(readFile(paths.config, 'utf8')).rejects.toThrow();
  });
});
