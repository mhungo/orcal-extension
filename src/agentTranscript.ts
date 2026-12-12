import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AgentKind } from './agentSessions';

export interface AgentTranscriptResult {
  lines: string[];
  updatedAtMs: number;
  source: 'tmux' | 'transcript';
}

export interface ReadAgentTranscriptOptions {
  kind: AgentKind;
  cwd: string;
  sessionId?: string;
  homeDir?: string;
  maxLines?: number;
}

const MAX_TAIL_BYTES = 256 * 1024;
const MAX_LINE_CHARS = 300;
const DEFAULT_MAX_LINES = 120;

function readFileTail(filePath: string, maxBytes = MAX_TAIL_BYTES): string {
  const stat = fs.statSync(filePath);
  if (stat.size <= 0) return '';
  if (stat.size <= maxBytes) {
    return fs.readFileSync(filePath, 'utf8');
  }
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(maxBytes);
    const offset = Math.max(0, stat.size - maxBytes);
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes, offset);
    const text = buf.subarray(0, bytesRead).toString('utf8');
    // Drop partial first line when seeking mid-file
    const firstNl = text.indexOf('\n');
    return firstNl >= 0 ? text.slice(firstNl + 1) : text;
  } finally {
    fs.closeSync(fd);
  }
}

function readFirstLine(filePath: string, maxBytes = 8192): string {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(maxBytes);
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
    const text = buf.subarray(0, bytesRead).toString('utf8');
    const nl = text.indexOf('\n');
    return nl >= 0 ? text.slice(0, nl) : text;
  } finally {
    fs.closeSync(fd);
  }
}

function normalizePath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function pushWrappedEntry(out: string[], prefix: string, text: string): void {
  const cleaned = text.replace(/\r\n/g, '\n').trim();
  if (!cleaned) return;
  const rawLines = cleaned.split('\n');
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i].trimEnd();
    if (!line && i > 0 && out[out.length - 1] === '') continue;
    const content = line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}…` : line;
    out.push(i === 0 ? `${prefix}${content}` : `  ${content}`);
  }
}

function isSystemPreamble(text: string): boolean {
  const trimmed = text.trim();
  return (
    !trimmed ||
    trimmed.startsWith('# AGENTS.md') ||
    trimmed.startsWith('<environment_context>') ||
    trimmed.startsWith('<permissions') ||
    trimmed.startsWith('<INSTRUCTIONS>') ||
    trimmed.startsWith('<CONTEXT_SUMMARY>') ||
    trimmed.startsWith('<SYSTEM_MESSAGE>')
  );
}

/**
 * Parses Antigravity (`agy`) `transcript.jsonl` into readable conversation lines.
 */
export function parseAgyTranscriptJsonl(raw: string, maxLines = DEFAULT_MAX_LINES): string[] {
  const out: string[] = [];
  for (const rawLine of raw.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    const source = String(obj.source ?? '');
    const type = String(obj.type ?? '');

    if (source === 'USER_EXPLICIT' || type === 'USER_INPUT') {
      const text = typeof obj.content === 'string' ? obj.content : (typeof obj.text === 'string' ? obj.text : '');
      if (text && !isSystemPreamble(text)) {
        if (out.length > 0) out.push('');
        pushWrappedEntry(out, '› ', text);
      }
      continue;
    }

    if (type === 'PLANNER_RESPONSE') {
      const response =
        typeof obj.response === 'string'
          ? obj.response
          : (typeof obj.content === 'string' ? obj.content : '');
      if (response.trim()) {
        pushWrappedEntry(out, '◆ ', response);
      }
      if (Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0) {
        const names = obj.tool_calls
          .map((tc) => (tc && typeof tc === 'object' && 'name' in tc ? String((tc as { name?: unknown }).name ?? '') : ''))
          .filter(Boolean);
        if (names.length > 0) {
          out.push(`⚙ ${names.join(', ')}`);
        }
      }
      continue;
    }

    if (type === 'GENERIC' && obj.status === 'ERROR' && typeof obj.error === 'string' && obj.error.trim()) {
      out.push(`✗ ${obj.error.trim().slice(0, MAX_LINE_CHARS)}`);
    }
  }
  return out.slice(-maxLines);
}

/**
 * Parses OpenAI Codex (`codex`) rollout `.jsonl` into readable conversation lines.
 */
export function parseCodexSessionJsonl(raw: string, maxLines = DEFAULT_MAX_LINES): string[] {
  const out: string[] = [];
  for (const rawLine of raw.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    const type = String(obj.type ?? '');
    const payload = obj.payload && typeof obj.payload === 'object' ? (obj.payload as Record<string, unknown>) : undefined;
    if (!payload) continue;

    if (type === 'response_item' && payload.type === 'message') {
      const role = String(payload.role ?? '');
      const content = Array.isArray(payload.content) ? payload.content : [];
      const texts: string[] = [];
      for (const part of content) {
        if (!part || typeof part !== 'object') continue;
        const p = part as Record<string, unknown>;
        if ((p.type === 'input_text' || p.type === 'output_text' || p.type === 'text') && typeof p.text === 'string') {
          texts.push(p.text);
        }
      }
      const joined = texts.join('\n').trim();
      if (!joined || isSystemPreamble(joined)) continue;
      if (role === 'user') {
        if (out.length > 0) out.push('');
        pushWrappedEntry(out, '› ', joined);
      } else if (role === 'assistant') {
        pushWrappedEntry(out, '◆ ', joined);
      }
    } else if (type === 'response_item' && (payload.type === 'custom_tool_call' || payload.type === 'function_call')) {
      const name = typeof payload.name === 'string' ? payload.name : 'tool';
      out.push(`⚙ ${name}`);
    }
  }
  return out.slice(-maxLines);
}

/**
 * Parses Claude Code (`claude`) project session `.jsonl` into readable conversation lines.
 */
export function parseClaudeSessionJsonl(raw: string, maxLines = DEFAULT_MAX_LINES): string[] {
  const out: string[] = [];
  for (const rawLine of raw.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    const type = String(obj.type ?? '');
    const msg = obj.message && typeof obj.message === 'object' ? (obj.message as Record<string, unknown>) : undefined;
    if (!msg) continue;

    if (type === 'user') {
      const content = msg.content;
      if (typeof content === 'string' && !isSystemPreamble(content)) {
        if (out.length > 0) out.push('');
        pushWrappedEntry(out, '› ', content);
      } else if (Array.isArray(content)) {
        const text = content
          .filter((b) => b && typeof b === 'object' && (b as { type?: unknown }).type === 'text')
          .map((b) => String((b as { text?: unknown }).text ?? ''))
          .join('\n')
          .trim();
        if (text && !isSystemPreamble(text)) {
          if (out.length > 0) out.push('');
          pushWrappedEntry(out, '› ', text);
        }
      }
    } else if (type === 'assistant') {
      const content = msg.content;
      if (typeof content === 'string' && content.trim()) {
        pushWrappedEntry(out, '◆ ', content);
      } else if (Array.isArray(content)) {
        for (const block of content) {
          if (!block || typeof block !== 'object') continue;
          const b = block as Record<string, unknown>;
          if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
            pushWrappedEntry(out, '◆ ', b.text);
          } else if (b.type === 'tool_use' && typeof b.name === 'string') {
            out.push(`⚙ ${b.name}`);
          }
        }
      }
    }
  }
  return out.slice(-maxLines);
}

function findLatestAgyTranscript(cwd: string, homeDir: string, sessionId?: string): string | undefined {
  const base = path.join(homeDir, '.gemini', 'antigravity-cli');
  if (sessionId) {
    const direct = path.join(base, 'brain', sessionId, '.system_generated', 'logs', 'transcript.jsonl');
    if (fs.existsSync(direct)) return direct;
  }

  const targetCwd = normalizePath(cwd);
  const historyPath = path.join(base, 'history.jsonl');
  if (fs.existsSync(historyPath)) {
    try {
      const tail = readFileTail(historyPath, 128 * 1024);
      const lines = tail.trim().split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].trim();
        if (!line) continue;
        try {
          const entry = JSON.parse(line) as { workspace?: unknown; conversationId?: unknown };
          if (typeof entry.workspace === 'string' && typeof entry.conversationId === 'string') {
            if (normalizePath(entry.workspace) === targetCwd) {
              const candidate = path.join(base, 'brain', entry.conversationId, '.system_generated', 'logs', 'transcript.jsonl');
              if (fs.existsSync(candidate)) return candidate;
            }
          }
        } catch {
          // Skip malformed line
        }
      }
    } catch {
      // Ignore history read failure
    }
  }
  return undefined;
}

function collectRecentJsonlFiles(rootDir: string, maxDepth = 4): Array<{ file: string; mtimeMs: number }> {
  const results: Array<{ file: string; mtimeMs: number }> = [];
  const walk = (dir: string, depth: number) => {
    if (depth > maxDepth) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        try {
          results.push({ file: full, mtimeMs: fs.statSync(full).mtimeMs });
        } catch {
          // Ignore stat error
        }
      }
    }
  };
  walk(rootDir, 0);
  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return results;
}

function findLatestCodexTranscript(cwd: string, homeDir: string, sessionId?: string): string | undefined {
  const sessionsDir = path.join(homeDir, '.codex', 'sessions');
  if (!fs.existsSync(sessionsDir)) return undefined;
  const targetCwd = normalizePath(cwd);
  const files = collectRecentJsonlFiles(sessionsDir, 4).slice(0, 30);

  if (sessionId) {
    const byId = files.find(({ file }) => path.basename(file).includes(sessionId));
    if (byId) return byId.file;
  }

  for (const { file } of files) {
    try {
      const firstLine = readFirstLine(file);
      if (!firstLine) continue;
      const meta = JSON.parse(firstLine) as { payload?: { cwd?: unknown } };
      if (typeof meta.payload?.cwd === 'string' && normalizePath(meta.payload.cwd) === targetCwd) {
        return file;
      }
    } catch {
      // Skip unreadable session file
    }
  }
  return undefined;
}

function findLatestClaudeTranscript(cwd: string, homeDir: string, sessionId?: string): string | undefined {
  const projectsDir = path.join(homeDir, '.claude', 'projects');
  if (!fs.existsSync(projectsDir)) return undefined;
  const encoded = cwd.replace(/[^A-Za-z0-9]/g, '-');
  const directDir = path.join(projectsDir, encoded);
  if (fs.existsSync(directDir)) {
    if (sessionId) {
      const byId = path.join(directDir, `${sessionId}.jsonl`);
      if (fs.existsSync(byId)) return byId;
    }
    const files = collectRecentJsonlFiles(directDir, 1);
    if (files[0]) return files[0].file;
  }

  const targetCwd = normalizePath(cwd);
  const recent = collectRecentJsonlFiles(projectsDir, 2).slice(0, 20);
  for (const { file } of recent) {
    try {
      const firstLine = readFirstLine(file);
      const parsed = JSON.parse(firstLine) as { cwd?: unknown };
      if (typeof parsed.cwd === 'string' && normalizePath(parsed.cwd) === targetCwd) {
        return file;
      }
    } catch {
      // Skip
    }
  }
  return undefined;
}

/**
 * Reads the live local session transcript for an active `agy`, `codex`, or `claude`
 * agent when VS Code Shell Integration PTY streaming is unavailable or idle.
 */
export function readLiveAgentTranscript(options: ReadAgentTranscriptOptions): AgentTranscriptResult | undefined {
  const homeDir = options.homeDir ?? os.homedir();
  const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
  let filePath: string | undefined;

  if (options.kind === 'agy') {
    filePath = findLatestAgyTranscript(options.cwd, homeDir, options.sessionId);
  } else if (options.kind === 'codex') {
    filePath = findLatestCodexTranscript(options.cwd, homeDir, options.sessionId);
  } else if (options.kind === 'claude') {
    filePath = findLatestClaudeTranscript(options.cwd, homeDir, options.sessionId);
  }

  if (!filePath) return undefined;

  try {
    const stat = fs.statSync(filePath);
    const tail = readFileTail(filePath);
    const lines =
      options.kind === 'agy'
        ? parseAgyTranscriptJsonl(tail, maxLines)
        : options.kind === 'codex'
          ? parseCodexSessionJsonl(tail, maxLines)
          : parseClaudeSessionJsonl(tail, maxLines);

    if (lines.length === 0) return undefined;
    return {
      lines,
      updatedAtMs: stat.mtimeMs,
      source: 'transcript',
    };
  } catch {
    return undefined;
  }
}

/**
 * Captures the live visible screen buffer of an Orcal tmux session when
 * `orcal.terminal.useTmuxPersistence` is enabled.
 */
export function captureTmuxPane(sessionId: string): Promise<AgentTranscriptResult | undefined> {
  if (process.platform === 'win32') return Promise.resolve(undefined);
  const shortId = sessionId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 20) || 'session';
  const target = `orcal-${shortId}`;
  return new Promise((resolve) => {
    execFile(
      'tmux',
      ['capture-pane', '-t', target, '-p', '-S', '-150'],
      { encoding: 'utf8', maxBuffer: 2 * 1024 * 1024, timeout: 1500 },
      (err, stdout) => {
        if (err || !stdout) {
          resolve(undefined);
          return;
        }
        const rawLines = stdout.replace(/\r\n/g, '\n').split('\n').map((l) => l.replace(/\s+$/, ''));
        while (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop();
        while (rawLines.length > 0 && rawLines[0] === '') rawLines.shift();
        if (rawLines.length === 0) {
          resolve(undefined);
          return;
        }
        resolve({
          lines: rawLines.slice(-150),
          updatedAtMs: Date.now(),
          source: 'tmux',
        });
      }
    );
  });
}
