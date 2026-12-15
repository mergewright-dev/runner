import { access, mkdir, readFile, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { CommandError } from '../tools/exec.js';
import { changedFiles, git, gitSucceeds } from '../tools/git.js';
import type { SyncPayload } from './schemas.js';
import { failure, type JobContext, type JobOutcome } from './types.js';

const MAX_COMMITS = 50;
const MAX_REJECTION_CHARS = 4_000;

const lines = (text: string): string[] => (text === '' ? [] : text.split('\n'));

/** A conflict marker: the opening and closing lines of a hunk, or the separator alone on its line. */
export const hasConflictMarker = (content: string): boolean =>
  content
    .split('\n')
    .some(
      (line) =>
        line.startsWith('<<<<<<< ') || line.startsWith('>>>>>>> ') || line.trimEnd() === '=======',
    );

const GLOB_TOKENS = new Map([
  ['**/', '(?:.*/)?'],
  ['**', '.*'],
  ['*', '[^/]*'],
  ['?', '[^/]'],
]);

/** `*` matches inside one folder, `**` across folders (`**` plus slash also matches none) and `?` one character. */
export const matchesGlob = (glob: string, path: string): boolean => {
  const regex = glob
    .split(/(\*\*\/|\*\*|\*|\?)/)
    .map((part) => GLOB_TOKENS.get(part) ?? part.replace(/[.+^${}()|[\]\\]/g, '\\$&'))
    .join('');

  return new RegExp(`^${regex}$`).test(path);
};

/** The files among `paths` that still hold a conflict marker. */
const withMarkers = async (worktree: string, paths: string[]): Promise<string[]> => {
  const found: string[] = [];
  for (const path of paths) {
    const content = await readFile(join(worktree, path), 'utf8').catch(() => '');
    if (hasConflictMarker(content)) {
      found.push(path);
    }
  }

  return found;
};

const exists = async (path: string): Promise<boolean> => {
  try {
    await access(path);

    return true;
  } catch {
    return false;
  }
};

const show = (paths: string[]): string => paths.join(', ') || '-';

const nulSeparated = (text: string): string[] => text.split('\0').filter((name) => name !== '');

/**
 * What the worktree holds that the index does not: files edited, deleted or still unmerged, and
 * untracked files. Read without touching the index. Files merged without conflict are staged and
 * match the worktree, so they stay out.
 */
const worktreeChanges = async (ctx: JobContext, worktree: string): Promise<string[]> => {
  const edited = nulSeparated(await git(ctx.exec, worktree, 'diff', '--name-only', '-z'));
  const untracked = nulSeparated(
    await git(ctx.exec, worktree, 'ls-files', '--others', '--exclude-standard', '-z'),
  );

  return [...new Set([...edited, ...untracked])].sort();
};

/**
 * Applies the renames the backend sent, only between allowed paths that are not in conflict. With
 * both files in the worktree the old one is removed; with only the old one, it is moved; without
 * the old one nothing happens, so running it again changes nothing.
 */
const applyRenames = async (
  payload: SyncPayload,
  ctx: JobContext,
  worktree: string,
  permitted: (path: string) => boolean,
): Promise<void> => {
  for (const { from, to } of payload.renames) {
    if (from === to || !permitted(from) || !permitted(to)) {
      ctx.log(`rename ${from} -> ${to} ignored: outside the allowed paths`);
      continue;
    }

    const source = join(worktree, from);
    const target = join(worktree, to);
    if (!(await exists(source))) {
      continue;
    }

    try {
      if (await exists(target)) {
        await rm(source);
        ctx.log(`rename ${from} -> ${to}: removed ${from}`);
      } else {
        await mkdir(dirname(target), { recursive: true });
        await rename(source, target);
        ctx.log(`rename ${from} -> ${to}: moved`);
      }
    } catch (error) {
      ctx.log(`rename ${from} -> ${to} failed: ${String(error)}`);
    }
  }
};

/**
 * Closes a merge the agent resolved, without deciding anything: it refuses leftover markers and
 * changes outside the conflict that the backend did not allow, commits the merge and returns what
 * the branch changed against the base branch. Run again after the merge is committed, it amends the
 * commit with what changed in the worktree since.
 */
export const concludeMerge = async (
  payload: SyncPayload,
  ctx: JobContext,
  worktree: string,
): Promise<JobOutcome> => {
  const base = `origin/${payload.base_branch}`;

  try {
    const merging = await gitSucceeds(
      ctx.exec,
      worktree,
      'rev-parse',
      '--verify',
      '--quiet',
      'MERGE_HEAD',
    );

    // The files in conflict come from the backend: once an agent ran, the index may no longer tell.
    const conflicted =
      payload.conflicted.length > 0
        ? payload.conflicted
        : lines(await git(ctx.exec, worktree, 'diff', '--name-only', '--diff-filter=U'));
    const isAllowed = (path: string): boolean =>
      payload.allowed.some((glob) => matchesGlob(glob, path));

    const permitted = (path: string): boolean => isAllowed(path) && !conflicted.includes(path);

    await applyRenames(payload, ctx, worktree, permitted);

    if (merging) {
      const changed = await worktreeChanges(ctx, worktree);
      const outside = changed.filter((path) => !conflicted.includes(path));
      const accepted = outside.filter(isAllowed);
      const touched = outside.filter((path) => !isAllowed(path));
      ctx.log(
        `conflicted: ${show(conflicted)}; accepted: ${show(accepted)}; refused: ${show(touched)}`,
      );

      const left = await withMarkers(worktree, [...conflicted, ...accepted]);
      if (left.length > 0) {
        ctx.log(`conflict markers left in ${left.join(', ')}; merge kept open`);

        return { ok: true, output: { status: 'unresolved', files: left } };
      }

      if (touched.length > 0) {
        ctx.log(`files without conflict were changed: ${touched.join(', ')}; merge kept open`);

        return { ok: true, output: { status: 'unresolved', files: [], touched } };
      }

      const staged = [...conflicted, ...accepted];
      if (staged.length > 0) {
        await git(ctx.exec, worktree, '--literal-pathspecs', 'add', '--all', '--', ...staged);
      }
      const commit = await ctx.exec('git', ['commit', '--no-edit'], { cwd: worktree });
      if (commit.exitCode !== 0) {
        ctx.log(`merge commit refused: ${commit.output}`);

        return failure('commit_rejected', { message: commit.output.slice(-MAX_REJECTION_CHARS) });
      }
    } else {
      const changed = await worktreeChanges(ctx, worktree);
      if (changed.length > 0) {
        const left = await withMarkers(worktree, changed);
        if (left.length > 0) {
          return { ok: true, output: { status: 'unresolved', files: left } };
        }

        await git(ctx.exec, worktree, 'add', '--all');
        const amend = await ctx.exec('git', ['commit', '--amend', '--no-edit'], { cwd: worktree });
        if (amend.exitCode !== 0) {
          return failure('commit_rejected', { message: amend.output.slice(-MAX_REJECTION_CHARS) });
        }
      }
    }

    const baseSha = await git(ctx.exec, worktree, 'rev-parse', base);
    const parents =
      lines(await git(ctx.exec, worktree, 'rev-list', '--parents', '-n', '1', 'HEAD'))[0]?.split(
        ' ',
      ) ?? [];
    const branchHead = parents[1] ?? '';
    const commits =
      parents.length > 2
        ? lines(
            await git(
              ctx.exec,
              worktree,
              'log',
              `--max-count=${MAX_COMMITS}`,
              '--format=%h %s',
              `${parents[1]}..${parents[2]}`,
            ),
          )
        : [];

    return {
      ok: true,
      output: {
        status: 'merged',
        resolved: true,
        head_sha: await git(ctx.exec, worktree, 'rev-parse', 'HEAD'),
        base_sha: baseSha,
        branch_head: branchHead,
        commits,
      },
      files_changed: await changedFiles(ctx.exec, worktree, baseSha),
      diff: await git(ctx.exec, worktree, 'diff', baseSha),
    };
  } catch (error) {
    if (error instanceof CommandError) {
      ctx.log(error.message);

      return failure('host_error');
    }
    throw error;
  }
};
