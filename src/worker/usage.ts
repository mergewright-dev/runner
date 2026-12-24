import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RunClaude, UsageLimits } from '../tools/claude.js';

/** Keeps the latest Claude usage seen on any call, and can ask Claude for a fresh reading. */
export type UsageTracker = {
  /** The same `runClaude`, remembering the usage each call reports. */
  runClaude: RunClaude;
  latest: () => UsageLimits | null;
  /** Makes one minimal call to read the usage now; null when Claude did not report any. */
  probe: (signal: AbortSignal) => Promise<UsageLimits | null>;
};

export const createUsageTracker = (runClaude: RunClaude): UsageTracker => {
  let latest: UsageLimits | null = null;

  const tracked: RunClaude = async (request) => {
    const outcome = await runClaude(request);
    if (outcome.usage) {
      latest = outcome.usage;
    }

    return outcome;
  };

  return {
    runClaude: tracked,
    latest: () => latest,
    probe: async (signal) => {
      const cwd = await mkdtemp(join(tmpdir(), 'mergewright-usage-'));
      try {
        const outcome = await tracked({
          cwd,
          prompt: 'Reply with: ok',
          tools: [
            'Read',
          ],
          maxTokens: 50_000,
          signal,
          onLine: () => {},
        });

        return outcome.usage ?? null;
      } finally {
        await rm(cwd, {
          recursive: true,
          force: true,
        });
      }
    },
  };
};

/** `5h 12% · 7d 40%`, for the log. */
export const describeUsage = (usage: UsageLimits): string =>
  [
    usage.five_hour ? `5h ${Math.round(usage.five_hour.utilization * 100)}%` : null,
    usage.seven_day ? `7d ${Math.round(usage.seven_day.utilization * 100)}%` : null,
  ]
    .filter(Boolean)
    .join(' · ');
