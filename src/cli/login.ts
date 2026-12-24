import { ApiError, createApi, UnauthorizedError } from '../api/client.js';
import { assertSecureUrl, isOwnerOnly, writeConfig } from '../config/config.js';
import type { Paths } from '../config/paths.js';

export const TOKEN_ENV = 'MERGEWRIGHT_TOKEN';

export type LoginOptions = {
  url: string;
  token?: string;
  tokenStdin?: boolean;
};

export type LoginDeps = {
  env?: NodeJS.ProcessEnv;
  readStdin?: () => Promise<string>;
  fetchImpl?: typeof fetch;
  print?: (line: string) => void;
};

const readProcessStdin = async (): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.from(chunk as Uint8Array));
  }

  return Buffer.concat(chunks).toString('utf8');
};

/** Where the token comes from, in order: stdin, `--token`, then the environment. */
const resolveToken = async (
  options: LoginOptions,
  env: NodeJS.ProcessEnv,
  readStdin: () => Promise<string>,
  print: (line: string) => void,
): Promise<string> => {
  let token: string | undefined;
  if (options.tokenStdin) {
    token = (await readStdin()).trim();
  } else if (options.token !== undefined) {
    print(
      '! --token stays in your shell history and is visible in `ps`. Prefer --token-stdin or the MERGEWRIGHT_TOKEN variable.',
    );
    token = options.token.trim();
  } else {
    token = env[TOKEN_ENV]?.trim();
  }

  if (!token) {
    throw new Error(
      `No token given. Pipe it with --token-stdin, set ${TOKEN_ENV}, or pass --token <token>.`,
    );
  }

  return token;
};

/** One light, read-only call that proves the backend is reachable and the token is accepted. */
export const checkBackend = async (
  config: {
    url: string;
    token: string;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<void> => {
  await createApi(config, fetchImpl).removableWorktrees([
    1,
  ]);
};

export const login = async (
  paths: Paths,
  options: LoginOptions,
  {
    env = process.env,
    readStdin = readProcessStdin,
    fetchImpl,
    print = console.log,
  }: LoginDeps = {},
): Promise<void> => {
  assertSecureUrl(options.url);
  const token = await resolveToken(options, env, readStdin, print);
  const config = {
    url: options.url,
    token,
  };

  let unverified: string | null = null;
  try {
    await checkBackend(config, fetchImpl);
  } catch (error) {
    if (error instanceof UnauthorizedError) {
      throw new Error('The backend refused this token (401). Nothing was saved; check the token.');
    }
    // The backend being down must not block the login: save, and say it was not checked.
    unverified =
      error instanceof ApiError
        ? error.message
        : `could not reach ${options.url}${error instanceof Error ? ` (${error.message})` : ''}`;
  }

  await writeConfig(paths.config, config);
  print(`Saved to ${paths.config}.`);
  if (unverified !== null) {
    print(`! The token was not verified: ${unverified}. Run \`mergewright doctor\` to retry.`);
  }
  if (!(await isOwnerOnly(paths.config))) {
    print(
      `! Could not restrict ${paths.config} to your user (not supported on this system). Protect it yourself.`,
    );
  }
  print('Run `mergewright doctor`, then `mergewright start`.');
};
