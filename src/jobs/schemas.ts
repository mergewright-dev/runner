import { isAbsolute } from 'node:path';
import { z } from 'zod';

const base = {
  execution_id: z.number().int().positive(),
};
/** A path inside the worktree: relative, without `..`. */
const relativePath = z
  .string()
  .min(1)
  .refine(
    (path) => !isAbsolute(path) && !path.split(/[\\/]/).includes('..'),
    'path must stay inside the worktree',
  );

/** A branch or ref name: never starts with `-` (git would read an option), never has `..` or control characters. */
const refName = z
  .string()
  .min(1)
  .regex(/^[\w][\w./-]*$/, 'invalid ref name')
  .refine((name) => !name.includes('..'), 'invalid ref name');

const branchName = refName;

const isControl = (char: string): boolean => {
  const code = char.charCodeAt(0);

  return code < 32 || code === 127;
};

/** `https://host/path` or `git@host:owner/repo(.git)`: no `ext::`, no `file:`, no option-looking value. */
export const repoUrl = z
  .string()
  .min(1)
  .refine((value) => {
    if (/^https:\/\/\S+$/.test(value)) {
      return (
        URL.canParse(value) &&
        ![
          ...value,
        ].some(isControl)
      );
    }

    return /^git@\w[\w.-]*:\w[\w.-]*(\/\w[\w.-]*)+$/.test(value) && !value.includes('..');
  }, 'repo_url must be https://... or git@host:owner/repo');

export const prepareSchema = z
  .object({
    ...base,
    repo_url: repoUrl,
    base_branch: branchName,
    branch: branchName,
  })
  .refine((payload) => payload.branch !== payload.base_branch, {
    message: 'branch must differ from base_branch',
    path: [
      'branch',
    ],
  });

export const agentSchema = z.object({
  /** Absent: the agent runs in an empty temporary directory, with no git. */
  execution_id: z.number().int().positive().optional(),
  prompt: z.string().min(1),
  tools: z.array(z.string().min(1)).min(1),
  max_tokens: z.number().int().positive(),
  /** Overrides the default time limit of the agent call. */
  timeout_s: z.number().int().positive().optional(),
  base_ref: refName.optional(),
  model: z.string().min(1).optional(),
  /** How hard the model thinks on this call. Absent: what the machine is set to. */
  effort: z.string().min(1).optional(),
  /** Globs, relative to the repository, of the files the agent may change; anything else is denied. Absent: no list to apply. */
  allow: z.array(z.string().min(1)).optional(),
  /** Globs of the files the runner may delete when the agent asks to. Absent: nothing is deleted. */
  delete_allow: z.array(z.string().min(1)).optional(),
});

export const checksSchema = z.object({
  ...base,
  commands: z.array(z.string().min(1)),
  /** Run before `commands`; what they change is reported against `base_ref`, or `HEAD`. */
  format_commands: z.array(z.string().min(1)).default([]),
  base_ref: refName.optional(),
  timeout_s: z.number().int().positive().default(900),
});

export const publishSchema = z.object({
  ...base,
  base_branch: branchName,
  commit_message: z.string().min(1).optional(),
  title: z.string().min(1),
  body: z.string(),
  comment: z.string().min(1).optional(),
  files: z.record(relativePath, z.string()).optional(),
});

export const syncSchema = z.object({
  ...base,
  base_branch: branchName,
  mode: z
    .enum([
      'merge',
      'keep_conflicts',
      'conclude',
    ])
    .default('merge'),
  /** `conclude` only: the files in conflict. */
  conflicted: z.array(relativePath).default([]),
});

export type SyncPayload = z.infer<typeof syncSchema>;
export type PreparePayload = z.infer<typeof prepareSchema>;
export type AgentPayload = z.infer<typeof agentSchema>;
export type ChecksPayload = z.infer<typeof checksSchema>;
export type PublishPayload = z.infer<typeof publishSchema>;
