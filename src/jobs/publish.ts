import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { holdsSecret, mask } from '../mask/mask.js';
import { CommandError, run } from '../tools/exec.js';
import { git, gitCommit, gitRemote, gitSucceeds, NETWORK_TIMEOUT_MS } from '../tools/git.js';
import { isEnvTemplate } from './delete.js';
import type { PublishPayload } from './schemas.js';
import { failure, type JobContext, type JobOutcome } from './types.js';
import { requireWorktree, staysInside } from './worktree.js';

/** How much of the refused commit's output goes back, from its end, where the hook says why. */
const MAX_REJECTION_CHARS = 4_000;

/** Biggest new file the secret scan reads; a bigger one is not source and is left to the host's own scanner. */
const MAX_SCANNED_BYTES = 1_000_000;

/** `.env` and `.env.local` hold secrets; `.env.example` and the like are the template. */
const isEnvFile = (path: string): boolean =>
  /^\.env(\..+)?$/.test(basename(path)) && !isEnvTemplate(basename(path));

/** The environment templates already tracked whose added lines look like holding a secret. */
const templatesWithSecrets = async (ctx: JobContext, worktree: string): Promise<string[]> => {
  const changed = await git(ctx.exec, worktree, 'diff', '--name-only', '-z', 'HEAD');
  const found: string[] = [];
  for (const path of changed.split('\0').filter((name) => isEnvTemplate(basename(name)))) {
    const diff = await git(ctx.exec, worktree, 'diff', '--unified=0', 'HEAD', '--', path);
    const added = diff
      .split('\n')
      .filter((line) => line.startsWith('+') && !line.startsWith('+++'))
      .join('\n');
    if (holdsSecret(added)) {
      found.push(path);
    }
  }

  return found;
};

/** The new files that look like they hold a secret: by their name or by a token or key inside. */
const newFilesWithSecrets = async (ctx: JobContext, worktree: string): Promise<string[]> => {
  const listed = await git(ctx.exec, worktree, 'ls-files', '--others', '--exclude-standard', '-z');
  const found: string[] = [];
  for (const path of listed.split('\0').filter((name) => name !== '')) {
    if (isEnvFile(path)) {
      found.push(path);
      continue;
    }
    const target = join(worktree, path);
    const info = await lstat(target).catch(() => null);
    if (info === null || !info.isFile() || info.size > MAX_SCANNED_BYTES) {
      continue;
    }
    const content = await readFile(target).catch(() => null);
    if (content !== null && !content.includes(0) && holdsSecret(content.toString('utf8'))) {
      found.push(path);
    }
  }

  return found;
};

export const publish = async (payload: PublishPayload, ctx: JobContext): Promise<JobOutcome> => {
  const worktree = requireWorktree(payload.execution_id, ctx);
  const gh = (...args: string[]) =>
    run(ctx.exec, 'gh', args, {
      cwd: worktree,
      timeoutMs: NETWORK_TIMEOUT_MS,
      signal: ctx.signal,
    });

  try {
    const branch = await git(ctx.exec, worktree, 'rev-parse', '--abbrev-ref', 'HEAD');
    if (branch === 'HEAD' || branch === payload.base_branch) {
      ctx.log(
        `refusing to publish: the worktree is on ${branch === 'HEAD' ? 'a detached HEAD' : branch}`,
      );

      return failure('invalid_output', {
        message: `the worktree is on ${branch === 'HEAD' ? 'a detached HEAD' : `the base branch ${branch}`}`,
      });
    }

    for (const [path, content] of Object.entries(payload.files ?? {})) {
      const target = join(worktree, path);
      if (!(await staysInside(worktree, target))) {
        ctx.log(`refusing to write ${path}: it resolves outside the worktree`);

        return failure('invalid_output', {
          message: `${path} resolves outside the worktree`,
        });
      }
      await mkdir(dirname(target), {
        recursive: true,
      });
      await writeFile(target, content);
      ctx.log(`wrote ${path}`);
    }

    const leaking = [
      ...(await newFilesWithSecrets(ctx, worktree)),
      ...(await templatesWithSecrets(ctx, worktree)),
    ];
    if (leaking.length > 0) {
      const message = `refusing to commit: ${leaking.join(', ')} look(s) like holding a secret`;
      ctx.log(message);

      return failure('invalid_output', {
        message,
      });
    }

    await git(ctx.exec, worktree, 'add', '--all');
    if (!(await gitSucceeds(ctx.exec, worktree, 'diff', '--cached', '--quiet'))) {
      ctx.log('committing changes');
      const message = payload.commit_message ?? payload.title;
      const commit = await gitCommit(ctx.exec, worktree, message);
      if (commit.exitCode !== 0) {
        ctx.log(`commit refused: ${commit.output}`);

        return failure('commit_rejected', {
          message: mask(commit.output).slice(-MAX_REJECTION_CHARS),
          ...(commit.refusedBy === null
            ? {}
            : {
                hook: commit.refusedBy,
              }),
        });
      }
    }

    ctx.log(`pushing ${branch}`);
    await gitRemote(
      ctx.exec,
      worktree,
      ctx.signal,
      'push',
      '--set-upstream',
      '--',
      'origin',
      branch,
    );

    const existing = await gh(
      'pr',
      'list',
      '--head',
      branch,
      '--state',
      'open',
      '--json',
      'url',
      '--jq',
      '.[0].url // empty',
    );
    let prUrl: string;
    if (existing === '') {
      ctx.log('opening pull request');
      prUrl = await gh(
        'pr',
        'create',
        '--head',
        branch,
        '--base',
        payload.base_branch,
        '--title',
        payload.title,
        '--body',
        payload.body,
      );
    } else {
      prUrl = existing;
      ctx.log(`updating ${prUrl}`);
      await gh('pr', 'edit', prUrl, '--title', payload.title, '--body', payload.body);
    }

    if (payload.comment) {
      await gh('pr', 'comment', prUrl, '--body', payload.comment);
    }

    return {
      ok: true,
      output: {
        pr_url: prUrl,
        head_sha: await git(ctx.exec, worktree, 'rev-parse', 'HEAD'),
      },
    };
  } catch (error) {
    if (error instanceof CommandError) {
      ctx.log(error.message);

      return failure('host_error');
    }
    throw error;
  }
};
