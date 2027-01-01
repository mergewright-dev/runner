import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { AGENT_TOOLS } from '../tools/claude.js';
import { changedFiles, git, gitDiff, gitSucceeds } from '../tools/git.js';
import { matchesGlob } from './conclude.js';
import { type DeletePlan, deleteFiles, planDeletes } from './delete.js';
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

/** The longest `delete` list the backend takes. */
const MAX_DELETES = 100;

/**
 * Removes the files the agent listed in `delete`, or none of them when one is refused. Null when
 * the job does not allow deleting or the agent asked for nothing.
 */
const applyDeletes = async (
  payload: AgentPayload,
  ctx: JobContext,
  worktree: string,
  asked: unknown,
  merging: boolean,
): Promise<DeletePlan | null> => {
  // A list the backend would refuse is left to it, which asks for the whole answer again.
  if (
    !Array.isArray(asked) ||
    asked.length === 0 ||
    asked.length > MAX_DELETES ||
    !asked.every((path) => typeof path === 'string')
  ) {
    return null;
  }
  const edits = payload.tools.some((tool) => tool === 'Edit' || tool === 'Write');
  if (payload.delete_allow === undefined || !edits) {
    ctx.log('delete ignored: this job does not allow deleting files');

    return null;
  }

  // With a merge open only the files in conflict may go: the merge refuses any other change.
  const conflicted = merging
    ? (await git(ctx.exec, worktree, 'diff', '--name-only', '--diff-filter=U', '-z'))
        .split('\0')
        .filter((path) => path !== '')
    : undefined;
  const plan = await planDeletes(worktree, asked, payload.delete_allow, conflicted);
  if (plan.refused.length === 0) {
    await deleteFiles(worktree, plan.files);
    for (const file of plan.files) {
      ctx.log(`deleted ${file}`);
    }
  }

  return plan;
};

type Called =
  | {
      ok: true;
      output: Record<string, unknown>;
      tokens: Record<string, unknown>;
    }
  | {
      ok: false;
      outcome: JobOutcome;
    };

/** Runs the agent in `cwd` and reads its JSON answer; shared by the calls with and without a worktree. */
const callAgent = async (payload: AgentPayload, ctx: JobContext, cwd: string): Promise<Called> => {
  const claude = await ctx.runClaude({
    cwd,
    prompt: payload.prompt,
    tools: payload.tools,
    maxTokens: payload.max_tokens,
    model: payload.model,
    effort: payload.effort,
    allow: payload.allow,
    secrets: [
      ctx.paths.config,
      ctx.paths.lock,
    ],
    signal: ctx.signal,
    onLine: ctx.log,
    ...(payload.timeout_s === undefined
      ? {}
      : {
          timeoutMs: payload.timeout_s * 1_000,
        }),
  });
  const tokens = {
    tokens_in: claude.tokens.in,
    tokens_cache_write: claude.tokens.cacheWrite,
    tokens_cache_read: claude.tokens.cacheRead,
    tokens_out: claude.tokens.out,
    ...(claude.tools?.length
      ? {
          tools: claude.tools,
        }
      : {}),
  };

  if (claude.status !== 'completed') {
    ctx.log(claude.message);

    return {
      ok: false,
      outcome: {
        ...failure(claude.status === 'budget_exceeded' ? 'budget_exceeded' : 'unknown'),
        ...tokens,
      },
    };
  }

  const output = parseAgentJson(claude.text);
  if (output === null) {
    ctx.log('the agent did not end with a JSON object');

    return {
      ok: false,
      outcome: {
        ...failure('invalid_output', {
          text: claude.text,
        }),
        ...tokens,
      },
    };
  }

  return {
    ok: true,
    output,
    tokens,
  };
};

/** The call with no `execution_id`: an empty temporary directory, no git, read-only tools. */
const agentWithoutWorktree = async (
  payload: AgentPayload,
  ctx: JobContext,
): Promise<JobOutcome> => {
  const forbidden = [
    ...payload.tools.filter((tool) => tool === 'Edit' || tool === 'Write').map((t) => `tool ${t}`),
    ...(payload.allow === undefined
      ? []
      : [
          'allow',
        ]),
    ...(payload.delete_allow === undefined
      ? []
      : [
          'delete_allow',
        ]),
    ...(payload.base_ref === undefined
      ? []
      : [
          'base_ref',
        ]),
  ];
  if (forbidden.length > 0) {
    const message = `an agent job without execution_id has no worktree and does not take: ${forbidden.join(', ')}`;
    ctx.log(message);

    return failure('invalid_output', {
      message,
    });
  }

  await mkdir(ctx.paths.home, {
    recursive: true,
  });
  const dir = await mkdtemp(join(ctx.paths.home, 'agent-'));
  try {
    const called = await callAgent(payload, ctx, dir);
    if (!called.ok) {
      return called.outcome;
    }

    return {
      ok: true,
      output: called.output,
      ...called.tokens,
    };
  } finally {
    await rm(dir, {
      recursive: true,
      force: true,
    });
  }
};

export const agent = async (payload: AgentPayload, ctx: JobContext): Promise<JobOutcome> => {
  const refused = payload.tools.filter((tool) => !AGENT_TOOLS.includes(tool));
  if (refused.length > 0) {
    const message = `the runner does not give the agent the tool(s) ${refused.join(', ')}; it allows only ${AGENT_TOOLS.join(', ')}`;
    ctx.log(message);

    return failure('invalid_output', {
      message,
    });
  }

  if (payload.execution_id === undefined) {
    return agentWithoutWorktree(payload, ctx);
  }

  const worktree = requireWorktree(payload.execution_id, ctx);
  const base = payload.base_ref ?? 'HEAD';

  if (payload.base_ref) {
    ctx.log(`resetting worktree to ${payload.base_ref}`);
    await git(ctx.exec, worktree, 'reset', '--hard', payload.base_ref);
    await git(ctx.exec, worktree, 'clean', '-fd');
  }

  const called = await callAgent(payload, ctx, worktree);
  if (!called.ok) {
    return called.outcome;
  }
  const { output, tokens } = called;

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

  // Removed before the diff, so checks and reviews see the change as it will be published.
  const deleted = await applyDeletes(payload, ctx, worktree, output.delete, merging);
  if (deleted?.refused.length) {
    ctx.log(`the agent asked to delete what it may not: ${deleted.refused.join(', ')}`);

    return {
      ok: false,
      error_reason: 'scope_violation',
      output: {
        paths: deleted.refused,
        delete_refused: true,
      },
      ...tokens,
    };
  }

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
      output: {
        paths: outside,
      },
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
    ...(deleted
      ? {
          deleted: deleted.files,
        }
      : {}),
  };
};
