import { describe, expect, it, vi } from 'vitest';
import { ApiError, ConflictError, type RunnerApi, UnauthorizedError } from '../src/api/client.js';
import { createPaths } from '../src/config/paths.js';
import type { JobEnvelope, JobOutcome, ResultBody } from '../src/jobs/types.js';
import { exec } from '../src/tools/exec.js';
import {
  type LoopDeps,
  logLines,
  MAX_LOG_LINE_CHARS,
  MAX_LOG_LINES,
  runLoop,
} from '../src/worker/loop.js';
import { MAX_BACKOFF_MS, withRetry } from '../src/worker/retry.js';
import { notCalledClaude } from './helpers.js';

const job: JobEnvelope = { id: 5, type: 'checks', step: 'checks', payload: {} };

const setup = (overrides: Partial<RunnerApi> = {}, execute?: LoopDeps['execute']) => {
  const stop = new AbortController();
  const kill = new AbortController();
  const results: ResultBody[] = [];
  const queue: (JobEnvelope | null)[] = [job];
  const api: RunnerApi = {
    next: vi.fn(async () => {
      const next = queue.shift() ?? null;
      if (next === null) {
        stop.abort();
      }
      return next;
    }),
    progress: vi.fn(async () => {}),
    result: vi.fn(async (_id, body) => {
      results.push(body);
    }),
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
        return { ok: true, output: { secret: 'Bearer abc' } };
      }),
  };

  return { deps, stopper: { stop: stop.signal, kill: kill.signal }, stop, kill, api, results };
};

describe('runLoop', () => {
  it('runs a job and sends a masked result with its duration and logs', async () => {
    const { deps, stopper, api, results } = setup();

    await runLoop(deps, stopper);

    expect(api.next).toHaveBeenCalledWith('1.2.3');
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      ok: true,
      output: { secret: 'Bearer ***' },
      logs: ['using token ***'],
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

  it('sends no result for a job killed with the second Ctrl+C', async () => {
    const { deps, stopper, results, kill } = setup({}, async () => {
      kill.abort();
      return { ok: false, error_reason: 'unknown' };
    });

    await runLoop(deps, stopper);

    expect(results).toEqual([]);
  });

  it('sends the logs in batches the backend accepts', async () => {
    const { deps, stopper, api, results } = setup({}, async (_job, ctx) => {
      for (let line = 0; line < MAX_LOG_LINES + 2; line++) {
        ctx.log(`line ${line}`);
      }
      return { ok: true, output: {} };
    });

    await runLoop(deps, stopper);

    expect(api.progress).toHaveBeenCalledTimes(1);
    expect(vi.mocked(api.progress).mock.calls[0]?.[1]).toHaveLength(MAX_LOG_LINES);
    expect(results[0]?.logs).toEqual([`line ${MAX_LOG_LINES}`, `line ${MAX_LOG_LINES + 1}`]);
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
      { sleep: async (ms) => void waits.push(ms), onRetry: () => {} },
    );

    expect(value).toBe('ok');
    expect(waits).toEqual([1000, 2000, 4000, 8000, 16000, 32000, MAX_BACKOFF_MS, MAX_BACKOFF_MS]);
  });

  it.each([new UnauthorizedError(), new ConflictError(), new ApiError(422, 'invalid')])(
    'does not retry a 4xx (%o)',
    async (error) => {
      const sleep = vi.fn(async () => {});

      await expect(
        withRetry(async () => Promise.reject(error), { sleep, onRetry: () => {} }),
      ).rejects.toBe(error);
      expect(sleep).not.toHaveBeenCalled();
    },
  );

  it('retries a 5xx', async () => {
    let calls = 0;

    const value = await withRetry(
      async () => {
        if (calls++ === 0) {
          throw new ApiError(503, 'down');
        }
        return 'ok';
      },
      { sleep: async () => {}, onRetry: () => {} },
    );

    expect(value).toBe('ok');
  });
});
