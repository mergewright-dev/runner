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

  it('turns tool calls into log lines', () => {
    const stream = new ClaudeStream();

    expect(stream.push(assistant('m1', {}, [{ type: 'tool_use', name: 'Read' }]))).toBe(
      'agent: Read',
    );
    expect(stream.push(assistant('m2', {}, [{ type: 'text', text: 'hi' }]))).toBeNull();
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
