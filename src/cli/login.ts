import { writeConfig } from '../config/config.js';
import type { Paths } from '../config/paths.js';

export const login = async (
  paths: Paths,
  options: { url: string; token: string },
): Promise<void> => {
  await writeConfig(paths.config, { url: options.url, token: options.token });
  console.log(`Saved to ${paths.config}. Run \`mergewright doctor\`, then \`mergewright start\`.`);
};
