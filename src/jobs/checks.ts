import { stripVTControlCharacters } from 'node:util';
import type { ChecksPayload } from './schemas.js';
import type { JobContext, JobOutcome } from './types.js';
import { requireWorktree } from './worktree.js';

export const checks = async (payload: ChecksPayload, ctx: JobContext): Promise<JobOutcome> => {
  const worktree = requireWorktree(payload.execution_id, ctx);
  const results: { command: string; exit_code: number; output: string }[] = [];

  for (const command of payload.commands) {
    ctx.log(`$ ${command}`);
    const result = await ctx.exec(command, [], {
      cwd: worktree,
      shell: true,
      timeoutMs: payload.timeout_s * 1000,
      signal: ctx.signal,
      env: { NO_COLOR: '1', FORCE_COLOR: '0' },
    });
    const plain = stripVTControlCharacters(result.output);
    const output = result.timedOut ? `${plain}\n[timed out after ${payload.timeout_s}s]` : plain;
    results.push({ command, exit_code: result.exitCode, output });
    ctx.log(`exit ${result.exitCode}`);
  }

  const ok = results.every((result) => result.exit_code === 0);

  return ok
    ? { ok, output: { results } }
    : { ok, error_reason: 'checks_failed', output: { results } };
};
