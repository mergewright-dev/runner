import { describe, expect, it } from 'vitest';
import {
  agentSchema,
  checksSchema,
  prepareSchema,
  publishSchema,
  syncSchema,
} from '../src/jobs/schemas.js';

const prepare = (overrides: object) => ({
  execution_id: 1,
  repo_url: 'https://github.com/acme/app.git',
  base_branch: 'main',
  branch: 'mergewright/T-1',
  ...overrides,
});

describe('prepareSchema', () => {
  it.each([
    [
      'https://github.com/acme/app.git',
    ],
    [
      'https://github.com/acme/app',
    ],
    [
      'git@github.com:acme/app.git',
    ],
    [
      'git@gitlab.com:group/sub/app',
    ],
  ])('accepts the repo_url %s', (repo_url) => {
    expect(
      prepareSchema.safeParse(
        prepare({
          repo_url,
        }),
      ).success,
    ).toBe(true);
  });

  it.each([
    [
      '--upload-pack=touch /tmp/pwned',
    ],
    [
      '-x',
    ],
    [
      'ext::sh -c touch% /tmp/pwned',
    ],
    [
      'file:///etc',
    ],
    [
      '/local/path',
    ],
    [
      'http://github.com/acme/app',
    ],
    [
      'ssh://git@github.com/acme/app',
    ],
    [
      'https://github.com/acme/app\n--upload-pack=x',
    ],
    [
      'https://github.com/acme/app --upload-pack=x',
    ],
    [
      'git@github.com:-x/app',
    ],
    [
      'git@-oProxyCommand=x:acme/app',
    ],
  ])('refuses the repo_url %s', (repo_url) => {
    expect(
      prepareSchema.safeParse(
        prepare({
          repo_url,
        }),
      ).success,
    ).toBe(false);
  });

  it.each([
    [
      '--upload-pack=x',
    ],
    [
      '-x',
    ],
    [
      'a..b',
    ],
    [
      'feat/../x',
    ],
    [
      'feat\nx',
    ],
    [
      'feat\u0000x',
    ],
    [
      'feat x',
    ],
    [
      '~x',
    ],
    [
      '^x',
    ],
  ])('refuses the branch %s', (branch) => {
    expect(
      prepareSchema.safeParse(
        prepare({
          branch,
        }),
      ).success,
    ).toBe(false);
    expect(
      prepareSchema.safeParse(
        prepare({
          base_branch: branch,
        }),
      ).success,
    ).toBe(false);
  });

  it('refuses a branch equal to the base branch', () => {
    expect(
      prepareSchema.safeParse(
        prepare({
          branch: 'main',
          base_branch: 'main',
        }),
      ).success,
    ).toBe(false);
  });

  it('accepts ordinary branch names', () => {
    expect(
      prepareSchema.safeParse(
        prepare({
          branch: 'release/1.2.x_a-b',
        }),
      ).success,
    ).toBe(true);
  });
});

describe('execution_id and timeout_s', () => {
  const agent = {
    prompt: 'p',
    tools: [
      'Read',
    ],
    max_tokens: 1,
  };

  it('lets the agent job go without execution_id', () => {
    expect(agentSchema.safeParse(agent).success).toBe(true);
  });

  it('takes a positive integer timeout_s on the agent job', () => {
    for (const [timeout, valid] of [
      [
        90,
        true,
      ],
      [
        0,
        false,
      ],
      [
        -5,
        false,
      ],
      [
        1.5,
        false,
      ],
    ] as const) {
      expect(
        agentSchema.safeParse({
          ...agent,
          timeout_s: timeout,
        }).success,
      ).toBe(valid);
    }
  });

  it('still requires execution_id on the other jobs', () => {
    expect(
      prepareSchema.safeParse({
        repo_url: 'https://git.test/a.git',
        base_branch: 'main',
        branch: 'b',
      }).success,
    ).toBe(false);
    expect(
      checksSchema.safeParse({
        commands: [],
      }).success,
    ).toBe(false);
    expect(
      publishSchema.safeParse({
        base_branch: 'main',
        title: 't',
        body: '',
      }).success,
    ).toBe(false);
    expect(
      syncSchema.safeParse({
        base_branch: 'main',
      }).success,
    ).toBe(false);
  });
});

describe('other refs', () => {
  it('refuses a base_ref that looks like an option', () => {
    const agent = {
      execution_id: 1,
      prompt: 'p',
      tools: [
        'Read',
      ],
      max_tokens: 1,
    };

    expect(
      agentSchema.safeParse({
        ...agent,
        base_ref: '--output=/tmp/x',
      }).success,
    ).toBe(false);
    expect(
      agentSchema.safeParse({
        ...agent,
        base_ref: 'a1b2c3d',
      }).success,
    ).toBe(true);
    expect(
      syncSchema.safeParse({
        execution_id: 1,
        base_branch: '-x',
      }).success,
    ).toBe(false);
    expect(
      publishSchema.safeParse({
        execution_id: 1,
        base_branch: '-x',
        title: 't',
        body: '',
      }).success,
    ).toBe(false);
  });
});
