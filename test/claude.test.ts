import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createPaths } from '../src/config/paths.js';
import { AGENT_TOOLS, ClaudeStream, claudeArgs, claudeScope } from '../src/tools/claude.js';
import { tempDir } from './helpers.js';

const assistant = (id: string, usage: object, content: object[] = []) =>
  JSON.stringify({
    type: 'assistant',
    message: {
      id,
      usage,
      content,
    },
  });

describe('ClaudeStream', () => {
  it('counts each assistant message once, by its latest usage, with the four token kinds', () => {
    const stream = new ClaudeStream();
    const usage = {
      input_tokens: 10,
      cache_creation_input_tokens: 5,
      cache_read_input_tokens: 9000,
      output_tokens: 7,
    };

    stream.push(
      assistant('m1', usage, [
        {
          type: 'text',
          text: 'thinking',
        },
      ]),
    );
    stream.push(
      assistant(
        'm1',
        {
          ...usage,
          output_tokens: 40,
        },
        [
          {
            type: 'tool_use',
            name: 'Edit',
          },
        ],
      ),
    );
    stream.push(
      assistant('m2', {
        input_tokens: 1,
        output_tokens: 2,
      }),
    );

    expect(stream.tokens).toEqual({
      in: 11,
      cacheWrite: 5,
      cacheRead: 9000,
      out: 42,
    });
    expect(stream.budgeted).toBe(58);
  });

  it('takes the usage of the whole run from the result event', () => {
    const stream = new ClaudeStream();
    stream.push(
      assistant('m1', {
        input_tokens: 10,
        output_tokens: 3,
      }),
    );
    stream.push(
      JSON.stringify({
        type: 'result',
        subtype: 'success',
        result: '{}',
        usage: {
          input_tokens: 40,
          cache_creation_input_tokens: 60,
          cache_read_input_tokens: 9000,
          output_tokens: 2500,
        },
      }),
    );

    expect(stream.tokens).toEqual({
      in: 40,
      cacheWrite: 60,
      cacheRead: 9000,
      out: 2500,
    });
    expect(stream.budgeted).toBe(2600);
  });

  const tool = (name: string, input?: object) => ({
    type: 'tool_use',
    name,
    input,
  });
  const lines = (blocks: object[], cwd = '/work/tree') =>
    new ClaudeStream(cwd).push(assistant('m1', {}, blocks));

  it('reads the usage windows from the rate limit event and keeps the latest', () => {
    const stream = new ClaudeStream();
    const event = (fiveHour: number) =>
      JSON.stringify({
        type: 'rate_limit_event',
        rate_limit_info: {
          status: 'allowed',
          unifiedWindows: {
            five_hour: {
              utilization: fiveHour,
              resetsAt: 1_800_000_000,
              status: 'allowed',
            },
            seven_day: {
              utilization: 0.39,
              resetsAt: 1_800_100_000,
              status: 'allowed',
            },
            seven_day_overage_included: {
              utilization: 0.2,
              resetsAt: 1_800_100_000,
            },
          },
        },
      });

    expect(stream.usage).toBeNull();
    expect(stream.push(event(0.02))).toEqual([]);
    stream.push(event(0.31));

    expect(stream.usage).toEqual({
      five_hour: {
        utilization: 0.31,
        resets_at: 1_800_000_000,
      },
      seven_day: {
        utilization: 0.39,
        resets_at: 1_800_100_000,
      },
    });
  });

  it('ignores a rate limit event without readable windows', () => {
    const stream = new ClaudeStream();

    stream.push(
      JSON.stringify({
        type: 'rate_limit_event',
        rate_limit_info: {
          status: 'allowed',
        },
      }),
    );
    stream.push(
      JSON.stringify({
        type: 'rate_limit_event',
        rate_limit_info: {
          unifiedWindows: {
            five_hour: {
              utilization: 'high',
            },
          },
        },
      }),
    );

    expect(stream.usage).toBeNull();
  });

  it('shows the target of each tool', () => {
    expect(
      lines([
        tool('Read', {
          file_path: '/work/tree/a/b.ts',
        }),
      ]),
    ).toEqual([
      'agent: Read a/b.ts',
    ]);
    expect(
      lines([
        tool('Edit', {
          file_path: '/work/tree/a.ts',
        }),
      ]),
    ).toEqual([
      'agent: Edit a.ts',
    ]);
    expect(
      lines([
        tool('Write', {
          file_path: '/work/tree/n.md',
        }),
      ]),
    ).toEqual([
      'agent: Write n.md',
    ]);
    expect(
      lines([
        tool('Grep', {
          pattern: 'conclude',
          path: '/work/tree/src',
        }),
      ]),
    ).toEqual([
      'agent: Grep "conclude" src',
    ]);
    expect(
      lines([
        tool('Grep', {
          pattern: 'x',
          glob: '*.ts',
        }),
      ]),
    ).toEqual([
      'agent: Grep "x" *.ts',
    ]);
    expect(
      lines([
        tool('Glob', {
          pattern: '**/*.ts',
        }),
      ]),
    ).toEqual([
      'agent: Glob **/*.ts',
    ]);
  });

  it('shows only the name of unknown tools or tools without input', () => {
    expect(
      lines([
        tool('Bash', {
          command: 'echo secret',
        }),
      ]),
    ).toEqual([
      'agent: Bash',
    ]);
    expect(
      lines([
        tool('Read'),
      ]),
    ).toEqual([
      'agent: Read',
    ]);
    expect(
      lines([
        tool('Read', {
          file_path: 3,
        }),
      ]),
    ).toEqual([
      'agent: Read',
    ]);
  });

  it('logs every tool_use of a message, ignoring text blocks', () => {
    expect(
      lines([
        tool('Read', {
          file_path: 'a.ts',
        }),
        {
          type: 'text',
          text: 'hi',
        },
        tool('Glob', {
          pattern: '*.md',
        }),
      ]),
    ).toEqual([
      'agent: Read a.ts',
      'agent: Glob *.md',
    ]);
    expect(
      lines([
        {
          type: 'text',
          text: 'hi',
        },
      ]),
    ).toEqual([]);
  });

  it('keeps only the file name for paths outside the worktree', () => {
    expect(
      lines([
        tool('Read', {
          file_path: '/Users/someone/secret/key.txt',
        }),
      ]),
    ).toEqual([
      'agent: Read key.txt',
    ]);
    expect(
      lines([
        tool('Read', {
          file_path: '/work/tree-other/key.txt',
        }),
      ]),
    ).toEqual([
      'agent: Read key.txt',
    ]);
  });

  it('truncates long targets', () => {
    const [line] = lines([
      tool('Grep', {
        pattern: 'a'.repeat(500),
      }),
    ]);

    expect(line).toBe(`agent: Grep "${'a'.repeat(120)}…"`);
    expect(line?.length).toBeLessThan(150);
  });

  it('never logs file content', () => {
    const out = lines([
      tool('Edit', {
        file_path: 'a.ts',
        old_string: 'OLD-SECRET',
        new_string: 'NEW-SECRET',
      }),
      tool('Write', {
        file_path: 'b.ts',
        content: 'CONTENT-SECRET',
      }),
    ]).join('\n');

    expect(out).toBe('agent: Edit a.ts\nagent: Write b.ts');
  });

  const use = (id: string, name: string) => ({
    type: 'tool_use',
    id,
    name,
  });
  const user = (blocks: unknown) =>
    JSON.stringify({
      type: 'user',
      message: {
        role: 'user',
        content: blocks,
      },
    });
  const failed = (toolUseId: string, content?: unknown) => ({
    type: 'tool_result',
    tool_use_id: toolUseId,
    is_error: true,
    content,
  });

  it('counts the calls of each tool in the order of first use, once per tool_use id', () => {
    const stream = new ClaudeStream();

    stream.push(
      assistant('m1', {}, [
        use('t1', 'Read'),
        use('t2', 'Edit'),
      ]),
    );
    stream.push(
      assistant('m1', {}, [
        use('t1', 'Read'),
        use('t2', 'Edit'),
        use('t3', 'Read'),
      ]),
    );
    stream.push(
      assistant('m2', {}, [
        use('t4', 'Glob'),
        {
          type: 'tool_use',
          id: 't5',
        },
      ]),
    );

    expect(stream.tools).toEqual([
      {
        name: 'Read',
        calls: 2,
        errors: 0,
        error_messages: [],
      },
      {
        name: 'Edit',
        calls: 1,
        errors: 0,
        error_messages: [],
      },
      {
        name: 'Glob',
        calls: 1,
        errors: 0,
        error_messages: [],
      },
    ]);
  });

  it('ties a failed tool_result to its tool by the tool_use id', () => {
    const stream = new ClaudeStream();
    stream.push(
      assistant('m1', {}, [
        use('t1', 'Read'),
        use('t2', 'Edit'),
      ]),
    );

    const logged = stream.push(
      user([
        failed('t2', 'String to replace not found'),
        failed('t1', [
          {
            type: 'text',
            text: 'File does not exist.',
          },
          {
            type: 'image',
            source: {},
          },
          {
            type: 'text',
            text: 'Check the path.',
          },
        ]),
      ]),
    );

    expect(logged).toEqual([]);
    expect(stream.tools).toEqual([
      {
        name: 'Read',
        calls: 1,
        errors: 1,
        error_messages: [
          'File does not exist. Check the path.',
        ],
      },
      {
        name: 'Edit',
        calls: 1,
        errors: 1,
        error_messages: [
          'String to replace not found',
        ],
      },
    ]);
  });

  it('ignores results without error, of an unknown id or in an unknown shape', () => {
    const stream = new ClaudeStream();
    stream.push(
      assistant('m1', {}, [
        use('t1', 'Read'),
      ]),
    );

    expect(stream.push(user('plain text of the user'))).toEqual([]);
    expect(
      stream.push(
        JSON.stringify({
          type: 'user',
        }),
      ),
    ).toEqual([]);
    stream.push(
      user([
        {
          type: 'tool_result',
          tool_use_id: 't1',
          content: 'fine',
        },
        {
          type: 'tool_result',
          tool_use_id: 't1',
          is_error: false,
          content: 'fine',
        },
        failed('unknown', 'boom'),
        {
          type: 'tool_result',
          is_error: true,
          content: 'boom',
        },
        {
          type: 'text',
          text: 'hi',
        },
        'loose',
        null,
      ]),
    );

    expect(stream.tools).toEqual([
      {
        name: 'Read',
        calls: 1,
        errors: 0,
        error_messages: [],
      },
    ]);
  });

  it('counts an error without readable text and keeps no message for it', () => {
    const stream = new ClaudeStream();
    stream.push(
      assistant('m1', {}, [
        use('t1', 'Read'),
        use('t2', 'Read'),
        use('t3', 'Read'),
      ]),
    );

    stream.push(
      user([
        failed('t1', {
          odd: true,
        }),
        failed('t2'),
        failed('t3', '  \n '),
      ]),
    );

    expect(stream.tools).toEqual([
      {
        name: 'Read',
        calls: 3,
        errors: 3,
        error_messages: [],
      },
    ]);
  });

  it('masks the error message and only then truncates it', () => {
    const secret = `ghp_${'a'.repeat(30)}`;
    const stream = new ClaudeStream();
    stream.push(
      assistant('m1', {}, [
        use('t1', 'Bash'),
        use('t2', 'Bash'),
        use('t3', 'Bash'),
      ]),
    );

    stream.push(
      user([
        failed('t1', `denied for ${secret}`),
        failed('t2', `${'x'.repeat(290)} ${secret}`),
        failed('t3', 'e'.repeat(500)),
      ]),
    );

    const [bash] = stream.tools;
    expect(bash?.error_messages).toEqual([
      'denied for ***',
      `${'x'.repeat(290)} ***`,
      `${'e'.repeat(300)}…`,
    ]);
    expect(JSON.stringify(bash)).not.toContain('ghp_');
  });

  it('keeps at most five messages per tool and goes on counting the errors', () => {
    const stream = new ClaudeStream();
    const ids = [
      't1',
      't2',
      't3',
      't4',
      't5',
      't6',
      't7',
    ];
    stream.push(
      assistant(
        'm1',
        {},
        ids.map((id) => use(id, 'Edit')),
      ),
    );

    stream.push(user(ids.map((id) => failed(id, `error ${id}`))));

    expect(stream.tools).toEqual([
      {
        name: 'Edit',
        calls: 7,
        errors: 7,
        error_messages: [
          'error t1',
          'error t2',
          'error t3',
          'error t4',
          'error t5',
        ],
      },
    ]);
  });

  it('returns at most fifty tools, with long names truncated', () => {
    const stream = new ClaudeStream();
    const names = Array.from(
      {
        length: 60,
      },
      (_, index) => `Tool${index}`,
    );
    stream.push(
      assistant('m1', {}, [
        use('long', 'n'.repeat(500)),
      ]),
    );
    stream.push(
      assistant(
        'm2',
        {},
        names.map((name) => use(`id-${name}`, name)),
      ),
    );

    expect(stream.tools).toHaveLength(50);
    expect(stream.tools[0]?.name).toBe(`${'n'.repeat(120)}…`);
    expect(stream.tools[49]?.name).toBe('Tool48');
  });

  it('has no tools when the agent used none', () => {
    const stream = new ClaudeStream();
    stream.push(
      assistant('m1', {}, [
        {
          type: 'text',
          text: 'hi',
        },
      ]),
    );
    stream.push(
      user([
        failed('t1', 'boom'),
      ]),
    );

    expect(stream.tools).toEqual([]);
  });

  it('turns a line that is not JSON into itself', () => {
    expect(new ClaudeStream().push('plain')).toEqual([
      'plain',
    ]);
  });

  it('keeps the final text of a successful run', () => {
    const stream = new ClaudeStream();
    stream.push(
      JSON.stringify({
        type: 'result',
        subtype: 'success',
        result: '{"approved":true}',
      }),
    );

    expect(stream.finalText).toBe('{"approved":true}');
    expect(stream.error).toBeNull();
  });

  it('keeps the error of a failed run', () => {
    const stream = new ClaudeStream();
    stream.push(
      JSON.stringify({
        type: 'result',
        subtype: 'error_max_turns',
        is_error: true,
      }),
    );

    expect(stream.finalText).toBeNull();
    expect(stream.error).toBe('error_max_turns');
  });
});

describe('claudeArgs', () => {
  const home = '/home/dev';
  const cwd = '/home/dev/.mergewright/worktrees/abc/7';

  it('loads nothing from the target repository and allows only the given tools', () => {
    const args = claudeArgs(
      {
        tools: [
          'Read',
          'Edit',
        ],
        model: 'sonnet',
        effort: 'medium',
        cwd,
      },
      home,
    );

    expect(args).toEqual(
      expect.arrayContaining([
        '--print',
        '--disable-slash-commands',
        '--strict-mcp-config',
      ]),
    );
    expect(args.join(' ')).toContain('--setting-sources user');
    expect(args.join(' ')).toContain('--permission-mode dontAsk');
    expect(args.join(' ')).toContain('--tools Read,Edit');
    expect(args.join(' ')).toContain('--model sonnet');
    expect(args.join(' ')).toContain('--effort medium');
  });

  it('leaves the model and the effort to the machine when the job names neither', () => {
    const args = claudeArgs(
      {
        tools: [
          'Read',
        ],
        cwd,
      },
      home,
    );

    expect(args).not.toContain('--model');
    expect(args).not.toContain('--effort');
  });

  it('scopes the file tools to the worktree, with Write covered by Edit', () => {
    const args = claudeArgs(
      {
        tools: [
          'Read',
          'Grep',
          'Glob',
          'Edit',
          'Write',
        ],
        cwd,
      },
      home,
    );
    const allowed = args[args.indexOf('--allowed-tools') + 1]?.split(',');

    expect(allowed).toEqual([
      `Read(/${cwd}/**)`,
      `Grep(/${cwd}/**)`,
      `Glob(/${cwd}/**)`,
      `Edit(/${cwd}/**)`,
    ]);
    expect(allowed).not.toContain('Read');
    expect(allowed).not.toContain('Write');
  });

  it('scopes Edit to the globs of the list, anchored at the worktree', () => {
    const args = claudeArgs(
      {
        tools: [
          'Read',
          'Edit',
          'Write',
        ],
        cwd,
        allow: [
          'src/**',
          '*.md',
        ],
      },
      home,
    );
    const allowed = args[args.indexOf('--allowed-tools') + 1]?.split(',');

    expect(allowed).toEqual([
      `Read(/${cwd}/**)`,
      `Edit(/${cwd}/src/**)`,
      `Edit(/${cwd}/*.md)`,
    ]);
  });

  it('allows no edit at all for an empty list', () => {
    const args = claudeArgs(
      {
        tools: [
          'Read',
          'Edit',
        ],
        cwd,
        allow: [],
      },
      home,
    );
    const allowed = args[args.indexOf('--allowed-tools') + 1]?.split(',');

    expect(allowed).toEqual([
      `Read(/${cwd}/**)`,
    ]);
  });

  it('denies the git folder to every file tool, with or without a list', () => {
    for (const allow of [
      undefined,
      [
        '**',
      ],
    ]) {
      const args = claudeArgs(
        {
          tools: [
            'Read',
            'Edit',
          ],
          cwd,
          allow,
        },
        home,
      );
      const denied = args[args.indexOf('--disallowed-tools') + 1]?.split(',') ?? [];

      for (const tool of [
        'Read',
        'Edit',
        'Grep',
        'Glob',
      ]) {
        expect(denied).toContain(`${tool}(/${cwd}/.git)`);
        expect(denied).toContain(`${tool}(/${cwd}/.git/**)`);
      }
    }
  });

  it('denies the credential folders of the home', () => {
    const args = claudeArgs(
      {
        tools: [
          'Read',
          'Edit',
        ],
        cwd,
      },
      home,
    );
    const denied = args[args.indexOf('--disallowed-tools') + 1]?.split(',') ?? [];

    const dirs = [
      '.ssh',
      '.aws',
      '.config',
      '.gnupg',
      '.claude',
      '.docker',
      '.kube',
    ];
    for (const dir of dirs) {
      expect(denied).toContain(`Read(//home/dev/${dir}/**)`);
      expect(denied).toContain(`Edit(//home/dev/${dir}/**)`);
    }
  });

  it('denies the credential files of the home by their exact path', () => {
    const args = claudeArgs(
      {
        tools: [
          'Read',
          'Edit',
        ],
        cwd,
      },
      home,
    );
    const denied = args[args.indexOf('--disallowed-tools') + 1]?.split(',') ?? [];

    for (const file of [
      '.netrc',
      '.npmrc',
      '.gitconfig',
      '.git-credentials',
      '.claude.json',
    ]) {
      for (const tool of [
        'Read',
        'Edit',
        'Grep',
        'Glob',
      ]) {
        expect(denied).toContain(`${tool}(//home/dev/${file})`);
      }
    }
  });
});

describe('claudeScope', () => {
  it('keeps a tool it does not know by its bare name', () => {
    expect(
      claudeScope(
        [
          'WebFetch',
        ],
        '/w',
        '/h',
      ).allowed,
    ).toEqual([
      'WebFetch',
    ]);
  });
});

describe('the secrets of the runner home', () => {
  /** The rule `Tool(//abs/path/**)` as a matcher; `*` stays inside a segment, `**` crosses them. */
  const matches = (rule: string, tool: string, file: string): boolean => {
    const body = rule.match(/^(\w+)\((.*)\)$/);
    if (!body || body[1] !== tool) {
      return false;
    }
    const pattern = (body[2] ?? '')
      .slice(1)
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*\*/g, '@@')
      .replace(/\*/g, '[^/]*')
      .replace(/@@/g, '.*');

    return new RegExp(`^${pattern}$`).test(file);
  };
  const denies = (denied: string[], file: string) =>
    [
      'Read',
      'Edit',
      'Grep',
      'Glob',
    ].some((tool) => denied.some((rule) => matches(rule, tool, file)));
  const denyList = (args: string[]) =>
    args[args.indexOf('--disallowed-tools') + 1]?.split(',') ?? [];

  it('does not deny the worktree under ~/.mergewright, but denies its config and lock', async () => {
    const home = await tempDir('mergewright-home-');
    const runner = createPaths(join(home, '.mergewright'), 'https://backend.test');
    const cwd = runner.worktree(1);
    await mkdir(cwd, {
      recursive: true,
    });
    await writeFile(join(cwd, 'a.ts'), '');

    const denied = denyList(
      claudeArgs(
        {
          tools: [
            ...AGENT_TOOLS,
          ],
          cwd,
          secrets: [
            runner.config,
            runner.lock,
          ],
        },
        home,
      ),
    );

    expect(denies(denied, join(cwd, 'a.ts'))).toBe(false);
    expect(denies(denied, join(cwd, 'src', 'deep', 'b.ts'))).toBe(false);
    expect(denies(denied, join(cwd, '.git'))).toBe(true);
    expect(denies(denied, runner.config)).toBe(true);
    expect(denies(denied, runner.lock)).toBe(true);
    expect(denies(denied, join(home, '.ssh', 'id_rsa'))).toBe(true);
  });

  it('keeps denying the default config of the home even when the runner passes no secrets', async () => {
    const home = await tempDir('mergewright-home-');
    const cwd = createPaths(join(home, '.mergewright')).worktree(1);
    await mkdir(cwd, {
      recursive: true,
    });

    const denied = denyList(
      claudeArgs(
        {
          tools: [
            ...AGENT_TOOLS,
          ],
          cwd,
        },
        home,
      ),
    );

    expect(denies(denied, join(cwd, 'a.ts'))).toBe(false);
    expect(denies(denied, join(home, '.mergewright', 'config.json'))).toBe(true);
    expect(denies(denied, join(home, '.mergewright', 'runner.lock'))).toBe(true);
  });

  it('denies the config and lock of a MERGEWRIGHT_HOME outside the home', async () => {
    const home = await tempDir('mergewright-home-');
    const custom = await tempDir('mergewright-custom-');
    const runner = createPaths(custom, 'https://backend.test');
    const cwd = runner.worktree(2);
    await mkdir(cwd, {
      recursive: true,
    });

    const denied = denyList(
      claudeArgs(
        {
          tools: [
            ...AGENT_TOOLS,
          ],
          cwd,
          secrets: [
            runner.config,
            runner.lock,
          ],
        },
        home,
      ),
    );

    expect(denies(denied, join(cwd, 'a.ts'))).toBe(false);
    expect(denies(denied, runner.config)).toBe(true);
    expect(denies(denied, runner.lock)).toBe(true);
  });
});
