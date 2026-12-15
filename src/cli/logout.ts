import { rm } from 'node:fs/promises';
import type { Paths } from '../config/paths.js';

export const logout = async (paths: Paths): Promise<void> => {
  try {
    await rm(paths.config);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      console.log('Not logged in: no config found.');
      return;
    }
    throw error;
  }
  console.log(`Removed ${paths.config}.`);
};
