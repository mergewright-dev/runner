import { describe, expect, it, vi } from 'vitest';
import { ApiError, ConflictError, createApi, UnauthorizedError } from '../src/api/client.js';

const config = {
  url: 'https://mergewright.test',
  token: '1|secret',
};

describe('createApi', () => {
  it('sends the token and the version, and maps 204 to no job', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(null, {
          status: 204,
        }),
    );

    expect(await createApi(config, fetchImpl).next('1.0.0')).toEqual({
      job: null,
      probe: false,
    });

    const [url, init] = fetchImpl.mock.calls[0] as unknown as [
      URL,
      RequestInit,
    ];
    expect(url.toString()).toBe('https://mergewright.test/api/runner/jobs/next');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer 1|secret');
    expect(init.body).toBe('{"version":"1.0.0"}');
  });

  it('sends the runner instance in every call', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(null, {
          status: 204,
        }),
    );
    const api = createApi(config, fetchImpl, 'instance-a');

    await api.next('1.0.0');
    await api.progress(7, [
      'working',
    ]);
    await api.result(7, {
      ok: true,
      duration_ms: 1,
      logs: [],
    });

    const sent = fetchImpl.mock.calls.map((call) => {
      const [url, init] = call as unknown as [
        URL,
        RequestInit,
      ];
      return [
        url.pathname,
        (init.headers as Record<string, string>)['X-Runner-Instance'],
      ];
    });
    expect(sent).toEqual([
      [
        '/api/runner/jobs/next',
        'instance-a',
      ],
      [
        '/api/runner/jobs/7/progress',
        'instance-a',
      ],
      [
        '/api/runner/jobs/7/result',
        'instance-a',
      ],
    ]);
  });

  it('does not send the instance header without an instance', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(null, {
          status: 204,
        }),
    );

    await createApi(config, fetchImpl).next('1.0.0');

    const [, init] = fetchImpl.mock.calls[0] as unknown as [
      URL,
      RequestInit,
    ];
    expect(init.headers).not.toHaveProperty('X-Runner-Instance');
  });

  it('returns the job envelope', async () => {
    const envelope = {
      id: 1,
      type: 'prepare',
      step: 'prepare',
      payload: {},
    };
    const api = createApi(config, async () => Response.json(envelope));

    expect(await api.next('1.0.0')).toEqual({
      job: envelope,
      probe: false,
    });
  });

  it('sends the usage with the job request and reads the probe header', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(null, {
          status: 204,
          headers: {
            'X-Usage-Probe': '1',
          },
        }),
    );
    const usage = {
      five_hour: {
        utilization: 0.4,
        resets_at: 1_800_000_000,
      },
    };

    expect(await createApi(config, fetchImpl).next('1.0.0', usage)).toEqual({
      job: null,
      probe: true,
    });

    const [, init] = fetchImpl.mock.calls[0] as unknown as [
      URL,
      RequestInit,
    ];
    expect(JSON.parse(String(init.body))).toEqual({
      version: '1.0.0',
      usage,
    });
  });

  it('answers a probe on the usage endpoint', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response('', {
          status: 200,
        }),
    );
    const usage = {
      seven_day: {
        utilization: 0.1,
        resets_at: 1_800_000_000,
      },
    };

    await createApi(config, fetchImpl).usage(usage);

    const [url, init] = fetchImpl.mock.calls[0] as unknown as [
      URL,
      RequestInit,
    ];
    expect(url.toString()).toBe('https://mergewright.test/api/runner/usage');
    expect(JSON.parse(String(init.body))).toEqual({
      usage,
    });
  });

  it('asks which worktrees can be removed and returns the ids', async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json({
        execution_ids: [
          2,
          9,
        ],
      }),
    );

    expect(
      await createApi(config, fetchImpl).removableWorktrees([
        2,
        5,
        9,
      ]),
    ).toEqual([
      2,
      9,
    ]);

    const [url, init] = fetchImpl.mock.calls[0] as unknown as [
      URL,
      RequestInit,
    ];
    expect(url.toString()).toBe('https://mergewright.test/api/runner/worktrees/removable');
    expect(JSON.parse(String(init.body))).toEqual({
      execution_ids: [
        2,
        5,
        9,
      ],
    });
  });

  it.each([
    [
      'a body that is not JSON',
      new Response('<html>', {
        status: 200,
      }),
    ],
    [
      'a body without the list',
      Response.json({
        ids: [
          2,
        ],
      }),
    ],
    [
      'ids that are not integers',
      Response.json({
        execution_ids: [
          '2',
        ],
      }),
    ],
  ])('refuses %s as the removable worktrees', async (_name, response) => {
    const api = createApi(config, async () => response);

    await expect(
      api.removableWorktrees([
        2,
      ]),
    ).rejects.toThrow('unexpected format');
  });

  it('maps 404 from a backend without the route to ApiError', async () => {
    const api = createApi(
      config,
      async () =>
        new Response('', {
          status: 404,
        }),
    );

    await expect(
      api.removableWorktrees([
        2,
      ]),
    ).rejects.toBeInstanceOf(ApiError);
  });

  it('keeps the start of the response body in the ApiError', async () => {
    const body = JSON.stringify({
      message: 'The logs.2 field must be a string.',
    });
    const api = createApi(
      config,
      async () =>
        new Response(body, {
          status: 422,
        }),
    );

    const error = await api
      .result(1, {
        ok: false,
        duration_ms: 1,
        logs: [],
      })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(422);
    expect((error as ApiError).body).toBe(body);
  });

  it('cuts a long response body', async () => {
    const api = createApi(
      config,
      async () =>
        new Response('x'.repeat(5000), {
          status: 422,
        }),
    );

    const error = await api.progress(1, []).catch((e: unknown) => e);

    expect((error as ApiError).body).toHaveLength(1000);
  });

  it.each([
    [
      401,
      UnauthorizedError,
    ],
    [
      409,
      ConflictError,
    ],
    [
      500,
      ApiError,
    ],
  ])('maps %i to %o', async (status, errorClass) => {
    const api = createApi(
      config,
      async () =>
        new Response('', {
          status,
        }),
    );

    await expect(api.progress(1, [])).rejects.toBeInstanceOf(errorClass);
  });
});
