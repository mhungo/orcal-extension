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

export interface ProjectHistoryItem {
  kind: 'agy' | 'claude' | 'omp';
  sessionId: string;
  title: string;
  updatedAt: number;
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

/** Đọc danh sách lịch sử hội thoại trên máy (agy, claude, omp) theo thư mục dự án, có cache ngắn. */
export class ProjectHistoryReader {
  private readonly cache = new Map<string, { at: number; items: ProjectHistoryItem[] }>();
  private readonly inflight = new Map<string, Promise<ProjectHistoryItem[]>>();
  private readonly ttlMs = 5000;

  constructor(private readonly home = os.homedir()) {}

  cached(projectPath: string): ProjectHistoryItem[] {
    return this.cache.get(projectPath)?.items ?? [];
  }

  async list(projectPath: string, projectUri?: string): Promise<ProjectHistoryItem[]> {
    const now = Date.now();
    const hit = this.cache.get(projectPath);
    if (hit && now - hit.at < this.ttlMs) return hit.items;
    const pending = this.inflight.get(projectPath);
    if (pending) return pending;

    const job = this.collect(projectPath, projectUri).then((items) => {
      this.cache.set(projectPath, { at: Date.now(), items });
      this.inflight.delete(projectPath);
      return items;
    }).catch(() => {
      this.inflight.delete(projectPath);
      return hit?.items ?? [];
    });
    this.inflight.set(projectPath, job);
    return job;
  }

  private async collect(projectPath: string, projectUri?: string): Promise<ProjectHistoryItem[]> {
    const [agy, claude, omp] = await Promise.all([
      this.listAgy(projectPath, projectUri),
      this.listClaude(projectPath),
      this.listOmp(projectPath),
    ]);
    return [...agy, ...claude, ...omp]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 25);
  }

  private async listAgy(projectPath: string, projectUri?: string): Promise<ProjectHistoryItem[]> {
    const database = path.join(this.home, '.gemini', 'antigravity-cli', 'conversation_summaries.db');
    if (!await fs.stat(database).then(() => true, () => false)) return [];
    const base = path.basename(projectPath).replace(/'/g, "''");
    const query = 'select conversation_id as id, title, preview, last_modified_time as time, workspace_uris as workspaces '
      + "from conversation_summaries where (parent_conversation_id = '' or parent_conversation_id is null) "
      + `and workspace_uris like '%${base}%' order by last_modified_time desc limit 40`;
    const rows = await new Promise<any[]>((resolve) => {
      execFile('sqlite3', ['-readonly', '-json', database, query], { encoding: 'utf8', timeout: 3000 },
        (error, stdout) => {
          if (error || !stdout) return resolve([]);
          try {
            const parsed = JSON.parse(stdout);
            resolve(Array.isArray(parsed) ? parsed : []);
          } catch {
            resolve([]);
          }
        });
    });
    const normPath = projectPath.replace(/\/+$/, '');
    const items: ProjectHistoryItem[] = [];
    for (const row of rows) {
      if (typeof row?.id !== 'string' || !sessionIdPattern.test(row.id)) continue;
      const ws = String(row.workspaces ?? '');
      if (!ws.includes(normPath) && (!projectUri || !ws.includes(projectUri))) continue;
      const title = oneLine(row.title, 80) ?? oneLine(row.preview, 80);
      const updatedAt = Date.parse(String(row.time ?? '').replace(' ', 'T'));
      if (!title || Number.isNaN(updatedAt)) continue;
      items.push({ kind: 'agy', sessionId: row.id, title, updatedAt });
      if (items.length >= 15) break;
    }
    return items;
  }

  private async listClaude(projectPath: string): Promise<ProjectHistoryItem[]> {
    const encoded = projectPath.replace(/[^a-zA-Z0-9-]/g, '-');
    const dir = path.join(this.home, '.claude', 'projects', encoded);
    const names = (await fs.readdir(dir).catch(() => [] as string[]))
      .filter((name) => name.endsWith('.jsonl'));
    if (!names.length) return [];

    const stats = (await Promise.all(names.map(async (name) => {
      const file = path.join(dir, name);
      const st = await fs.stat(file).catch(() => undefined);
      const sessionId = name.slice(0, -6);
      return st && sessionIdPattern.test(sessionId) ? { file, sessionId, mtimeMs: st.mtimeMs } : undefined;
    }))).filter((x): x is { file: string; sessionId: string; mtimeMs: number } => Boolean(x))
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, 15);

    const items = await Promise.all(stats.map(async ({ file, sessionId, mtimeMs }) => {
      const handle = await fs.open(file, 'r').catch(() => undefined);
      if (!handle) return undefined;
      try {
        const st = await handle.stat();
        const tailLen = Math.min(st.size, TAIL_BYTES);
        const tailBuf = Buffer.alloc(tailLen);
        await handle.read(tailBuf, 0, tailLen, st.size - tailLen);
        const tail = parseClaudeTail(tailBuf.toString('utf8'));
        let title = tail.title;
        if (!title) {
          const headLen = Math.min(st.size, 16384);
          const headBuf = Buffer.alloc(headLen);
          await handle.read(headBuf, 0, headLen, 0);
          for (const line of headBuf.toString('utf8').split('\n')) {
            try {
              const entry = JSON.parse(line);
              if (entry?.type === 'user' && !entry?.isMeta && typeof entry?.message?.content === 'string') {
                title = oneLine(entry.message.content, 80);
                if (title) break;
              }
            } catch { /* ignore */ }
          }
        }
        if (!title) return undefined;
        return { kind: 'claude' as const, sessionId, title, updatedAt: mtimeMs };
      } finally {
        await handle.close();
      }
    }));
    return items.filter((x): x is Exclude<typeof x, undefined> => Boolean(x));
  }

  private async listOmp(projectPath: string): Promise<ProjectHistoryItem[]> {
    const root = path.join(this.home, '.omp', 'agent', 'sessions');
    const dirs = await fs.readdir(root).catch(() => [] as string[]);
    const base = path.basename(projectPath);
    const matchedDirs = dirs.filter((d) => d.endsWith(`-${base}`) || d.includes(base));
    if (!matchedDirs.length) return [];

    const candidates: { file: string; sessionId: string; mtimeMs: number }[] = [];
    for (const d of matchedDirs) {
      const fullDir = path.join(root, d);
      const files = await fs.readdir(fullDir).catch(() => [] as string[]);
      for (const name of files) {
        const m = /_([0-9a-f]{8}-[0-9a-f-]{27})\.jsonl$/i.exec(name);
        if (!m) continue;
        const file = path.join(fullDir, name);
        const st = await fs.stat(file).catch(() => undefined);
        if (st && st.size > 0) candidates.push({ file, sessionId: m[1], mtimeMs: st.mtimeMs });
      }
    }
    const top = candidates.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, 15);
    const normPath = projectPath.replace(/\/+$/, '');
    const items = await Promise.all(top.map(async ({ file, sessionId, mtimeMs }) => {
      const handle = await fs.open(file, 'r').catch(() => undefined);
      if (!handle) return undefined;
      try {
        const st = await handle.stat();
        const headLen = Math.min(st.size, 4096);
        const tailLen = Math.min(st.size, TAIL_BYTES);
        const headBuf = Buffer.alloc(headLen);
        const tailBuf = Buffer.alloc(tailLen);
        await handle.read(headBuf, 0, headLen, 0);
        await handle.read(tailBuf, 0, tailLen, st.size - tailLen);
        const head = headBuf.toString('utf8');
        let cwdMatch = false;
        for (const line of head.split('\n')) {
          try {
            const entry = JSON.parse(line);
            if (entry?.type === 'session' && typeof entry.cwd === 'string') {
              cwdMatch = entry.cwd.replace(/\/+$/, '') === normPath;
              break;
            }
          } catch { /* ignore */ }
        }
        if (!cwdMatch) return undefined;
        const info = parseOmpSession(head, tailBuf.toString('utf8'));
        const title = info.title ?? info.preview;
        if (!title) return undefined;
        return { kind: 'omp' as const, sessionId, title, updatedAt: mtimeMs };
      } finally {
        await handle.close();
      }
    }));
    return items.filter((x): x is Exclude<typeof x, undefined> => Boolean(x));
  }
}

/** Chỉ đọc tên Host alias từ ~/.ssh/config (bỏ qua wildcard và thông tin nhạy cảm). */
export async function listSshHostAliases(home = os.homedir()): Promise<string[]> {
  const raw = await fs.readFile(path.join(home, '.ssh', 'config'), 'utf8').catch(() => '');
  if (!raw) return [];
  const seen = new Set<string>();
  const hosts: string[] = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    const match = /^Host\s+(.+)$/i.exec(line);
    if (!match) continue;
    for (const token of match[1].split(/\s+/)) {
      if (!token || /[*?!]/.test(token) || !/^[A-Za-z0-9._-]+$/.test(token)) continue;
      if (!seen.has(token)) {
        seen.add(token);
        hosts.push(token);
      }
    }
  }
  return hosts;
}
