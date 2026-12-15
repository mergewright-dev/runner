import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z } from 'zod';

const configSchema = z.object({
  url: z.url(),
  token: z.string().min(1),
});

export type Config = z.infer<typeof configSchema>;

export class MissingConfigError extends Error {
  constructor(path: string) {
    super(`No config at ${path}. Run \`mergewright login --url <url> --token <token>\`.`);
  }
}

export const readConfig = async (path: string): Promise<Config> => {
  const raw = await readFile(path, 'utf8').catch(() => {
    throw new MissingConfigError(path);
  });

  return configSchema.parse(JSON.parse(raw));
};

export const writeConfig = async (path: string, config: Config): Promise<void> => {
  const valid = configSchema.parse(config);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, `${JSON.stringify(valid, null, 2)}\n`, { mode: 0o600 });
  await chmod(path, 0o600);
};
