import { lstat, realpath, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { matchesGlob } from './conclude.js';

/** Same names the backend treats as secret files. */
const SECRET_FILES = [
  '.env',
  '.env.*',
  '*.pem',
  '*.key',
  '*.p12',
  '*.pfx',
  '*.p8',
  '*.jks',
  '*.keystore',
  '*.tfvars',
  'id_rsa*',
  'id_ed25519*',
  'id_ecdsa*',
  'credentials*',
  '.npmrc',
  '.netrc',
  '.pypirc',
];

/** A committed template of the environment, with names and no values: not a secret file. */
export const isEnvTemplate = (name: string): boolean =>
  /^\.env(\..+)?\.(example|sample|dist|template)$/.test(name);

const PROTECTED_FOLDERS = [
  '.git',
  '.husky',
  '.githooks',
];

export type DeletePlan = {
  files: string[];
  refused: string[];
};

/**
 * Whether the file at `path` may be removed: `missing` when there is nothing to remove. The rules on
 * names ignore case, as the file system may.
 */
const judge = async (
  root: string,
  path: string,
  allow: string[],
): Promise<'delete' | 'missing' | 'refused'> => {
  const segments = path.split('/');
  const name = basename(path).toLowerCase();
  if (
    path.includes('\\') ||
    path.includes('\0') ||
    segments.some((segment) => segment === '' || segment === '.' || segment === '..') ||
    segments.some((segment) => PROTECTED_FOLDERS.includes(segment.toLowerCase())) ||
    (SECRET_FILES.some((glob) => matchesGlob(glob, name)) && !isEnvTemplate(name)) ||
    !allow.some((glob) => matchesGlob(glob, path))
  ) {
    return 'refused';
  }

  const target = join(root, path);
  const info = await lstat(target).catch((error: NodeJS.ErrnoException) =>
    error.code === 'ENOENT' ? null : error,
  );
  if (info === null) {
    return 'missing';
  }
  if (info instanceof Error || !info.isFile()) {
    return 'refused';
  }
  // Any symlink or different spelling on the way would make the rules above judge another path.
  const parent = await realpath(dirname(target));

  return parent === dirname(target) ? 'delete' : 'refused';
};

/**
 * Checks every path the agent asked to delete, without touching anything. `only`, when given, are
 * the sole paths that may be removed.
 */
export const planDeletes = async (
  worktree: string,
  paths: string[],
  allow: string[],
  only?: string[],
): Promise<DeletePlan> => {
  const root = await realpath(worktree);
  const files = new Set<string>();
  const refused: string[] = [];
  for (const asked of paths) {
    const path = asked.replace(/^(\.\/)+/, '');
    const verdict = await judge(root, path, allow);
    if (verdict === 'refused' || (verdict === 'delete' && only && !only.includes(path))) {
      refused.push(asked);
    } else if (verdict === 'delete') {
      files.add(path);
    }
  }

  return {
    files: [
      ...files,
    ],
    refused,
  };
};

export const deleteFiles = async (worktree: string, files: string[]): Promise<void> => {
  for (const file of files) {
    await rm(join(worktree, file));
  }
};
