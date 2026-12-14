import { execFile } from 'node:child_process';
import * as path from 'node:path';

export type AgentKind = 'agy' | 'claude' | 'codex' | 'omp';

export type AutoResumeMode = 'auto' | 'prompt' | 'off';

export interface PersistedAgentSession {
  kind: AgentKind;
  command?: string;
  sessionId?: string;
  /** The id came from the CLI's hook, which outranks the arguments it was started with. */
  hooked?: boolean;
  wasRunning: boolean;
  updatedAt: string;
}

export interface DetectedAgentCommand {
  kind: AgentKind;
  command: string;
  sessionId?: string;
}

export interface ProcessEntry {
  pid: number;
  ppid: number;
  args: string;
}

const AGENT_DISPLAY_NAMES: Record<AgentKind, string> = {
  agy: 'Antigravity (agy)',
  claude: 'Claude Code',
  codex: 'Codex',
  omp: 'Oh My Pi (omp)',
};

const NON_INTERACTIVE_SUBCOMMANDS: Record<AgentKind, ReadonlySet<string>> = {
  agy: new Set([
    'acp',
    'agent',
    'agents',
    'changelog',
    'conversations',
    'help',
    'install',
    'login',
    'logout',
    'mcp',
    'mic-serve',
    'models',
    'plugin',
    'plugins',
  ]),
  claude: new Set([
    'mcp',
    'plugin',
    'plugins',
    'auth',
    'login',
    'logout',
    'doctor',
    'update',
    'install',
    'setup-token',
    'agents',
    'logs',
    'stop',
    'rm',
    'help',
  ]),
  codex: new Set([
    'exec',
    'e',
    'review',
    'login',
    'logout',
    'mcp',
    'plugin',
    'app-server',
    'app',
    'completion',
    'update',
    'doctor',
    'debug',
    'queue',
    'archive',
    'delete',
    'migrate-rollouts',
    'migrate-nfs-db',
    'unarchive',
    'exec-server',
    'features',
    'help',
  ]),
  omp: new Set([
    '__omp_worker_daemon',
    'acp',
    'agents',
    'config',
    'help',
    'install',
    'login',
    'logout',
    'models',
    'plugin',
    'stats',
    'update',
    'usage',
  ]),
};

const NON_INTERACTIVE_FLAGS = new Set([
  '-p',
  '--print',
  '--prompt',
  '-h',
  '--help',
  '-v',
  '-V',
  '--version',
]);

const WRAPPER_BINARIES = new Set(['env', 'command', 'nohup', 'time', 'caffeinate', 'nice']);
const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9._:@/-]+$/;

export function getAgentDisplayName(kind: AgentKind): string {
  return AGENT_DISPLAY_NAMES[kind];
}

export function getAgentDefaultTitleSuffix(kind: AgentKind): string {
  if (kind === 'claude') return 'Claude';
  if (kind === 'codex') return 'Codex';
  if (kind === 'omp') return 'Omp';
  return 'Agy';
}

/**
 * Splits a shell command line into tokens while handling single/double quotes
 * and backslash escapes. Returns segments split on `;`, `&&`, `||`.
 */
export function splitShellSegments(commandLine: string): string[][] {
  const segments: string[][] = [];
  let currentSegment: string[] = [];
  let current = '';
  let quote: "'" | '"' | null = null;
  let escaped = false;

  const pushToken = () => {
    if (current.length > 0) {
      currentSegment.push(current);
      current = '';
    }
  };

  const pushSegment = () => {
    pushToken();
    if (currentSegment.length > 0) {
      segments.push(currentSegment);
      currentSegment = [];
    }
  };

  for (let i = 0; i < commandLine.length; i++) {
    const ch = commandLine[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      pushToken();
      continue;
    }
    if (ch === ';') {
      pushSegment();
      continue;
    }
    if ((ch === '&' && commandLine[i + 1] === '&') || (ch === '|' && commandLine[i + 1] === '|')) {
      pushSegment();
      i++;
      continue;
    }
    current += ch;
  }

  pushSegment();
  return segments;
}

function classifyBinaryToken(token: string): AgentKind | undefined {
  if (!token) return undefined;
  const normalized = token.replace(/\\/g, '/');
  const base = path.posix.basename(normalized).replace(/\.(?:exe|cmd|bat|cjs|mjs|js)$/i, '').toLowerCase();

  if (base === 'agy' || base === 'antigravity') return 'agy';
  if (base === 'claude' || base === 'claude-code') return 'claude';
  if (base === 'codex') return 'codex';
  if (base === 'omp') return 'omp';

  // Also detect node/bun executing an installed agent entrypoint path (e.g. .../@anthropic-ai/claude-code/cli.js)
  const lower = normalized.toLowerCase();
  if (lower.includes('@anthropic-ai/claude-code') || lower.endsWith('/claude-code/cli.js')) return 'claude';
  if (lower.includes('@openai/codex') || lower.endsWith('/codex/bin/codex.js')) return 'codex';
  if (lower.includes('/antigravity-cli/') || lower.endsWith('/bin/agy')) return 'agy';

  return undefined;
}

function sanitizeSessionId(candidate: string | undefined): string | undefined {
  if (!candidate) return undefined;
  const trimmed = candidate.trim();
  if (!trimmed || trimmed.startsWith('-')) return undefined;
  if (!SAFE_SESSION_ID_RE.test(trimmed)) return undefined;
  return trimmed;
}

function extractAgentFromSegment(tokens: readonly string[]): DetectedAgentCommand | undefined {
  let idx = 0;

  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (ENV_ASSIGNMENT_RE.test(tok) || WRAPPER_BINARIES.has(path.posix.basename(tok))) {
      idx++;
      continue;
    }
    break;
  }

  if (idx >= tokens.length) return undefined;

  let kind: AgentKind | undefined;
  const headBase = path.posix.basename(tokens[idx].replace(/\\/g, '/')).replace(/\.exe$/i, '').toLowerCase();

  if (headBase === 'npx' || headBase === 'pnpx' || headBase === 'bunx') {
    idx++;
    while (idx < tokens.length && tokens[idx].startsWith('-')) {
      idx++;
    }
    if (idx >= tokens.length) return undefined;
    const pkg = tokens[idx].toLowerCase();
    if (pkg === 'claude' || pkg.startsWith('@anthropic-ai/claude-code')) kind = 'claude';
    else if (pkg === 'codex' || pkg.startsWith('@openai/codex')) kind = 'codex';
    else if (pkg === 'agy') kind = 'agy';
    else if (pkg === 'omp') kind = 'omp';
    idx++;
  } else if (headBase === 'node' || headBase === 'bun') {
    idx++;
    while (idx < tokens.length && tokens[idx].startsWith('-')) {
      idx++;
    }
    if (idx >= tokens.length) return undefined;
    kind = classifyBinaryToken(tokens[idx]);
    idx++;
  } else {
    kind = classifyBinaryToken(tokens[idx]);
    idx++;
  }

  if (!kind) return undefined;

  const args = tokens.slice(idx);
  for (const arg of args) {
    const flagName = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg;
    if (NON_INTERACTIVE_FLAGS.has(flagName)) {
      return undefined;
    }
    if (kind === 'claude' && (flagName === '--bg' || flagName === '--background')) {
      return undefined;
    }
  }

  const firstPositional = args.find((a) => !a.startsWith('-'));
  if (firstPositional && NON_INTERACTIVE_SUBCOMMANDS[kind].has(firstPositional.toLowerCase())) {
    return undefined;
  }

  let sessionId: string | undefined;
  if (kind === 'codex') {
    const resumeIdx = args.findIndex((a) => a === 'resume');
    if (resumeIdx >= 0) {
      for (let i = resumeIdx + 1; i < args.length; i++) {
        const val = args[i];
        if (val === '--last') break;
        if (!val.startsWith('-')) {
          sessionId = sanitizeSessionId(val);
          break;
        }
      }
    }
  } else {
    const idFlags = kind === 'agy'
      ? new Set(['-r', '--resume', '--conversation'])
      : kind === 'omp'
        ? new Set(['-r', '--resume', '--session-id'])
        : new Set(['-r', '--resume']);
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      const eq = arg.indexOf('=');
      if (eq > 0) {
        const flag = arg.slice(0, eq);
        if (idFlags.has(flag)) {
          sessionId = sanitizeSessionId(arg.slice(eq + 1));
          break;
        }
      } else if (idFlags.has(arg)) {
        sessionId = sanitizeSessionId(args[i + 1]);
        break;
      }
    }
  }

  return {
    kind,
    command: tokens.join(' '),
    sessionId,
  };
}

/**
 * Detects whether a shell command line launches an interactive `agy`, `claude`,
 * or `codex` coding agent session (ignoring one-shot `--print` / `mcp` / `--help` invocations).
 */
export function detectAgentFromCommand(commandLine: string): DetectedAgentCommand | undefined {
  if (!commandLine || !commandLine.trim()) return undefined;
  const segments = splitShellSegments(commandLine);
  for (let i = segments.length - 1; i >= 0; i--) {
    const detected = extractAgentFromSegment(segments[i]);
    if (detected) return detected;
  }
  return undefined;
}

function quoteResumeArg(value: string, shell?: string, platform: NodeJS.Platform = process.platform): string {
  if (/^[A-Za-z0-9._:@/-]+$/.test(value)) return value;
  const isCmd = (shell ?? '').toLowerCase().includes('cmd') && platform === 'win32';
  if (isCmd) {
    return `"${value.replaceAll('"', '""')}"`;
  }
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * Builds the canonical CLI command to resume a persisted `agy`, `claude`, or `codex`
 * session in its project working directory.
 */
export function buildAgentResumeCommand(
  session: Pick<PersistedAgentSession, 'kind' | 'sessionId'>,
  shell?: string,
  platform: NodeJS.Platform = process.platform
): string {
  const id = sanitizeSessionId(session.sessionId);
  switch (session.kind) {
    case 'agy':
      return id ? `agy --resume ${quoteResumeArg(id, shell, platform)}` : 'agy --continue';
    case 'claude':
      return id ? `claude --resume ${quoteResumeArg(id, shell, platform)}` : 'claude --continue';
    case 'omp':
      return id ? `omp --resume ${quoteResumeArg(id, shell, platform)}` : 'omp --continue';
    case 'codex':
      return id ? `codex resume ${quoteResumeArg(id, shell, platform)}` : 'codex resume --last';
  }
}

export function buildAgentLaunchCommand(kind: AgentKind, resumeLast = false): string {
  if (!resumeLast) return kind;
  return buildAgentResumeCommand({ kind });
}

export function buildTmuxAttachCommand(sessionId: string): string {
  const clean = sessionId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24) || 'default';
  return `tmux new-session -A -s orcal-${clean}`;
}

export function parsePsOutput(rawOutput: string): ProcessEntry[] {
  if (!rawOutput) return [];
  const entries: ProcessEntry[] = [];
  for (const rawLine of rawOutput.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const args = match[3].trim();
    if (Number.isInteger(pid) && Number.isInteger(ppid) && args) {
      entries.push({ pid, ppid, args });
    }
  }
  return entries;
}

/**
 * Walks a `ps` process table starting at `rootPid` (the terminal shell PID)
 * to find any active descendant running an interactive `agy`, `claude`, or `codex` session.
 */
export function findDescendantAgentInProcesses(
  rootPid: number,
  processes: readonly ProcessEntry[]
): DetectedAgentCommand | undefined {
  if (!Number.isInteger(rootPid) || rootPid <= 0 || processes.length === 0) {
    return undefined;
  }

  const childrenByPpid = new Map<number, ProcessEntry[]>();
  for (const proc of processes) {
    let list = childrenByPpid.get(proc.ppid);
    if (!list) {
      list = [];
      childrenByPpid.set(proc.ppid, list);
    }
    list.push(proc);
  }

  const visited = new Set<number>([rootPid]);
  const queue: ProcessEntry[] = [...(childrenByPpid.get(rootPid) ?? [])];

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (visited.has(current.pid)) continue;
    visited.add(current.pid);

    const detected = detectAgentFromCommand(current.args);
    if (detected) {
      return detected;
    }

    const grandchildren = childrenByPpid.get(current.pid);
    if (grandchildren) {
      queue.push(...grandchildren);
    }
  }

  return undefined;
}

export function listSystemProcesses(
  platform: NodeJS.Platform = process.platform
): Promise<ProcessEntry[]> {
  if (platform === 'win32') {
    return Promise.resolve([]);
  }
  return new Promise((resolve) => {
    execFile(
      '/bin/ps',
      ['-ax', '-o', 'pid=,ppid=,args='],
      { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 2500 },
      (err, stdout) => {
        if (err || !stdout) {
          resolve([]);
          return;
        }
        resolve(parsePsOutput(stdout));
      }
    );
  });
}
