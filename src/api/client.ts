import { z } from 'zod';
import type { Config } from '../config/config.js';
import type { JobEnvelope, ResultBody } from '../jobs/types.js';
import type { UsageLimits } from '../tools/claude.js';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** The start of the response body, when the backend sent one. */
    readonly body = '',
  ) {
    super(message);
  }
}

export class UnauthorizedError extends ApiError {
  constructor() {
    super(401, 'Invalid or revoked token. Run `mergewright login` with a new token.');
  }
}

export class ConflictError extends ApiError {
  constructor() {
    super(409, 'The job is no longer dispatched to this runner.');
  }
}

/** What `jobs/next` answered: a job, or nothing, and whether the backend wants a fresh usage reading. */
export type NextResult = {
  job: JobEnvelope | null;
  probe: boolean;
};

export type RunnerApi = {
  next: (version: string, usage?: UsageLimits | null) => Promise<NextResult>;
  usage: (usage: UsageLimits) => Promise<void>;
  progress: (jobId: number, lines: string[]) => Promise<void>;
  result: (jobId: number, body: ResultBody) => Promise<void>;
  /** Of the given executions, the ones whose worktree the backend says can be deleted. */
  removableWorktrees: (executionIds: number[]) => Promise<number[]>;
};

const removableWorktreesSchema = z.object({
  execution_ids: z.array(z.number().int().positive()),
});

const REQUEST_TIMEOUT_MS = 30_000;
const MAX_ERROR_BODY_CHARS = 1_000;

/** `instance` identifies this runner process to the backend; it goes in every call. */
export const createApi = (
  config: Config,
  fetchImpl: typeof fetch = fetch,
  instance?: string,
): RunnerApi => {
  const post = async (path: string, body: unknown): Promise<Response> => {
    const response = await fetchImpl(new URL(`/api/runner/${path}`, config.url), {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.token}`,
        ...(instance
          ? {
              'X-Runner-Instance': instance,
            }
          : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    if (response.status === 401) {
      throw new UnauthorizedError();
    }
    if (response.status === 409) {
      throw new ConflictError();
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new ApiError(
        response.status,
        `Backend answered ${response.status} on ${path}`,
        text.slice(0, MAX_ERROR_BODY_CHARS),
      );
    }

    return response;
  };

  return {
    next: async (version, usage) => {
      const response = await post('jobs/next', {
        version,
        ...(usage
          ? {
              usage,
            }
          : {}),
      });

      return response.status === 204
        ? {
            job: null,
            probe: response.headers.get('X-Usage-Probe') === '1',
          }
        : {
            job: (await response.json()) as JobEnvelope,
            probe: false,
          };
    },
    usage: async (usage) => {
      await post('usage', {
        usage,
      });
    },
    progress: async (jobId, lines) => {
      await post(`jobs/${jobId}/progress`, {
        lines,
      });
    },
    result: async (jobId, body) => {
      await post(`jobs/${jobId}/result`, body);
    },
    removableWorktrees: async (executionIds) => {
      const response = await post('worktrees/removable', {
        execution_ids: executionIds,
      });
      const parsed = removableWorktreesSchema.safeParse(await response.json().catch(() => null));
      if (!parsed.success) {
        throw new Error('Backend answered worktrees/removable in an unexpected format');
      }

      return parsed.data.execution_ids;
    },
  };
};
