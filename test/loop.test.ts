import { describe, expect, it, vi } from 'vitest';
import { ApiError, ConflictError, type RunnerApi, UnauthorizedError } from '../src/api/client.js';
import { createPaths } from '../src/config/paths.js';
import type { JobEnvelope, JobOutcome, ResultBody } from '../src/jobs/types.js';
import { exec } from '../src/tools/exec.js';
import {
  FAST_POLL_INTERVAL_MS,
  FAST_POLLS_AFTER_RESULT,
  type LoopDeps,
  logLines,
  MAX_LOG_LINE_CHARS,
  MAX_LOG_LINES,
  POLL_INTERVAL_MS,
  PROGRESS_INTERVAL_MS,
  runLoop,
} from '../src/worker/loop.js';
import {
  describeFailure,
  MAX_BACKOFF_MS,
  NOT_FOUND_RETRY_MS,
  withRetry,
} from '../src/worker/retry.js';
import { notCalledClaude } from './helpers.js';

const job: JobEnvelope = {
  id: 5,
  type: 'checks',
  step: 'checks',
  payload: {},
};

/** What the `fetch` of Node throws when nothing answers on the backend port. */
const connectionRefused = (): TypeError =>
  new TypeError('fetch failed', {
    cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8000'), {
      code: 'ECONNREFUSED',
    }),
  });

const setup = (overrides: Partial<RunnerApi> = {}, execute?: LoopDeps['execute']) => {
  const stop = new AbortController();
  const kill = new AbortController();
  const results: ResultBody[] = [];
  const queue: (JobEnvelope | null)[] = [
    job,
  ];
  const api: RunnerApi = {
    next: vi.fn(async () => {
      const next = queue.shift() ?? null;
      if (next === null) {
        stop.abort();
      }
      return {
        job: next,
        probe: false,
      };
    }),
    usage: vi.fn(async () => {}),
    progress: vi.fn(async () => {}),
    result: vi.fn(async (_id, body) => {
      results.push(body);
    }),
    removableWorktrees: vi.fn(async () => []),
    ...overrides,
  };
  const deps: LoopDeps = {
    api,
    version: '1.2.3',
    paths: createPaths('/nonexistent'),
    exec,
    runClaude: notCalledClaude,
    sleep: async () => {},
    print: () => {},
    execute:
      execute ??
      (async (_job, ctx): Promise<JobOutcome> => {
        ctx.log('using token ghp_abcdefghijklmnopqrstuvwxyz0123');
        return {
          ok: true,
          output: {
            secret: 'Bearer abc',
          },
        };
      }),
  };

  return {
    deps,
    stopper: {
      stop: stop.signal,
      kill: kill.signal,
    },
    stop,
    kill,
    api,
    results,
  };
};

describe('runLoop', () => {
  it('runs a job and sends a masked result with its duration and logs', async () => {
    const { deps, stopper, api, results } = setup();

    await runLoop(deps, stopper);

    expect(api.next).toHaveBeenCalledWith('1.2.3', undefined);
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      ok: true,
      output: {
        secret: 'Bearer ***',
      },
      logs: [
        'using token ***',
      ],
    });
    expect(results[0]?.duration_ms).toBeGreaterThanOrEqual(0);
  });

  it('stops for good on 401', async () => {
    const { deps, stopper } = setup({
      next: async () => {
        throw new UnauthorizedError();
      },
    });

    await expect(runLoop(deps, stopper)).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it('keeps going when the backend refuses a result with 409', async () => {
    const { deps, stopper } = setup({
      result: async () => {
        throw new ConflictError();
      },
    });

    await expect(runLoop(deps, stopper)).resolves.toBeUndefined();
  });

  it('keeps going when the backend refuses a result with 422: prints the body and marks the job failed', async () => {
    const lines: string[] = [];
    const sent: ResultBody[] = [];
    const { deps, stopper } = setup({
      result: async (_id, body) => {
        if (body.ok) {
          throw new ApiError(422, 'Backend answered 422', 'logs.1 must be a string');
        }
        sent.push(body);
      },
    });
    deps.print = (line) => lines.push(line);

    await expect(runLoop(deps, stopper)).resolves.toBeUndefined();

    expect(lines).toContain('job #5 result refused (422): logs.1 must be a string');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      ok: false,
      error_reason: 'unknown',
    });
  });

  it('keeps going when marking the job failed is refused too', async () => {
    const lines: string[] = [];
    const { deps, stopper, api } = setup({
      result: vi.fn(async () => {
        throw new ApiError(422, 'Backend answered 422', 'invalid');
      }),
    });
    deps.print = (line) => lines.push(line);

    await expect(runLoop(deps, stopper)).resolves.toBeUndefined();

    expect(api.result).toHaveBeenCalledTimes(2);
    expect(lines.some((line) => line.includes('could not be marked as failed'))).toBe(true);
  });

  it('stops for good on 401 when sending the result', async () => {
    const { deps, stopper } = setup({
      result: async () => {
        throw new UnauthorizedError();
      },
    });

    await expect(runLoop(deps, stopper)).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it('sends no result for a job killed with the second Ctrl+C', async () => {
    const { deps, stopper, results, kill } = setup({}, async () => {
      kill.abort();
      return {
        ok: false,
        error_reason: 'unknown',
      };
    });

    await runLoop(deps, stopper);

    expect(results).toEqual([]);
  });

  it('sends the logs in batches the backend accepts', async () => {
    const { deps, stopper, api, results } = setup({}, async (_job, ctx) => {
      for (let line = 0; line < MAX_LOG_LINES + 2; line++) {
        ctx.log(`line ${line}`);
      }
      return {
        ok: true,
        output: {},
      };
    });

    await runLoop(deps, stopper);

    expect(api.progress).toHaveBeenCalledTimes(1);
    expect(vi.mocked(api.progress).mock.calls[0]?.[1]).toHaveLength(MAX_LOG_LINES);
    expect(results[0]?.logs).toEqual([
      `line ${MAX_LOG_LINES}`,
      `line ${MAX_LOG_LINES + 1}`,
    ]);
  });

  it('says why the backend is unreachable and when it is back', async () => {
    const { deps, stopper, api, results, stop } = setup();
    const printed: string[] = [];
    const waits: number[] = [];
    let calls = 0;
    api.next = vi.fn(async () => {
      calls++;
      if (calls <= 2) {
        throw connectionRefused();
      }
      if (calls === 3) {
        return {
          job,
          probe: false,
        };
      }
      stop.abort();

      return {
        job: null,
        probe: false,
      };
    });
    deps.print = (line) => printed.push(line);
    deps.sleep = async (ms) => void waits.push(ms);

    await runLoop(deps, stopper);

    const outage = printed.filter((line) => line.startsWith('backend '));
    expect(outage).toEqual([
      'backend unreachable (ECONNREFUSED); retrying in 1s',
      'backend unreachable (ECONNREFUSED); retrying in 2s',
      'backend reachable again',
    ]);
    expect(printed.indexOf('backend reachable again')).toBeLessThan(
      printed.indexOf('job #5 checks (checks) started'),
    );
    expect(printed.some((line) => line.includes('fetch failed'))).toBe(false);
    expect(waits.slice(0, 2)).toEqual([
      1000,
      2000,
    ]);
    expect(results).toHaveLength(1);
  });

  it('does not say the backend is back when it never went away', async () => {
    const { deps, stopper } = setup();
    const printed: string[] = [];
    deps.print = (line) => printed.push(line);

    await runLoop(deps, stopper);

    expect(printed).not.toContain('backend reachable again');
  });

  it('stops for good on 401 after the backend was unreachable', async () => {
    const { deps, stopper, api } = setup();
    const printed: string[] = [];
    let calls = 0;
    api.next = vi.fn(async () => {
      if (calls++ === 0) {
        throw connectionRefused();
      }
      throw new UnauthorizedError();
    });
    deps.print = (line) => printed.push(line);

    await expect(runLoop(deps, stopper)).rejects.toBeInstanceOf(UnauthorizedError);
    expect(printed).toContain('backend unreachable (ECONNREFUSED); retrying in 1s');
    expect(printed).not.toContain('backend reachable again');
  });

  it('asks for a job again when jobs/next answers 404 during a deploy', async () => {
    const { deps, stopper, api, results, stop } = setup();
    const printed: string[] = [];
    let calls = 0;
    api.next = vi.fn(async () => {
      calls++;
      if (calls === 1) {
        throw new ApiError(404, 'Backend answered 404 on jobs/next');
      }
      if (calls === 2) {
        return {
          job,
          probe: false,
        };
      }
      stop.abort();

      return {
        job: null,
        probe: false,
      };
    });
    deps.print = (line) => printed.push(line);

    await runLoop(deps, stopper);

    expect(printed.filter((line) => line.startsWith('backend '))).toEqual([
      'backend unreachable (Backend answered 404 on jobs/next); retrying in 1s',
      'backend reachable again',
    ]);
    expect(results).toHaveLength(1);
  });

  it('sends the same result again when the first try answers 404', async () => {
    const sent: ResultBody[] = [];
    const { deps, stopper, api } = setup({
      result: vi.fn(async (_id, body) => {
        sent.push(body);
        if (sent.length === 1) {
          throw new ApiError(404, 'Backend answered 404 on jobs/5/result');
        }
      }),
    });
    const printed: string[] = [];
    deps.print = (line) => printed.push(line);

    await runLoop(deps, stopper);

    expect(sent).toHaveLength(2);
    expect(sent[1]).toBe(sent[0]);
    expect(sent[0]).toMatchObject({
      ok: true,
      logs: [
        'using token ***',
      ],
    });
    expect(printed).toContain('backend reachable again');
    expect(printed).toContain('job #5 done');
    expect(api.next).toHaveBeenCalledTimes(2);
  });

  it('stops the job on a 401 in the heartbeat and ends the runner once the job has ended', async () => {
    vi.useFakeTimers();
    try {
      let ended = false;
      const { deps, stopper, api } = setup(
        {
          progress: vi.fn(async () => {
            throw new UnauthorizedError();
          }),
        },
        async (_job, ctx) => {
          await new Promise<void>((resolve) => {
            ctx.signal.addEventListener('abort', () => resolve(), {
              once: true,
            });
          });
          ended = true;

          return {
            ok: false,
            error_reason: 'unknown',
          };
        },
      );
      api.next = vi.fn(async () => ({
        job,
        probe: false,
      }));

      const running = runLoop(deps, stopper);
      const rejected = expect(running).rejects.toBeInstanceOf(UnauthorizedError);
      await vi.advanceTimersByTimeAsync(PROGRESS_INTERVAL_MS + 1_000);
      await rejected;

      expect(ended).toBe(true);
      expect(api.result).not.toHaveBeenCalled();
      expect(api.next).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('waits for a job the backend took back to end before asking for another', async () => {
    vi.useFakeTimers();
    try {
      let ended = false;
      let endedAtSecondNext: boolean | null = null;
      const { deps, stopper, api, results, stop } = setup(
        {
          progress: vi.fn(async () => {
            throw new ConflictError();
          }),
        },
        async (_job, ctx) => {
          await new Promise<void>((resolve) => {
            ctx.signal.addEventListener('abort', () => resolve(), {
              once: true,
            });
          });
          await new Promise((resolve) => setTimeout(resolve, 50));
          ended = true;

          return {
            ok: false,
            error_reason: 'unknown',
          };
        },
      );
      const printed: string[] = [];
      let calls = 0;
      api.next = vi.fn(async () => {
        calls++;
        if (calls === 1) {
          return {
            job,
            probe: false,
          };
        }
        endedAtSecondNext = ended;
        stop.abort();

        return {
          job: null,
          probe: false,
        };
      });
      deps.print = (line) => printed.push(line);

      const running = runLoop(deps, stopper);
      await vi.advanceTimersByTimeAsync(PROGRESS_INTERVAL_MS);

      expect(printed).toContain('job #5 was taken back by the backend; stopping it');
      expect(ended).toBe(false);
      expect(api.next).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1_000);
      await running;

      expect(endedAtSecondNext).toBe(true);
      expect(results).toEqual([]);
      expect(api.result).not.toHaveBeenCalled();
      expect(printed.indexOf('job #5 stopped')).toBeGreaterThan(
        printed.indexOf('job #5 was taken back by the backend; stopping it'),
      );
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('runLoop polling interval', () => {
  const empty = (count: number): null[] =>
    Array.from(
      {
        length: count,
      },
      () => null,
    );

  /** Answers `jobs/next` with each entry in turn, stops on the last one and records the waits. */
  const scripted = (
    script: (JobEnvelope | null)[],
    overrides: Partial<RunnerApi> = {},
    execute?: LoopDeps['execute'],
  ) => {
    const context = setup(overrides, execute);
    const waits: number[] = [];
    let call = 0;
    context.api.next = vi.fn(async () => {
      const next = script[call++] ?? null;
      if (call >= script.length) {
        context.stop.abort();
      }

      return {
        job: next,
        probe: false,
      };
    });
    context.deps.sleep = async (ms) => void waits.push(ms);

    return {
      ...context,
      waits,
    };
  };

  it('polls faster after a delivered result, then back at the idle interval', async () => {
    const { deps, stopper, waits, results } = scripted([
      job,
      ...empty(FAST_POLLS_AFTER_RESULT + 1),
    ]);

    await runLoop(deps, stopper);

    expect(results).toHaveLength(1);
    expect(waits).toEqual([
      ...Array.from(
        {
          length: FAST_POLLS_AFTER_RESULT,
        },
        () => FAST_POLL_INTERVAL_MS,
      ),
      POLL_INTERVAL_MS,
    ]);
  });

  it('keeps the idle interval when no job was ever delivered', async () => {
    const { deps, stopper, waits } = scripted(empty(3));

    await runLoop(deps, stopper);

    expect(waits).toEqual([
      POLL_INTERVAL_MS,
      POLL_INTERVAL_MS,
      POLL_INTERVAL_MS,
    ]);
  });

  it('opens the whole fast window again when another result is delivered', async () => {
    const { deps, stopper, waits, results } = scripted([
      job,
      null,
      null,
      job,
      ...empty(FAST_POLLS_AFTER_RESULT + 1),
    ]);

    await runLoop(deps, stopper);

    expect(results).toHaveLength(2);
    expect(waits).toEqual([
      ...Array.from(
        {
          length: 2 + FAST_POLLS_AFTER_RESULT,
        },
        () => FAST_POLL_INTERVAL_MS,
      ),
      POLL_INTERVAL_MS,
    ]);
  });

  it('keeps the idle interval after a result the backend refused with 409', async () => {
    const { deps, stopper, waits } = scripted(
      [
        job,
        null,
        null,
      ],
      {
        result: async () => {
          throw new ConflictError();
        },
      },
    );

    await runLoop(deps, stopper);

    expect(waits).toEqual([
      POLL_INTERVAL_MS,
      POLL_INTERVAL_MS,
    ]);
  });

  it('keeps the idle interval after a job killed with the second Ctrl+C', async () => {
    const { deps, stopper, waits, results, kill } = scripted(
      [
        job,
        null,
        null,
      ],
      {},
      async () => {
        kill.abort();
        return {
          ok: false,
          error_reason: 'unknown',
        };
      },
    );

    await runLoop(deps, stopper);

    expect(results).toEqual([]);
    expect(waits).toEqual([
      POLL_INTERVAL_MS,
      POLL_INTERVAL_MS,
    ]);
  });
});

describe('describeFailure', () => {
  it('gives the code of the cause of a failed fetch', () => {
    expect(describeFailure(connectionRefused())).toBe('ECONNREFUSED');
  });

  it('gives the message of a cause that has no code', () => {
    const error = new TypeError('fetch failed', {
      cause: new Error('socket hang up'),
    });

    expect(describeFailure(error)).toBe('socket hang up');
  });

  it('names the request timeout', () => {
    const error = Object.assign(new Error('The operation was aborted due to timeout'), {
      name: 'TimeoutError',
    });

    expect(describeFailure(error)).toBe('request timed out');
  });

  it('gives the message of a 5xx', () => {
    const error = new ApiError(503, 'Backend answered 503 on jobs/next');

    expect(describeFailure(error)).toBe('Backend answered 503 on jobs/next');
  });

  it('gives the text of what is not an error', () => {
    expect(describeFailure('boom')).toBe('boom');
  });
});

describe('logLines', () => {
  it('splits an entry on line breaks and cuts the lines that are too long', () => {
    const long = 'x'.repeat(MAX_LOG_LINE_CHARS + 1);

    expect(logLines(`first\n\n${long}`)).toEqual([
      'first',
      '',
      'x'.repeat(MAX_LOG_LINE_CHARS),
      'x',
    ]);
  });
});

describe('withRetry', () => {
  it('backs off exponentially up to one minute', async () => {
    const waits: number[] = [];
    let calls = 0;

    const value = await withRetry(
      async () => {
        calls++;
        if (calls < 9) {
          throw new Error('ECONNREFUSED');
        }
        return 'ok';
      },
      {
        sleep: async (ms) => void waits.push(ms),
        onRetry: () => {},
      },
    );

    expect(value).toBe('ok');
    expect(waits).toEqual([
      1000,
      2000,
      4000,
      8000,
      16000,
      32000,
      MAX_BACKOFF_MS,
      MAX_BACKOFF_MS,
    ]);
  });

  it.each([
    new UnauthorizedError(),
    new ConflictError(),
    new ApiError(422, 'invalid'),
  ])('does not retry a 4xx (%o)', async (error) => {
    const sleep = vi.fn(async () => {});

    await expect(
      withRetry(async () => Promise.reject(error), {
        sleep,
        onRetry: () => {},
      }),
    ).rejects.toBe(error);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('retries a 5xx', async () => {
    let calls = 0;

    const value = await withRetry(
      async () => {
        if (calls++ === 0) {
          throw new ApiError(503, 'down');
        }
        return 'ok';
      },
      {
        sleep: async () => {},
        onRetry: () => {},
      },
    );

    expect(value).toBe('ok');
  });

  it('retries a 404 and returns what the next try answers', async () => {
    const waits: number[] = [];
    let calls = 0;

    const value = await withRetry(
      async () => {
        if (calls++ === 0) {
          throw new ApiError(404, 'Backend answered 404 on jobs/next');
        }
        return 'ok';
      },
      {
        sleep: async (ms) => void waits.push(ms),
        onRetry: () => {},
      },
    );

    expect(value).toBe('ok');
    expect(waits).toEqual([
      1000,
    ]);
  });

  it.each([
    502,
    503,
    504,
  ])('retries a %i of a backend being deployed', async (status) => {
    const waits: number[] = [];
    let calls = 0;

    const value = await withRetry(
      async () => {
        if (calls++ === 0) {
          throw new ApiError(status, `Backend answered ${status} on jobs/next`);
        }
        return 'ok';
      },
      {
        sleep: async (ms) => void waits.push(ms),
        onRetry: () => {},
      },
    );

    expect(value).toBe('ok');
    expect(waits).toEqual([
      1000,
    ]);
  });

  it('gives up on a 404 once the waits add up to the limit', async () => {
    const error = new ApiError(404, 'Backend answered 404 on jobs/next');
    const waits: number[] = [];

    await expect(
      withRetry(async () => Promise.reject(error), {
        sleep: async (ms) => void waits.push(ms),
        onRetry: () => {},
      }),
    ).rejects.toBe(error);

    const total = waits.reduce((sum, ms) => sum + ms, 0);
    expect(waits.slice(0, 7)).toEqual([
      1000,
      2000,
      4000,
      8000,
      16000,
      32000,
      MAX_BACKOFF_MS,
    ]);
    expect(total).toBeGreaterThanOrEqual(NOT_FOUND_RETRY_MS);
    expect(total - (waits[waits.length - 1] ?? 0)).toBeLessThan(NOT_FOUND_RETRY_MS);
  });

  it('keeps retrying a 5xx past the limit of the 404', async () => {
    const waits: number[] = [];
    let calls = 0;

    const value = await withRetry(
      async () => {
        if (calls++ < 20) {
          throw new ApiError(502, 'Backend answered 502 on jobs/next');
        }
        return 'ok';
      },
      {
        sleep: async (ms) => void waits.push(ms),
        onRetry: () => {},
      },
    );

    expect(value).toBe('ok');
    expect(waits.reduce((sum, ms) => sum + ms, 0)).toBeGreaterThan(NOT_FOUND_RETRY_MS);
  });
});

describe('runLoop usage', () => {
  const usage = {
    five_hour: {
      utilization: 0.42,
      resets_at: 1_800_000_000,
    },
  };

  it('sends the latest usage with the job request and with the result', async () => {
    const { deps, stopper, api, results } = setup();
    deps.usage = {
      latest: () => usage,
      probe: vi.fn(async () => null),
    };

    await runLoop(deps, stopper);

    expect(api.next).toHaveBeenCalledWith('1.2.3', usage);
    expect(results[0]?.usage).toEqual(usage);
  });

  it('answers a probe with a fresh reading and asks again without waiting', async () => {
    const { deps, stopper, api, stop } = setup();
    const sleep = vi.fn(async () => {});
    const calls: string[] = [];
    let polls = 0;
    api.next = vi.fn(async () => {
      polls++;
      if (polls > 1) {
        stop.abort();
      }

      return {
        job: null,
        probe: polls === 1,
      };
    });
    deps.sleep = sleep;
    deps.print = (line) => calls.push(line);
    deps.usage = {
      latest: () => null,
      probe: vi.fn(async () => usage),
    };

    await runLoop(deps, stopper);

    expect(api.usage).toHaveBeenCalledWith(usage);
    expect(calls).toContain('claude usage 5h 42%');
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it('keeps polling when the probe finds no usage or fails', async () => {
    const { deps, stopper, api, stop } = setup();
    const printed: string[] = [];
    let polls = 0;
    api.next = vi.fn(async () => {
      polls++;
      if (polls > 2) {
        stop.abort();
      }

      return {
        job: null,
        probe: true,
      };
    });
    let attempt = 0;
    deps.print = (line) => printed.push(line);
    deps.usage = {
      latest: () => null,
      probe: vi.fn(async () => {
        if (attempt++ === 0) {
          return null;
        }
        throw new Error('claude not found');
      }),
    };

    await runLoop(deps, stopper);

    expect(api.usage).not.toHaveBeenCalled();
    expect(printed).toContain('claude usage check: Claude Code reported no usage');
    expect(printed).toContain('claude usage check failed: claude not found');
  });

  it('ignores a probe when it has no way to read the usage', async () => {
    const { deps, stopper, api, stop } = setup();
    let polls = 0;
    api.next = vi.fn(async () => {
      polls++;
      if (polls > 1) {
        stop.abort();
      }

      return {
        job: null,
        probe: true,
      };
    });

    await runLoop(deps, stopper);

    expect(api.usage).not.toHaveBeenCalled();
  });
});
