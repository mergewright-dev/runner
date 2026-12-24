import { existsSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import type { ClaudeOutcome, ClaudeRequest } from '../src/tools/claude.js';
import { createUsageTracker, describeUsage } from '../src/worker/usage.js';

const tokens = {
  in: 1,
  cacheWrite: 0,
  cacheRead: 0,
  out: 1,
};
const usage = {
  five_hour: {
    utilization: 0.12,
    resets_at: 1_800_000_000,
  },
  seven_day: {
    utilization: 0.4,
    resets_at: 1_800_100_000,
  },
};

describe('createUsageTracker', () => {
  it('remembers the usage of the latest call that reported one', async () => {
    const outcomes: ClaudeOutcome[] = [
      {
        status: 'completed',
        text: 'a',
        tokens,
        usage,
      },
      {
        status: 'completed',
        text: 'b',
        tokens,
      },
    ];
    const tracker = createUsageTracker(async () => outcomes.shift() as ClaudeOutcome);
    const request = {
      cwd: '.',
      prompt: '',
      tools: [],
      maxTokens: 1,
      signal: new AbortController().signal,
      onLine: () => {},
    };

    expect(tracker.latest()).toBeNull();
    await tracker.runClaude(request);
    await tracker.runClaude(request);

    expect(tracker.latest()).toEqual(usage);
  });

  it('reads the usage with one minimal call in a scratch folder and removes it', async () => {
    let seen: ClaudeRequest | undefined;
    const tracker = createUsageTracker(async (request) => {
      seen = request;
      return {
        status: 'completed',
        text: 'ok',
        tokens,
        usage,
      };
    });

    expect(await tracker.probe(new AbortController().signal)).toEqual(usage);

    expect(seen?.tools).toEqual([
      'Read',
    ]);
    expect(seen?.maxTokens).toBeLessThanOrEqual(50_000);
    expect(seen?.cwd).toContain('mergewright-usage-');
    expect(existsSync(seen?.cwd ?? '')).toBe(false);
    expect(tracker.latest()).toEqual(usage);
  });

  it('gives null when Claude reports no usage, and still removes the folder', async () => {
    const claude = vi.fn(
      async (): Promise<ClaudeOutcome> => ({
        status: 'failed',
        message: 'x',
        tokens,
      }),
    );
    const tracker = createUsageTracker(claude);

    expect(await tracker.probe(new AbortController().signal)).toBeNull();
  });
});

describe('describeUsage', () => {
  it('writes both windows as percentages', () => {
    expect(describeUsage(usage)).toBe('5h 12% · 7d 40%');
    expect(
      describeUsage({
        seven_day: usage.seven_day,
      }),
    ).toBe('7d 40%');
  });
});
