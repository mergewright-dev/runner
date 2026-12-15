import { describe, expect, it } from 'vitest';
import { ClaudeStream, claudeArgs } from '../src/tools/claude.js';

const assistant = (id: string, usage: object, content: object[] = []) =>
  JSON.stringify({ type: 'assistant', message: { id, usage, content } });

describe('ClaudeStream', () => {
  it('counts each assistant message once, by its latest usage, with the four token kinds', () => {
    const stream = new ClaudeStream();
    const usage = {
      input_tokens: 10,
      cache_creation_input_tokens: 5,
      cache_read_input_tokens: 9000,
      output_tokens: 7,
    };

    stream.push(assistant('m1', usage, [{ type: 'text', text: 'thinking' }]));
    stream.push(
      assistant('m1', { ...usage, output_tokens: 40 }, [{ type: 'tool_use', name: 'Edit' }]),
    );
    stream.push(assistant('m2', { input_tokens: 1, output_tokens: 2 }));

    expect(stream.tokens).toEqual({ in: 11, cacheWrite: 5, cacheRead: 9000, out: 42 });
    expect(stream.budgeted).toBe(58);
  });

  it('takes the usage of the whole run from the result event', () => {
    const stream = new ClaudeStream();
    stream.push(assistant('m1', { input_tokens: 10, output_tokens: 3 }));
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

    expect(stream.tokens).toEqual({ in: 40, cacheWrite: 60, cacheRead: 9000, out: 2500 });
    expect(stream.budgeted).toBe(2600);
  });

  const tool = (name: string, input?: object) => ({ type: 'tool_use', name, input });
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
            five_hour: { utilization: fiveHour, resetsAt: 1_800_000_000, status: 'allowed' },
            seven_day: { utilization: 0.39, resetsAt: 1_800_100_000, status: 'allowed' },
            seven_day_overage_included: { utilization: 0.2, resetsAt: 1_800_100_000 },
          },
        },
      });

    expect(stream.usage).toBeNull();
    expect(stream.push(event(0.02))).toEqual([]);
    stream.push(event(0.31));

    expect(stream.usage).toEqual({
      five_hour: { utilization: 0.31, resets_at: 1_800_000_000 },
      seven_day: { utilization: 0.39, resets_at: 1_800_100_000 },
    });
  });

  it('ignores a rate limit event without readable windows', () => {
    const stream = new ClaudeStream();

    stream.push(
      JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } }),
    );
    stream.push(
      JSON.stringify({
        type: 'rate_limit_event',
        rate_limit_info: { unifiedWindows: { five_hour: { utilization: 'high' } } },
      }),
    );

    expect(stream.usage).toBeNull();
  });

  it('shows the target of each tool', () => {
    expect(lines([tool('Read', { file_path: '/work/tree/a/b.ts' })])).toEqual([
      'agent: Read a/b.ts',
    ]);
    expect(lines([tool('Edit', { file_path: '/work/tree/a.ts' })])).toEqual(['agent: Edit a.ts']);
    expect(lines([tool('Write', { file_path: '/work/tree/n.md' })])).toEqual(['agent: Write n.md']);
    expect(lines([tool('Grep', { pattern: 'conclude', path: '/work/tree/src' })])).toEqual([
      'agent: Grep "conclude" src',
    ]);
    expect(lines([tool('Grep', { pattern: 'x', glob: '*.ts' })])).toEqual(['agent: Grep "x" *.ts']);
    expect(lines([tool('Glob', { pattern: '**/*.ts' })])).toEqual(['agent: Glob **/*.ts']);
  });

  it('shows only the name of unknown tools or tools without input', () => {
    expect(lines([tool('Bash', { command: 'echo secret' })])).toEqual(['agent: Bash']);
    expect(lines([tool('Read')])).toEqual(['agent: Read']);
    expect(lines([tool('Read', { file_path: 3 })])).toEqual(['agent: Read']);
  });

  it('logs every tool_use of a message, ignoring text blocks', () => {
    expect(
      lines([
        tool('Read', { file_path: 'a.ts' }),
        { type: 'text', text: 'hi' },
        tool('Glob', { pattern: '*.md' }),
      ]),
    ).toEqual(['agent: Read a.ts', 'agent: Glob *.md']);
    expect(lines([{ type: 'text', text: 'hi' }])).toEqual([]);
  });

  it('keeps only the file name for paths outside the worktree', () => {
    expect(lines([tool('Read', { file_path: '/Users/someone/secret/key.txt' })])).toEqual([
      'agent: Read key.txt',
    ]);
    expect(lines([tool('Read', { file_path: '/work/tree-other/key.txt' })])).toEqual([
      'agent: Read key.txt',
    ]);
  });

  it('truncates long targets', () => {
    const [line] = lines([tool('Grep', { pattern: 'a'.repeat(500) })]);

    expect(line).toBe(`agent: Grep "${'a'.repeat(120)}…"`);
    expect(line?.length).toBeLessThan(150);
  });

  it('never logs file content', () => {
    const out = lines([
      tool('Edit', { file_path: 'a.ts', old_string: 'OLD-SECRET', new_string: 'NEW-SECRET' }),
      tool('Write', { file_path: 'b.ts', content: 'CONTENT-SECRET' }),
    ]).join('\n');

    expect(out).toBe('agent: Edit a.ts\nagent: Write b.ts');
  });

  it('turns a line that is not JSON into itself', () => {
    expect(new ClaudeStream().push('plain')).toEqual(['plain']);
  });

  it('keeps the final text of a successful run', () => {
    const stream = new ClaudeStream();
    stream.push(
      JSON.stringify({ type: 'result', subtype: 'success', result: '{"approved":true}' }),
    );

    expect(stream.finalText).toBe('{"approved":true}');
    expect(stream.error).toBeNull();
  });

  it('keeps the error of a failed run', () => {
    const stream = new ClaudeStream();
    stream.push(JSON.stringify({ type: 'result', subtype: 'error_max_turns', is_error: true }));

    expect(stream.finalText).toBeNull();
    expect(stream.error).toBe('error_max_turns');
  });
});

describe('claudeArgs', () => {
  it('loads nothing from the target repository and allows only the given tools', () => {
    const args = claudeArgs({ tools: ['Read', 'Edit'], model: 'sonnet' });

    expect(args).toEqual(
      expect.arrayContaining(['--print', '--disable-slash-commands', '--strict-mcp-config']),
    );
    expect(args.join(' ')).toContain('--setting-sources user');
    expect(args.join(' ')).toContain('--permission-mode dontAsk');
    expect(args.join(' ')).toContain('--allowed-tools Read,Edit');
    expect(args.join(' ')).toContain('--tools Read,Edit');
    expect(args.join(' ')).toContain('--model sonnet');
  });
});
