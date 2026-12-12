import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { isPathInsideRoots } from './terminalPath';

export type DiffFileStatus = 'M' | 'A' | 'D' | 'R' | '?';

export interface DiffFileEntry {
  path: string;
  status: DiffFileStatus;
  staged: boolean;
  insertions: number;
  deletions: number;
}

export interface ProjectDiffSummary {
  isGitRepo: boolean;
  branch?: string;
  ahead: number;
  behind: number;
  stagedCount: number;
  unstagedCount: number;
  untrackedCount: number;
  totalInsertions: number;
  totalDeletions: number;
  files: DiffFileEntry[];
}

export interface FileDiffDetail {
  filePath: string;
  status: DiffFileStatus;
  diff: string;
  truncated: boolean;
  isBinary: boolean;
}

export interface DiffCommentPayload {
  filePath: string;
  lineRange?: string;
  comment: string;
  snippet?: string;
}

const MAX_DIFF_FILES = 200;
const MAX_DIFF_BYTES = 64_000;

function runGit(cwd: string, args: string[], timeoutMs = 10_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      { cwd, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, timeout: timeoutMs },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error((stderr || stdout || err.message || 'git failed').trim()));
          return;
        }
        resolve(stdout ?? '');
      }
    );
  });
}

function parseNumstat(output: string): Map<string, { insertions: number; deletions: number }> {
  const map = new Map<string, { insertions: number; deletions: number }>();
  if (!output) return map;
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const ins = parts[0] === '-' ? 0 : Number(parts[0]) || 0;
    const del = parts[1] === '-' ? 0 : Number(parts[1]) || 0;
    const filePath = parts.slice(2).join('\t').trim();
    if (!filePath) continue;
    const prev = map.get(filePath);
    if (prev) {
      prev.insertions += ins;
      prev.deletions += del;
    } else {
      map.set(filePath, { insertions: ins, deletions: del });
    }
  }
  return map;
}

export function parseGitStatusPorcelain(
  statusOutput: string,
  unstagedNumstat = '',
  stagedNumstat = ''
): Omit<ProjectDiffSummary, 'isGitRepo'> {
  const stats = parseNumstat(unstagedNumstat);
  for (const [file, s] of parseNumstat(stagedNumstat).entries()) {
    const prev = stats.get(file);
    if (prev) {
      prev.insertions += s.insertions;
      prev.deletions += s.deletions;
    } else {
      stats.set(file, { ...s });
    }
  }

  let branch: string | undefined;
  let ahead = 0;
  let behind = 0;
  let stagedCount = 0;
  let unstagedCount = 0;
  let untrackedCount = 0;
  let totalInsertions = 0;
  let totalDeletions = 0;
  const files: DiffFileEntry[] = [];

  for (const rawLine of statusOutput.split(/\r?\n/)) {
    if (!rawLine) continue;
    if (rawLine.startsWith('## ')) {
      const header = rawLine.slice(3).trim();
      const aheadMatch = /\bahead\s+(\d+)/.exec(header);
      const behindMatch = /\bbehind\s+(\d+)/.exec(header);
      if (aheadMatch) ahead = Number(aheadMatch[1]) || 0;
      if (behindMatch) behind = Number(behindMatch[1]) || 0;
      const noTrack = header.split('...')[0].replace(/^No commits yet on\s+/i, '').trim();
      if (noTrack && noTrack !== 'HEAD (no branch)') {
        branch = noTrack;
      }
      continue;
    }

    if (rawLine.length < 4) continue;
    const x = rawLine[0];
    const y = rawLine[1];
    let filePath = rawLine.slice(3).trim();
    if (filePath.includes(' -> ')) {
      filePath = filePath.split(' -> ').pop()!.trim();
    }
    if (filePath.startsWith('"') && filePath.endsWith('"')) {
      filePath = filePath.slice(1, -1);
    }

    const isUntracked = x === '?' && y === '?';
    const staged = !isUntracked && x !== ' ';
    const unstaged = !isUntracked && y !== ' ';

    if (isUntracked) untrackedCount++;
    if (staged) stagedCount++;
    if (unstaged) unstagedCount++;

    let status: DiffFileStatus = 'M';
    if (isUntracked) status = '?';
    else if (x === 'A' || y === 'A') status = 'A';
    else if (x === 'D' || y === 'D') status = 'D';
    else if (x === 'R' || y === 'R') status = 'R';

    const fileStat = stats.get(filePath) ?? { insertions: 0, deletions: 0 };
    totalInsertions += fileStat.insertions;
    totalDeletions += fileStat.deletions;

    if (files.length < MAX_DIFF_FILES) {
      files.push({
        path: filePath,
        status,
        staged,
        insertions: fileStat.insertions,
        deletions: fileStat.deletions,
      });
    }
  }

  return {
    branch,
    ahead,
    behind,
    stagedCount,
    unstagedCount,
    untrackedCount,
    totalInsertions,
    totalDeletions,
    files,
  };
}

export async function getProjectDiffSummary(cwd: string): Promise<ProjectDiffSummary> {
  try {
    const [statusOut, unstagedStat, stagedStat] = await Promise.all([
      runGit(cwd, ['status', '--porcelain=v1', '-b', '-uall']),
      runGit(cwd, ['diff', '--numstat']).catch(() => ''),
      runGit(cwd, ['diff', '--cached', '--numstat']).catch(() => ''),
    ]);
    return {
      isGitRepo: true,
      ...parseGitStatusPorcelain(statusOut, unstagedStat, stagedStat),
    };
  } catch {
    return {
      isGitRepo: false,
      ahead: 0,
      behind: 0,
      stagedCount: 0,
      unstagedCount: 0,
      untrackedCount: 0,
      totalInsertions: 0,
      totalDeletions: 0,
      files: [],
    };
  }
}

/**
 * Loads the unified diff for a specific file inside `cwd` with strict path boundary checks.
 */
export async function getFileDiffDetail(
  cwd: string,
  relFilePath: string,
  maxChars = MAX_DIFF_BYTES
): Promise<FileDiffDetail> {
  const cleanRel = relFilePath.replace(/^\/+/, '');
  const resolved = path.resolve(cwd, cleanRel);
  if (!isPathInsideRoots(resolved, [cwd])) {
    throw new Error('File path is outside the project directory.');
  }

  let diffText = '';
  try {
    diffText = await runGit(cwd, ['diff', 'HEAD', '--', cleanRel]);
  } catch {
    // Repo might have no commits yet; try unstaged + staged separately
    const [unstaged, staged] = await Promise.all([
      runGit(cwd, ['diff', '--', cleanRel]).catch(() => ''),
      runGit(cwd, ['diff', '--cached', '--', cleanRel]).catch(() => ''),
    ]);
    diffText = [staged, unstaged].filter(Boolean).join('\n');
  }

  if (!diffText.trim()) {
    // Possibly an untracked new file — synthesize an added-file unified diff preview
    try {
      const buf = await fs.readFile(resolved);
      const isBinary = buf.subarray(0, 4096).includes(0);
      if (isBinary) {
        return {
          filePath: cleanRel,
          status: '?',
          diff: `Binary file ${cleanRel} (${buf.byteLength} bytes)`,
          truncated: false,
          isBinary: true,
        };
      }
      const raw = buf.toString('utf8');
      const truncated = raw.length > maxChars;
      const body = (truncated ? raw.slice(0, maxChars) : raw)
        .split(/\r?\n/)
        .map((line) => `+${line}`)
        .join('\n');
      return {
        filePath: cleanRel,
        status: '?',
        diff: `--- /dev/null\n+++ b/${cleanRel}\n@@ -0,0 +1 @@\n${body}`,
        truncated,
        isBinary: false,
      };
    } catch {
      return {
        filePath: cleanRel,
        status: 'M',
        diff: '',
        truncated: false,
        isBinary: false,
      };
    }
  }

  const isBinary = /^Binary files .+ differ$/m.test(diffText);
  const truncated = diffText.length > maxChars;
  return {
    filePath: cleanRel,
    status: 'M',
    diff: truncated ? `${diffText.slice(0, maxChars)}\n... (diff truncated)` : diffText,
    truncated,
    isBinary,
  };
}

/**
 * Formats an inline diff review comment into a clear, focused instruction
 * ready to be pasted into `claude`, `codex`, or `agy`.
 */
export function formatDiffCommentForAgent(payload: DiffCommentPayload): string {
  const location = payload.lineRange
    ? `${payload.filePath}:${payload.lineRange}`
    : payload.filePath;
  const parts = [
    `Review feedback for ${location}:`,
    payload.comment.trim(),
  ];
  if (payload.snippet && payload.snippet.trim()) {
    const trimmedSnippet = payload.snippet.trim().slice(0, 1200);
    parts.push('', 'Selected lines:', '```', trimmedSnippet, '```');
  }
  return parts.join('\n');
}
