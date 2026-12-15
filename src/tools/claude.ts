import { execa } from 'execa';
import { tail } from './exec.js';

export type ClaudeRequest = {
  cwd: string;
  prompt: string;
  tools: string[];
  maxTokens: number;
  model?: string;
  signal: AbortSignal;
  onLine: (line: string) => void;
};

/** The four token kinds Claude Code reports for a run. */
export type Tokens = { in: number; cacheWrite: number; cacheRead: number; out: number };

export type ClaudeOutcome =
  | { status: 'completed'; text: string; tokens: Tokens }
  | { status: 'budget_exceeded' | 'failed'; message: string; tokens: Tokens };

export type RunClaude = (request: ClaudeRequest) => Promise<ClaudeOutcome>;

type Usage = {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
};

type StreamEvent = {
  type?: string;
  subtype?: string;
  is_error?: boolean;
  result?: string;
  usage?: Usage;
  message?: {
    id?: string;
    usage?: Usage;
    content?: { type: string; text?: string; name?: string }[];
  };
};

const count = (usage: Usage): Tokens => ({
  in: usage.input_tokens ?? 0,
  cacheWrite: usage.cache_creation_input_tokens ?? 0,
  cacheRead: usage.cache_read_input_tokens ?? 0,
  out: usage.output_tokens ?? 0,
});

/**
 * Reads Claude Code `stream-json` events and keeps the token count. While the run goes, the count
 * is the sum of the assistant messages, each counted once by its latest usage; it is an estimate
 * that keeps the budget check going. The `result` event carries the usage of the whole run, and
 * once it arrives it replaces the estimate. The budget leaves cache reads out: they repeat the
 * whole context on every turn and grow with the turns, not with the work.
 */
export class ClaudeStream {
  finalText: string | null = null;
  error: string | null = null;
  private readonly usageByMessage = new Map<string, Tokens>();
  private finalUsage: Tokens | null = null;

  /** Returns a short human line for the log, or null when the event has nothing worth showing. */
  push(line: string): string | null {
    let event: StreamEvent;
    try {
      event = JSON.parse(line) as StreamEvent;
    } catch {
      return line;
    }

    if (event.type === 'assistant' && event.message) {
      const { id, usage, content = [] } = event.message;
      if (usage && id) {
        this.usageByMessage.set(id, count(usage));
      }
      const tool = content.find((block) => block.type === 'tool_use');

      return tool?.name ? `agent: ${tool.name}` : null;
    }

    if (event.type === 'result') {
      if (event.usage) {
        this.finalUsage = count(event.usage);
      }
      if (event.is_error || event.subtype !== 'success') {
        this.error = event.result ?? event.subtype ?? 'Claude Code ended with an error';
      } else {
        this.finalText = event.result ?? '';
      }
    }

    return null;
  }

  get tokens(): Tokens {
    if (this.finalUsage) {
      return this.finalUsage;
    }
    const sum = (key: keyof Tokens) =>
      [...this.usageByMessage.values()].reduce((total, usage) => total + usage[key], 0);

    return {
      in: sum('in'),
      cacheWrite: sum('cacheWrite'),
      cacheRead: sum('cacheRead'),
      out: sum('out'),
    };
  }

  /** What counts against the budget: everything but the cache reads. */
  get budgeted(): number {
    const { in: input, cacheWrite, out } = this.tokens;

    return input + cacheWrite + out;
  }
}

export const claudeArgs = (request: Pick<ClaudeRequest, 'tools' | 'model'>): string[] => [
  '--print',
  '--output-format',
  'stream-json',
  '--verbose',
  '--setting-sources',
  'user',
  '--disable-slash-commands',
  '--strict-mcp-config',
  '--permission-mode',
  'dontAsk',
  '--tools',
  request.tools.join(','),
  '--allowed-tools',
  request.tools.join(','),
  ...(request.model ? ['--model', request.model] : []),
];

export const runClaude: RunClaude = async (request) => {
  const stream = new ClaudeStream();
  const subprocess = execa('claude', claudeArgs(request), {
    cwd: request.cwd,
    input: request.prompt,
    cancelSignal: request.signal,
    reject: false,
    stderr: 'pipe',
  });
  let budgetExceeded = false;

  for await (const line of subprocess.iterable()) {
    const logLine = stream.push(line);
    if (logLine) {
      request.onLine(logLine);
    }
    if (stream.budgeted > request.maxTokens && !budgetExceeded) {
      budgetExceeded = true;
      subprocess.kill();
    }
  }

  const result = await subprocess;
  const tokens = { tokens: stream.tokens };

  if (budgetExceeded) {
    return {
      status: 'budget_exceeded',
      message: `Token ceiling of ${request.maxTokens} exceeded`,
      ...tokens,
    };
  }
  if (stream.finalText !== null) {
    return { status: 'completed', text: stream.finalText, ...tokens };
  }

  return {
    status: 'failed',
    message:
      stream.error ??
      `Claude Code exited with ${result.exitCode}: ${tail(String(result.stderr ?? ''), 2_000)}`,
    ...tokens,
  };
};
