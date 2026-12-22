import { AGENT_TOOLS } from '../tools/claude.js';
import { changedFiles, git, gitDiff, gitSucceeds } from '../tools/git.js';
import { matchesGlob } from './conclude.js';
import type { AgentPayload } from './schemas.js';
import { failure, type JobContext, type JobOutcome } from './types.js';
import { breaksFloor, requireWorktree } from './worktree.js';

const asObject = (candidate: string): Record<string, unknown> | null => {
  try {
    const value: unknown = JSON.parse(candidate.trim());

    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
};

/**
 * Takes the JSON object the agent ended with, also when it is wrapped in a ```json fence.
 * The fence runs to the last closing fence, because the JSON strings may hold fences of their own.
 */
export const parseAgentJson = (text: string): Record<string, unknown> | null => {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*)```/)?.[1];
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');

  return (
    asObject(text) ??
    (fenced === undefined ? null : asObject(fenced)) ??
    (first !== -1 && last > first ? asObject(text.slice(first, last + 1)) : null)
  );
};

export const agent = async (payload: AgentPayload, ctx: JobContext): Promise<JobOutcome> => {
  const refused = payload.tools.filter((tool) => !AGENT_TOOLS.includes(tool));
  if (refused.length > 0) {
    const message = `the runner does not give the agent the tool(s) ${refused.join(', ')}; it allows only ${AGENT_TOOLS.join(', ')}`;
    ctx.log(message);

    return failure('invalid_output', { message });
  }

  const worktree = requireWorktree(payload.execution_id, ctx);
  const base = payload.base_ref ?? 'HEAD';

  if (payload.base_ref) {
    ctx.log(`resetting worktree to ${payload.base_ref}`);
    await git(ctx.exec, worktree, 'reset', '--hard', payload.base_ref);
    await git(ctx.exec, worktree, 'clean', '-fd');
  }

  const claude = await ctx.runClaude({
    cwd: worktree,
    prompt: payload.prompt,
    tools: payload.tools,
    maxTokens: payload.max_tokens,
    model: payload.model,
    allow: payload.allow,
    secrets: [ctx.paths.config, ctx.paths.lock],
    signal: ctx.signal,
    onLine: ctx.log,
  });
  const tokens = {
    tokens_in: claude.tokens.in,
    tokens_cache_write: claude.tokens.cacheWrite,
    tokens_cache_read: claude.tokens.cacheRead,
    tokens_out: claude.tokens.out,
    ...(claude.tools?.length ? { tools: claude.tools } : {}),
  };

  if (claude.status !== 'completed') {
    ctx.log(claude.message);

    return {
      ...failure(claude.status === 'budget_exceeded' ? 'budget_exceeded' : 'unknown'),
      ...tokens,
    };
  }

  const output = parseAgentJson(claude.text);
  if (output === null) {
    ctx.log('the agent did not end with a JSON object');

    return { ...failure('invalid_output', { text: claude.text }), ...tokens };
  }

  // The diff only shows a new file once the index knows it. With a merge open the index stays as it
  // is: `git add` would mark the files in conflict as resolved.
  const merging = await gitSucceeds(
    ctx.exec,
    worktree,
    'rev-parse',
    '--verify',
    '--quiet',
    'MERGE_HEAD',
  );
  if (!merging) {
    await git(ctx.exec, worktree, 'add', '--intent-to-add', '--all');
  }

  const filesChanged = await changedFiles(ctx.exec, worktree, base);
  // The floor (outside the repository, symlinks that leave it, .git) holds with or without a list; the list uses the same globs as the backend.
  const outside: string[] = [];
  for (const path of filesChanged) {
    if (
      (await breaksFloor(worktree, path)) ||
      (payload.allow !== undefined && !payload.allow.some((glob) => matchesGlob(glob, path)))
    ) {
      outside.push(path);
    }
  }
  if (outside.length > 0) {
    ctx.log(`the agent changed files outside what it may change: ${outside.join(', ')}`);

    return {
      ok: false,
      error_reason: 'scope_violation',
      output: { paths: outside },
      files_changed: filesChanged,
      ...tokens,
    };
  }

  return {
    ok: true,
    output,
    files_changed: filesChanged,
    diff: await gitDiff(ctx.exec, worktree, base),
    ...tokens,
  };
};
