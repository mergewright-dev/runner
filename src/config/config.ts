import { chmod, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z } from 'zod';

const LOCAL_HOSTS = new Set([
  'localhost',
  '127.0.0.1',
  '[::1]',
]);

const isSecureUrl = (value: string): boolean => {
  const url = URL.canParse(value) ? new URL(value) : null;

  return (
    url !== null &&
    (url.protocol === 'https:' || (url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname)))
  );
};

const SECURE_URL_MESSAGE = 'The backend URL must use https (http is accepted only for localhost).';

/** The token travels in every request, so only https is accepted; plain http only for a local backend. */
export const assertSecureUrl = (value: string): void => {
  if (!URL.canParse(value)) {
    throw new Error(`Invalid backend URL: ${value}`);
  }
  if (!isSecureUrl(value)) {
    throw new Error(SECURE_URL_MESSAGE);
  }
};

const configSchema = z.object({
  url: z.url().refine(isSecureUrl, SECURE_URL_MESSAGE),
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

/** Whether the config file is readable only by its owner (never true where chmod has no effect, as on Windows). */
export const isOwnerOnly = async (path: string): Promise<boolean> =>
  process.platform !== 'win32' && ((await stat(path)).mode & 0o077) === 0;

export const writeConfig = async (path: string, config: Config): Promise<void> => {
  const valid = configSchema.parse(config);
  await mkdir(dirname(path), {
    recursive: true,
    mode: 0o700,
  });
  await writeFile(path, `${JSON.stringify(valid, null, 2)}\n`, {
    mode: 0o600,
  });
  await chmod(path, 0o600);
};
