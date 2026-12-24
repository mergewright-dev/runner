import { ApiError, ConflictError, type RunnerApi, UnauthorizedError } from '../api/client.js';
import type { Paths } from '../config/paths.js';
import { executeJob } from '../jobs/execute.js';
import type { JobEnvelope, JobOutcome } from '../jobs/types.js';
import { createLineMasker, mask, maskDeep } from '../mask/mask.js';
import type { RunClaude } from '../tools/claude.js';
import type { Exec } from '../tools/exec.js';
import { describeFailure, type Sleep, withRetry } from './retry.js';
import { describeUsage, type UsageTracker } from './usage.js';

export const POLL_INTERVAL_MS = 5_000;
/** Right after a delivered result, the next empty answers wait this much instead. */
export const FAST_POLL_INTERVAL_MS = 1_000;
export const FAST_POLLS_AFTER_RESULT = 10;
export const PROGRESS_INTERVAL_MS = 30_000;
/** The most log lines the backend takes in one request, and the longest line it takes. */
export const MAX_LOG_LINES = 500;
export const MAX_LOG_LINE_CHARS = 5_000;

/** Breaks a log entry into lines the backend accepts. */
export const logLines = (entry: string): string[] =>
  entry.split('\n').flatMap(
    (line) =>
      line.match(new RegExp(`.{1,${MAX_LOG_LINE_CHARS}}`, 'gs')) ?? [
        '',
      ],
  );

export type Stopper = {
  /** Set on the first Ctrl+C: finish the current job, then leave. */
  readonly stop: AbortSignal;
  /** Set on the second Ctrl+C: kill the current job now. */
  readonly kill: AbortSignal;
};

export type LoopDeps = {
  api: RunnerApi;
  version: string;
  paths: Paths;
  exec: Exec;
  runClaude: RunClaude;
  sleep: Sleep;
  print: (line: string) => void;
  execute?: typeof executeJob;
  /** Reports the Claude usage to the backend; without it the runner reports none. */
  usage?: Pick<UsageTracker, 'latest' | 'probe'>;
};

export const runLoop = async (deps: LoopDeps, stopper: Stopper): Promise<void> => {
  let unreachable = false;
  const retry = async <T>(call: () => Promise<T>): Promise<T> => {
    const value = await withRetry(call, {
      sleep: deps.sleep,
      onRetry: (error, waitMs) => {
        unreachable = true;
        deps.print(
          `backend unreachable (${describeFailure(error)}); retrying in ${waitMs / 1000}s`,
        );
      },
    });
    if (unreachable) {
      unreachable = false;
      deps.print('backend reachable again');
    }

    return value;
  };

  let fastPolls = 0;

  deps.print(`runner ${deps.version} waiting for jobs`);
  while (!stopper.stop.aborted) {
    const { job, probe } = await retry(() => deps.api.next(deps.version, deps.usage?.latest()));
    if (job === null) {
      if (probe && (await answerProbe(deps, stopper, retry))) {
        continue;
      }
      if (fastPolls > 0) {
        fastPolls--;
        await deps.sleep(FAST_POLL_INTERVAL_MS, stopper.stop);
      } else {
        await deps.sleep(POLL_INTERVAL_MS, stopper.stop);
      }
      continue;
    }
    if (await runJob(job, deps, stopper, retry)) {
      fastPolls = FAST_POLLS_AFTER_RESULT;
    }
  }
  deps.print('runner stopped');
};

/** The backend wants a fresh Claude usage reading before it starts another execution. */
const answerProbe = async (
  deps: LoopDeps,
  stopper: Stopper,
  retry: <T>(call: () => Promise<T>) => Promise<T>,
): Promise<boolean> => {
  if (!deps.usage) {
    return false;
  }
  try {
    const usage = await deps.usage.probe(stopper.kill);
    if (usage === null) {
      deps.print('claude usage check: Claude Code reported no usage');

      return false;
    }
    await retry(() => deps.api.usage(usage));
    deps.print(`claude usage ${describeUsage(usage)}`);

    return true;
  } catch (error) {
    deps.print(`claude usage check failed: ${error instanceof Error ? error.message : error}`);

    return false;
  }
};

/** Runs one job and tells whether the backend accepted its result. */
const runJob = async (
  job: JobEnvelope,
  deps: LoopDeps,
  stopper: Stopper,
  retry: <T>(call: () => Promise<T>) => Promise<T>,
): Promise<boolean> => {
  deps.print(`job #${job.id} ${job.type} (${job.step}) started`);
  const startedAt = Date.now();
  const pending: string[] = [];
  const lost = new AbortController();
  let unauthorized: UnauthorizedError | null = null;
  const signal = AbortSignal.any([
    stopper.kill,
    lost.signal,
  ]);

  const maskLine = createLineMasker();
  const log = (line: string) => {
    for (const masked of logLines(maskLine(line))) {
      pending.push(masked);
      deps.print(`  ${masked}`);
    }
  };

  const heartbeat = setInterval(() => {
    const lines = pending.splice(0, MAX_LOG_LINES);
    deps.api.progress(job.id, lines).catch((error: unknown) => {
      if (error instanceof ConflictError) {
        deps.print(`job #${job.id} was taken back by the backend; stopping it`);
        lost.abort();
      } else if (error instanceof UnauthorizedError) {
        deps.print(`job #${job.id} stopped: the backend refused the runner token`);
        unauthorized = error;
        lost.abort();
      } else {
        pending.unshift(...lines);
      }
    });
  }, PROGRESS_INTERVAL_MS);

  let outcome: JobOutcome;
  try {
    outcome = await (deps.execute ?? executeJob)(job, {
      paths: deps.paths,
      exec: deps.exec,
      runClaude: deps.runClaude,
      log,
      signal,
    });
  } finally {
    clearInterval(heartbeat);
  }

  if (unauthorized) {
    throw unauthorized;
  }
  if (lost.signal.aborted) {
    // The executor only comes back once the job's processes have ended: the worktree is free.
    deps.print(`job #${job.id} stopped`);

    return false;
  }
  if (stopper.kill.aborted) {
    return false;
  }

  try {
    while (pending.length > MAX_LOG_LINES) {
      const lines = pending.splice(0, MAX_LOG_LINES);
      await retry(() => deps.api.progress(job.id, lines));
    }
    const usage = deps.usage?.latest();
    const body = maskDeep({
      ...outcome,
      duration_ms: Date.now() - startedAt,
      logs: pending.splice(0),
      ...(usage
        ? {
            usage,
          }
        : {}),
    });
    await retry(() => deps.api.result(job.id, body));
    deps.print(`job #${job.id} ${outcome.ok ? 'done' : `failed (${outcome.error_reason})`}`);

    return true;
  } catch (error) {
    if (error instanceof ConflictError) {
      deps.print(`job #${job.id} result refused: the backend took the job back`);

      return false;
    }
    if (error instanceof ApiError && error.status >= 400 && error.status < 500) {
      return await reportRefusedResult(job, error, Date.now() - startedAt, deps, retry);
    }
    throw error;
  }
};

/** The backend refused the result (an unexpected 4xx): print why, mark the job failed if possible, move on. */
const reportRefusedResult = async (
  job: JobEnvelope,
  refused: ApiError,
  durationMs: number,
  deps: LoopDeps,
  retry: <T>(call: () => Promise<T>) => Promise<T>,
): Promise<false> => {
  deps.print(
    `job #${job.id} result refused (${refused.status}): ${mask(refused.body || refused.message)}`,
  );
  try {
    await retry(() =>
      deps.api.result(job.id, {
        ok: false,
        error_reason: 'unknown',
        duration_ms: durationMs,
        logs: [
          `The backend refused the result of this job (${refused.status}).`,
        ],
      }),
    );
    deps.print(`job #${job.id} marked as failed`);
  } catch (error) {
    if (error instanceof UnauthorizedError) {
      throw error;
    }
    deps.print(
      `job #${job.id} could not be marked as failed: ${error instanceof Error ? error.message : error}`,
    );
  }

  return false;
};
