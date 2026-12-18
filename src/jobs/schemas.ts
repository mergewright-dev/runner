import { isAbsolute } from 'node:path';
import { z } from 'zod';

const base = { execution_id: z.number().int().positive() };
/** A path inside the worktree: relative, without `..`. */
const relativePath = z
  .string()
  .min(1)
  .refine(
    (path) => !isAbsolute(path) && !path.split(/[\\/]/).includes('..'),
    'path must stay inside the worktree',
  );

const branchName = z
  .string()
  .min(1)
  .regex(/^[\w./-]+$/, 'invalid branch name');

export const prepareSchema = z.object({
  ...base,
  repo_url: z.string().min(1),
  base_branch: branchName,
  branch: branchName,
});

export const agentSchema = z.object({
  ...base,
  prompt: z.string().min(1),
  tools: z.array(z.string().min(1)).min(1),
  max_tokens: z.number().int().positive(),
  base_ref: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
});

export const checksSchema = z.object({
  ...base,
  commands: z.array(z.string().min(1)),
  /** Run before `commands`; what they change is reported against `base_ref`, or `HEAD`. */
  format_commands: z.array(z.string().min(1)).default([]),
  base_ref: z.string().min(1).optional(),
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
  mode: z.enum(['merge', 'keep_conflicts', 'conclude']).default('merge'),
  /** `conclude` only: the files in conflict, the globs accepted outside them and the renames to apply. */
  conflicted: z.array(relativePath).default([]),
  allowed: z.array(z.string().min(1)).default([]),
  renames: z.array(z.object({ from: relativePath, to: relativePath })).default([]),
});

export type SyncPayload = z.infer<typeof syncSchema>;
export type PreparePayload = z.infer<typeof prepareSchema>;
export type AgentPayload = z.infer<typeof agentSchema>;
export type ChecksPayload = z.infer<typeof checksSchema>;
export type PublishPayload = z.infer<typeof publishSchema>;
