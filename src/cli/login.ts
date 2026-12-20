import { writeConfig } from '../config/config.js';
import type { Paths } from '../config/paths.js';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** The token travels in every request, so only https is accepted; plain http only for a local backend. */
export const assertSecureUrl = (value: string): void => {
  const url = URL.canParse(value) ? new URL(value) : null;
  if (url === null) {
    throw new Error(`Invalid backend URL: ${value}`);
  }
  if (url.protocol === 'https:' || (url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname))) {
    return;
  }

  throw new Error('The backend URL must use https (http is accepted only for localhost).');
};

export const login = async (
  paths: Paths,
  options: { url: string; token: string },
): Promise<void> => {
  assertSecureUrl(options.url);
  await writeConfig(paths.config, { url: options.url, token: options.token });
  console.log(`Saved to ${paths.config}. Run \`mergewright doctor\`, then \`mergewright start\`.`);
};
