import type { Paths } from '../config/paths.js';
import type { RunClaude, ToolUsage, UsageLimits } from '../tools/claude.js';
import type { Exec } from '../tools/exec.js';

export const errorReasons = [
  'runner_offline',
  'invalid_output',
  'scope_violation',
  'checks_failed',
  'review_rejected',
  'budget_exceeded',
  'attempts_exhausted',
  'source_error',
  'host_error',
  'commit_rejected',
  'unknown',
] as const;

export type ErrorReason = (typeof errorReasons)[number];

export type JobEnvelope = {
  id: number;
  type: string;
  step: string;
  payload: unknown;
};

export type JobOutcome = {
  ok: boolean;
  error_reason?: ErrorReason;
  output?: Record<string, unknown>;
  files_changed?: string[];
  diff?: string;
  tokens_in?: number;
  tokens_cache_write?: number;
  tokens_cache_read?: number;
  tokens_out?: number;
  tools?: ToolUsage[];
  /** The files removed because the agent asked for it. */
  deleted?: string[];
};

export type ResultBody = JobOutcome & {
  duration_ms: number;
  logs: string[];
  usage?: UsageLimits;
};

export type JobContext = {
  paths: Paths;
  exec: Exec;
  runClaude: RunClaude;
  log: (line: string) => void;
  signal: AbortSignal;
};

export const failure = (
  error_reason: ErrorReason,
  output?: Record<string, unknown>,
): JobOutcome => ({
  ok: false,
  error_reason,
  ...(output
    ? {
        output,
      }
    : {}),
});
