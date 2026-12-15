import type { z } from 'zod';
import { agent } from './agent.js';
import { checks } from './checks.js';
import { prepare } from './prepare.js';
import { publish } from './publish.js';
import { agentSchema, checksSchema, prepareSchema, publishSchema, syncSchema } from './schemas.js';
import { sync } from './sync.js';
import { failure, type JobContext, type JobEnvelope, type JobOutcome } from './types.js';

type Executor<S extends z.ZodType> = {
  schema: S;
  run: (payload: z.infer<S>, ctx: JobContext) => Promise<JobOutcome>;
};

const executor = <S extends z.ZodType>(schema: S, run: Executor<S>['run']): Executor<z.ZodType> =>
  ({ schema, run }) as Executor<z.ZodType>;

const executors: Record<string, Executor<z.ZodType>> = {
  prepare: executor(prepareSchema, prepare),
  agent: executor(agentSchema, agent),
  checks: executor(checksSchema, checks),
  publish: executor(publishSchema, publish),
  sync: executor(syncSchema, sync),
};

/** Validates the payload, runs the executor of the job type and turns unexpected errors into `unknown`. */
export const executeJob = async (job: JobEnvelope, ctx: JobContext): Promise<JobOutcome> => {
  const selected = executors[job.type];
  if (!selected) {
    ctx.log(`unknown job type "${job.type}"`);

    return failure('invalid_output');
  }

  const payload = selected.schema.safeParse(job.payload);
  if (!payload.success) {
    ctx.log(`invalid payload: ${payload.error.message}`);

    return failure('invalid_output');
  }

  try {
    return await selected.run(payload.data, ctx);
  } catch (error) {
    ctx.log(error instanceof Error ? error.message : String(error));

    return failure('unknown');
  }
};
