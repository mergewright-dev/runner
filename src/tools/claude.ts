import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, relative } from 'node:path';
import { execa } from 'execa';
import { mask } from '../mask/mask.js';
import { killGroup, tail, trackGroup, waitGroupExit } from './exec.js';

export type ClaudeRequest = {
  cwd: string;
  prompt: string;
  tools: string[];
  maxTokens: number;
  model?: string;
  effort?: string;
  /** Globs, relative to the worktree, of the files the agent may change. Absent: any file of the worktree. */
  allow?: string[];
  signal: AbortSignal;
  onLine: (line: string) => void;
  /** Wall-clock ceiling of the run; defaults to `agentTimeoutMs()`. */
  timeoutMs?: number;
  /** Exact files the agent never touches, such as the config and the lock of this runner's home. */
  secrets?: string[];
};

/** How long one agent run may last when the runner is not told otherwise. */
export const DEFAULT_AGENT_TIMEOUT_MINUTES = 60;

/** The ceiling of one agent run: `MERGEWRIGHT_AGENT_TIMEOUT_MINUTES` of the runner, else 60 minutes. */
export const agentTimeoutMs = (env: NodeJS.ProcessEnv = process.env): number => {
  const minutes = Number(env.MERGEWRIGHT_AGENT_TIMEOUT_MINUTES);

  return (
    (Number.isFinite(minutes) && minutes > 0 ? minutes : DEFAULT_AGENT_TIMEOUT_MINUTES) * 60_000
  );
};

/** The four token kinds Claude Code reports for a run. */
export type Tokens = {
  in: number;
  cacheWrite: number;
  cacheRead: number;
  out: number;
};

/** How much of one Claude usage window is spent (0 to 1) and when it resets, in Unix seconds. */
export type UsageWindow = {
  utilization: number;
  resets_at: number;
};

/** The usage windows of the Claude account, as Claude Code reports them in `rate_limit_event`. */
export type UsageLimits = {
  five_hour?: UsageWindow;
  seven_day?: UsageWindow;
};

/** One tool the agent used in a run: how often it was called, how often it failed and why. */
export type ToolUsage = {
  name: string;
  calls: number;
  errors: number;
  error_messages: string[];
};

export type ClaudeOutcome =
  | {
      status: 'completed';
      text: string;
      tokens: Tokens;
      usage?: UsageLimits;
      tools?: ToolUsage[];
    }
  | {
      status: 'budget_exceeded' | 'failed';
      message: string;
      tokens: Tokens;
      usage?: UsageLimits;
      tools?: ToolUsage[];
    };

export type RunClaude = (request: ClaudeRequest) => Promise<ClaudeOutcome>;

type Usage = {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
};

type RateLimitWindow = {
  utilization?: number;
  resetsAt?: number;
};

type StreamEvent = {
  type?: string;
  rate_limit_info?: {
    unifiedWindows?: Partial<Record<'five_hour' | 'seven_day', RateLimitWindow>>;
  };
  subtype?: string;
  is_error?: boolean;
  result?: string;
  usage?: Usage;
  message?: {
    id?: string;
    usage?: Usage;
    content?: ToolBlock[];
  };
};

type ToolBlock = {
  type: string;
  id?: string;
  text?: string;
  name?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  is_error?: boolean;
  content?: unknown;
};

const MAX_TARGET = 120;
const MAX_ERROR_MESSAGE = 300;
const MAX_ERROR_MESSAGES = 5;
const MAX_TOOLS = 50;

const clip = (text: string, max = MAX_TARGET): string => {
  const flat = text.replace(/\s+/g, ' ').trim();

  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
};

const relativePath = (path: string, root?: string): string => {
  if (!isAbsolute(path)) {
    return path;
  }
  if (root) {
    const rel = relative(root, path);
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
      return rel;
    }
  }

  return basename(path);
};

const text = (value: unknown): string | null =>
  typeof value === 'string' && value.length > 0 ? value : null;

/** Describes a tool call by its name and target only; never reads content fields. */
const describeTool = (block: ToolBlock, root?: string): string | null => {
  if (!block.name) {
    return null;
  }
  const input = block.input ?? {};
  const base = `agent: ${block.name}`;
  let target: string | null = null;

  if (block.name === 'Read' || block.name === 'Edit' || block.name === 'Write') {
    const path = text(input.file_path);
    target = path ? clip(relativePath(path, root)) : null;
  } else if (block.name === 'Grep') {
    const pattern = text(input.pattern);
    const dir = text(input.path);
    const where = dir ? relativePath(dir, root) : text(input.glob);
    const parts = [
      pattern ? `"${clip(pattern)}"` : null,
      where ? clip(where) : null,
    ];
    target = parts.filter(Boolean).join(' ') || null;
  } else if (block.name === 'Glob') {
    const pattern = text(input.pattern);
    target = pattern ? clip(pattern) : null;
  }

  return target ? `${base} ${target}` : base;
};

const isBlock = (value: unknown): value is ToolBlock =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** The text of a tool result: the string itself or its text blocks; empty for anything else. */
const resultText = (content: unknown): string => {
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return '';
  }

  return content
    .map((block: unknown) =>
      isBlock(block) && block.type === 'text' && typeof block.text === 'string' ? block.text : '',
    )
    .filter((part) => part.length > 0)
    .join('\n');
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
  private limits: UsageLimits | null = null;
  private readonly toolByUseId = new Map<string, string>();
  private readonly usageByTool = new Map<string, ToolUsage>();

  constructor(private readonly cwd?: string) {}

  /** Returns the short human log lines of the event: one per tool call, none when nothing to show. */
  push(line: string): string[] {
    let event: StreamEvent;
    try {
      event = JSON.parse(line) as StreamEvent;
    } catch {
      return [
        line,
      ];
    }

    if (event.type === 'assistant' && event.message) {
      const { id, usage, content = [] } = event.message;
      if (usage && id) {
        this.usageByMessage.set(id, count(usage));
      }
      const toolUses = content.filter((block) => block.type === 'tool_use');
      for (const block of toolUses) {
        this.countCall(block);
      }

      return toolUses
        .map((block) => describeTool(block, this.cwd))
        .filter((entry): entry is string => entry !== null);
    }

    if (event.type === 'user') {
      const content: unknown = event.message?.content;
      for (const block of Array.isArray(content) ? content : []) {
        if (isBlock(block) && block.type === 'tool_result') {
          this.countError(block);
        }
      }

      return [];
    }

    if (event.type === 'rate_limit_event') {
      this.readLimits(event.rate_limit_info?.unifiedWindows);

      return [];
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

    return [];
  }

  /** The latest usage windows Claude Code reported, if it reported any. */
  get usage(): UsageLimits | null {
    return this.limits;
  }

  /** The tools the agent used so far, in the order of their first call. */
  get tools(): ToolUsage[] {
    return [
      ...this.usageByTool.values(),
    ]
      .slice(0, MAX_TOOLS)
      .map((tool) => ({
        ...tool,
        name: clip(tool.name),
        error_messages: [
          ...tool.error_messages,
        ],
      }));
  }

  private countCall(block: ToolBlock): void {
    if (typeof block.name !== 'string' || block.name.length === 0) {
      return;
    }
    if (typeof block.id === 'string') {
      if (this.toolByUseId.has(block.id)) {
        return;
      }
      this.toolByUseId.set(block.id, block.name);
    }
    const tool = this.usageByTool.get(block.name) ?? {
      name: block.name,
      calls: 0,
      errors: 0,
      error_messages: [],
    };
    tool.calls += 1;
    this.usageByTool.set(block.name, tool);
  }

  private countError(block: ToolBlock): void {
    if (block.is_error !== true || typeof block.tool_use_id !== 'string') {
      return;
    }
    const name = this.toolByUseId.get(block.tool_use_id);
    const tool = name === undefined ? undefined : this.usageByTool.get(name);
    if (!tool) {
      return;
    }
    tool.errors += 1;
    const message = clip(mask(resultText(block.content)), MAX_ERROR_MESSAGE);
    if (message.length > 0 && tool.error_messages.length < MAX_ERROR_MESSAGES) {
      tool.error_messages.push(message);
    }
  }

  private readLimits(
    windows: Partial<Record<'five_hour' | 'seven_day', RateLimitWindow>> | undefined,
  ): void {
    const read: UsageLimits = {};
    for (const name of [
      'five_hour',
      'seven_day',
    ] as const) {
      const window = windows?.[name];
      if (typeof window?.utilization === 'number' && typeof window.resetsAt === 'number') {
        read[name] = {
          utilization: window.utilization,
          resets_at: window.resetsAt,
        };
      }
    }
    if (read.five_hour || read.seven_day) {
      this.limits = read;
    }
  }

  get tokens(): Tokens {
    if (this.finalUsage) {
      return this.finalUsage;
    }
    const sum = (key: keyof Tokens) =>
      [
        ...this.usageByMessage.values(),
      ].reduce((total, usage) => total + usage[key], 0);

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

/** The only tools the runner hands to the agent, whatever the backend asks for: file tools, scoped to the worktree. */
export const AGENT_TOOLS: readonly string[] = [
  'Read',
  'Grep',
  'Glob',
  'Edit',
  'Write',
];

/** Folders that hold credentials; the agent never reads or writes them, whatever else is allowed. */
const SECRET_DIRS = [
  '.ssh',
  '.aws',
  '.config',
  '.gnupg',
  '.claude',
  '.docker',
  '.kube',
  '.azure',
  '.composer',
  '.cargo',
  '.m2',
  '.password-store',
  'Library/Keychains',
];

/** Files of the home that hold credentials or the history of commands that had them. */
const SECRET_FILES = [
  '.netrc',
  '.npmrc',
  '.yarnrc',
  '.pypirc',
  '.gitconfig',
  '.git-credentials',
  '.pgpass',
  '.vault-token',
  '.claude.json',
  '.bash_history',
  '.zsh_history',
  // Not the whole `.mergewright`: the worktrees the agent works in live under it.
  '.mergewright/config.json',
  '.mergewright/runner.lock',
];

/** What the agent never touches, whatever the list says: the git folder, or the `.git` file of a worktree. */
const GIT_PATHS = [
  '.git',
  '.git/**',
];

/** A path rule anchored at the filesystem root (`//`), which is how Claude Code spells an absolute path. */
const absolute = (path: string, suffix = '/**') => `/${path}${suffix}`;

const realPath = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

/**
 * Scopes the file tools to the worktree: Edit covers Write too, and Read, Grep and Glob each get the
 * same folder. A tool this does not know keeps its bare name. The secret folders and files of the home are denied on top.
 */
export const claudeScope = (
  tools: string[],
  cwd: string,
  home = homedir(),
  allow?: string[],
  secrets: string[] = [],
): {
  allowed: string[];
  denied: string[];
} => {
  const roots = [
    ...new Set([
      cwd,
      realPath(cwd),
    ]),
  ];
  const scoped = (tool: string) => roots.map((root) => `${tool}(${absolute(root)})`);
  const allowed = new Set<string>();

  for (const tool of tools) {
    if (tool === 'Write' || tool === 'Edit') {
      // With a list, the agent edits only what it covers: the rule of each glob, anchored at the worktree.
      const rules =
        allow === undefined
          ? scoped('Edit')
          : roots.flatMap((root) => allow.map((glob) => `Edit(${absolute(root, `/${glob}`)})`));
      for (const rule of rules) {
        allowed.add(rule);
      }
    } else if (tool === 'Read' || tool === 'Grep' || tool === 'Glob') {
      for (const rule of scoped(tool)) {
        allowed.add(rule);
      }
    } else {
      allowed.add(tool);
    }
  }

  const homes = [
    ...new Set([
      home,
      realPath(home),
    ]),
  ];
  const fileTools = [
    'Read',
    'Edit',
    'Grep',
    'Glob',
  ];
  const denied = homes.flatMap((root) => [
    ...SECRET_DIRS.flatMap((dir) =>
      fileTools.map((tool) => `${tool}(${absolute(join(root, dir))})`),
    ),
    ...SECRET_FILES.flatMap((file) =>
      fileTools.map((tool) => `${tool}(${absolute(join(root, file), '')})`),
    ),
  ]);

  // The files of this runner's own home (its real config and lock, wherever `MERGEWRIGHT_HOME` points).
  const secretFiles = [
    ...new Set(
      secrets.flatMap((file) => [
        file,
        realPath(file),
      ]),
    ),
  ].flatMap((file) => fileTools.map((tool) => `${tool}(${absolute(file, '')})`));

  // The floor: the git folder, for every file tool, with or without a list.
  const gitDenied = roots.flatMap((root) =>
    [
      'Read',
      'Edit',
      'Grep',
      'Glob',
    ].flatMap((tool) => GIT_PATHS.map((path) => `${tool}(${absolute(root, `/${path}`)})`)),
  );

  return {
    allowed: [
      ...allowed,
    ],
    denied: [
      ...denied,
      ...secretFiles,
      ...gitDenied,
    ],
  };
};

export const claudeArgs = (
  request: Pick<ClaudeRequest, 'tools' | 'model' | 'effort' | 'cwd' | 'allow' | 'secrets'>,
  home?: string,
): string[] => {
  const { allowed, denied } = claudeScope(
    request.tools,
    request.cwd,
    home,
    request.allow,
    request.secrets,
  );

  return [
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
    allowed.join(','),
    '--disallowed-tools',
    denied.join(','),
    ...(request.model
      ? [
          '--model',
          request.model,
        ]
      : []),
    ...(request.effort
      ? [
          '--effort',
          request.effort,
        ]
      : []),
  ];
};

export const runClaude: RunClaude = async (request) => {
  const stream = new ClaudeStream(request.cwd);
  const subprocess = execa('claude', claudeArgs(request), {
    cwd: request.cwd,
    input: request.prompt,
    detached: true,
    reject: false,
    stderr: 'pipe',
  });
  const untrack = trackGroup(subprocess.pid);
  // Any end the runner forces (cancel, budget, time) stops the whole group and waits for it to
  // leave, so nothing the agent spawned writes to the worktree afterwards. The wait also escalates
  // to SIGKILL, which is what frees the output stream when a child holds it open.
  let leaving: Promise<void> | null = null;
  const terminate = () => {
    killGroup(subprocess.pid);
    leaving ??= waitGroupExit(subprocess.pid);
  };
  request.signal.addEventListener('abort', terminate, {
    once: true,
  });
  if (request.signal.aborted) {
    terminate();
  }
  let budgetExceeded = false;
  let timedOut = false;
  const timeoutMs = request.timeoutMs ?? agentTimeoutMs();
  const timer = setTimeout(() => {
    timedOut = true;
    terminate();
  }, timeoutMs);

  let result: Awaited<typeof subprocess>;
  try {
    for await (const line of subprocess.iterable()) {
      for (const logLine of stream.push(line)) {
        request.onLine(logLine);
      }
      if (stream.budgeted > request.maxTokens && !budgetExceeded) {
        budgetExceeded = true;
        terminate();
      }
    }

    result = await subprocess;
  } finally {
    clearTimeout(timer);
    untrack();
    request.signal.removeEventListener('abort', terminate);
  }
  await leaving;
  const tools = stream.tools;
  const tokens = {
    tokens: stream.tokens,
    ...(stream.usage
      ? {
          usage: stream.usage,
        }
      : {}),
    ...(tools.length > 0
      ? {
          tools,
        }
      : {}),
  };

  if (budgetExceeded) {
    return {
      status: 'budget_exceeded',
      message: `Token ceiling of ${request.maxTokens} exceeded`,
      ...tokens,
    };
  }
  if (timedOut) {
    return {
      status: 'failed',
      message: `The agent passed the time limit of ${Math.round(timeoutMs / 1_000)}s and was stopped`,
      ...tokens,
    };
  }
  if (stream.finalText !== null) {
    return {
      status: 'completed',
      text: stream.finalText,
      ...tokens,
    };
  }

  return {
    status: 'failed',
    message:
      stream.error ??
      `Claude Code exited with ${result.exitCode}: ${tail(String(result.stderr ?? ''), 2_000)}`,
    ...tokens,
  };
};
