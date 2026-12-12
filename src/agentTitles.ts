// Reads the title and latest reply of a conversation from the history each CLI keeps on this
// machine. Read only: nothing is written and nothing is sent anywhere.
import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

export interface ConversationRef {
  kind: string;
  sessionId: string;
}

export interface ConversationInfo {
  title?: string;
  preview?: string;
  updatedAt?: number;
  /** Set only when the CLI records it itself. */
  busy?: boolean;
}

const sessionIdPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/;
const TAIL_BYTES = 512 * 1024;

export const oneLine = (value: unknown, limit: number): string | undefined => {
  if (typeof value !== 'string') return;
  const line = value.replace(/[*_`#>]+/g, '').replace(/\s+/g, ' ').trim();
  if (!line) return;
  return line.length > limit ? `${line.slice(0, limit - 1).trimEnd()}…` : line;
};

/** Takes the newest title and assistant text from the end of a Claude Code session file. */
export function parseClaudeTail(raw: string): ConversationInfo {
  let title: string | undefined;
  let prompt: string | undefined;
  let preview: string | undefined;
  for (const line of raw.split('\n')) {
    let entry: any;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry?.isSidechain) continue;
    if (entry?.type === 'ai-title') title = oneLine(entry.aiTitle, 80) ?? title;
    else if (entry?.type === 'custom-title') title = oneLine(entry.customTitle, 80) ?? title;
    else if (entry?.type === 'last-prompt') prompt = oneLine(entry.lastPrompt, 80) ?? prompt;
    else if (entry?.type === 'assistant' && Array.isArray(entry.message?.content)) {
      for (const part of entry.message.content) {
        if (part?.type === 'text') preview = oneLine(part.text, 160) ?? preview;
      }
    }
  }
  return { title: title ?? prompt, preview };
}

/** Takes the title and newest assistant text from an `omp` session file. */
export function parseOmpSession(head: string, tail: string): ConversationInfo {
  let title: string | undefined;
  let preview: string | undefined;
  for (const line of `${head.split('\n', 1)[0]}\n${tail}`.split('\n')) {
    let entry: any;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry?.type === 'title' || entry?.type === 'title_change') title = oneLine(entry.title, 80) ?? title;
    else if (entry?.type === 'message' && entry.message?.role === 'assistant' && Array.isArray(entry.message.content)) {
      for (const part of entry.message.content) {
        if (part?.type === 'text') preview = oneLine(part.text, 160) ?? preview;
      }
    }
  }
  return { title, preview };
}

/** Rows of Antigravity's `conversation_summaries` table, as printed by `sqlite3 -json`. */
export function parseAgySummaries(output: string): Map<string, ConversationInfo> {
  const result = new Map<string, ConversationInfo>();
  let rows: any;
  try {
    rows = JSON.parse(output || '[]');
  } catch {
    return result;
  }
  for (const row of Array.isArray(rows) ? rows : []) {
    const updatedAt = Date.parse(String(row.time ?? '').replace(' ', 'T'));
    result.set(row.id, {
      title: oneLine(row.title, 80) ?? oneLine(row.preview, 80),
      preview: row.preview === row.title ? undefined : oneLine(row.preview, 160),
      updatedAt: Number.isNaN(updatedAt) ? undefined : updatedAt,
      busy: typeof row.status === 'string' ? !row.status.endsWith('_IDLE') || Boolean(row.busy) : undefined
    });
  }
  return result;
}

export class ConversationReader {
  private readonly claudeFiles = new Map<string, string>();
  private readonly claudeCache = new Map<string, ConversationInfo>();
  private readonly ompFiles = new Map<string, string>();

  constructor(private readonly home = os.homedir()) {}

  async read(refs: readonly ConversationRef[]): Promise<Map<string, ConversationInfo>> {
    const valid = refs.filter(({ sessionId }) => sessionIdPattern.test(sessionId));
    const result = await this.readAgy(valid.filter(({ kind }) => kind === 'agy').map(({ sessionId }) => sessionId));
    await Promise.all(valid.filter(({ kind }) => kind === 'claude').map(async ({ sessionId }) => {
      const info = await this.readClaude(sessionId).catch(() => undefined);
      if (info) result.set(sessionId, info);
    }));
    await Promise.all(valid.filter(({ kind }) => kind === 'omp').map(async ({ sessionId }) => {
      const info = await this.readOmp(sessionId).catch(() => undefined);
      if (info) result.set(sessionId, info);
    }));
    return result;
  }

  private async readOmp(sessionId: string): Promise<ConversationInfo | undefined> {
    let file = this.ompFiles.get(sessionId);
    if (!file) {
      const root = path.join(this.home, '.omp', 'agent', 'sessions');
      for (const directory of await fs.readdir(root).catch(() => [] as string[])) {
        const names = await fs.readdir(path.join(root, directory)).catch(() => [] as string[]);
        const name = names.find((entry) => entry.endsWith(`_${sessionId}.jsonl`));
        if (name) file = path.join(root, directory, name);
      }
      if (!file) return;
      this.ompFiles.set(sessionId, file);
    }
    const stat = await fs.stat(file);
    const handle = await fs.open(file, 'r');
    try {
      const chunk = async (length: number, position: number) => {
        const buffer = Buffer.alloc(length);
        await handle.read(buffer, 0, length, position);
        return buffer.toString('utf8');
      };
      const length = Math.min(stat.size, TAIL_BYTES);
      return {
        ...parseOmpSession(await chunk(Math.min(stat.size, 4096), 0), await chunk(length, stat.size - length)),
        updatedAt: stat.mtimeMs
      };
    } finally {
      await handle.close();
    }
  }

  private async readClaude(sessionId: string): Promise<ConversationInfo | undefined> {
    const file = this.claudeFiles.get(sessionId) ?? await this.findClaudeFile(sessionId);
    if (!file) return;
    const stat = await fs.stat(file);
    const cached = this.claudeCache.get(sessionId);
    if (cached?.updatedAt === stat.mtimeMs) return cached;
    const handle = await fs.open(file, 'r');
    try {
      const length = Math.min(stat.size, TAIL_BYTES);
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, stat.size - length);
      const tail = parseClaudeTail(buffer.toString('utf8'));
      // A long reply can push the title out of the tail; keep the one already seen.
      const info = { title: tail.title ?? cached?.title, preview: tail.preview ?? cached?.preview, updatedAt: stat.mtimeMs };
      this.claudeCache.set(sessionId, info);
      return info;
    } finally {
      await handle.close();
    }
  }

  private async findClaudeFile(sessionId: string): Promise<string | undefined> {
    const root = path.join(this.home, '.claude', 'projects');
    for (const directory of await fs.readdir(root).catch(() => [] as string[])) {
      const file = path.join(root, directory, `${sessionId}.jsonl`);
      if (await fs.stat(file).then(() => true, () => false)) {
        this.claudeFiles.set(sessionId, file);
        return file;
      }
    }
  }

  private async readAgy(ids: string[]): Promise<Map<string, ConversationInfo>> {
    const database = path.join(this.home, '.gemini', 'antigravity-cli', 'conversation_summaries.db');
    if (!ids.length || !await fs.stat(database).then(() => true, () => false)) return new Map();
    // The ids were checked against sessionIdPattern, so they cannot break out of the quotes.
    const query = 'select conversation_id as id, title, preview, last_modified_time as time, status, not_fully_idle as busy '
      + `from conversation_summaries where conversation_id in (${ids.map((id) => `'${id}'`).join(',')})`;
    return new Promise((resolve) => {
      execFile('sqlite3', ['-readonly', '-json', database, query], { encoding: 'utf8', timeout: 3000 },
        (error, stdout) => resolve(error ? new Map() : parseAgySummaries(stdout)));
    });
  }
}
