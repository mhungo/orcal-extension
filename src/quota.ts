import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/** Plan usage as reported by each vendor's own command line tool. */

export interface QuotaWindow {
  usedPercent: number;
  resetAt?: number;
}

export interface QuotaGroup {
  label: string;
  fiveHour?: QuotaWindow;
  weekly?: QuotaWindow;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DAY = 24 * 60 * 60 * 1000;

const clampPercent = (value: number): number => Math.min(100, Math.max(0, Math.round(value)));

/** Parses `agy usage`: tab separated group, limit name, percent remaining and reset time. */
export function parseAntigravityUsage(output: string): QuotaGroup[] {
  const groups = new Map<string, QuotaGroup>();
  for (const line of output.split('\n')) {
    const [name, limit, percent, reset] = line.split('\t').map((field) => field.trim());
    const remaining = /^(\d+(?:\.\d+)?)%$/.exec(percent || '');
    if (!name || !limit || !remaining) continue;
    const key = /five\s*hour/i.test(limit) ? 'fiveHour' : /week/i.test(limit) ? 'weekly' : undefined;
    if (!key) continue;
    const label = name.replace(/\s+models?$/i, '');
    const group = groups.get(label) || { label };
    const resetAt = Date.parse(reset || '');
    group[key] = {
      usedPercent: clampPercent(100 - Number(remaining[1])),
      resetAt: Number.isNaN(resetAt) ? undefined : resetAt
    };
    groups.set(label, group);
  }
  return [...groups.values()];
}

function zoneOffset(timestamp: number, timeZone: string): number {
  const parts: Record<string, number> = {};
  for (const part of new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
    hour: 'numeric', minute: 'numeric', second: 'numeric'
  }).formatToParts(new Date(timestamp))) {
    parts[part.type] = Number(part.value);
  }
  const wall = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  return wall - Math.floor(timestamp / 1000) * 1000;
}

/** Turns `Dec 13 at 12:50am (Asia/Saigon)`, or a time without a date, into a timestamp. */
export function parseClaudeReset(text: string, now: number): number | undefined {
  const match = /^(?:([A-Za-z]{3})[a-z]*\s+(\d{1,2})(?:\s+at|,)\s+)?(\d{1,2})(?::(\d{2}))?\s*([ap]m)(?:\s*\(([^)]+)\))?/i
    .exec(text.trim());
  if (!match) return undefined;
  const [, monthName, day, hour, minute, half, zone] = match;
  const timeZone = zone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  try {
    const today = new Date(now + zoneOffset(now, timeZone));
    const month = monthName ? MONTHS.indexOf(monthName.toLowerCase()) : today.getUTCMonth();
    if (month < 0) return undefined;
    const build = (year: number, date: number) => {
      const wall = Date.UTC(year, month, date, (Number(hour) % 12) + (half.toLowerCase() === 'pm' ? 12 : 0), Number(minute || 0));
      return wall - zoneOffset(wall - zoneOffset(wall, timeZone), timeZone);
    };
    const year = today.getUTCFullYear();
    const result = build(year, day ? Number(day) : today.getUTCDate());
    if (result >= now - DAY / 2) return result;
    // A date without a year rolls over in December; a time without a date means tomorrow.
    return monthName ? build(year + 1, Number(day)) : result + DAY;
  } catch {
    return undefined;
  }
}

/** Parses the text of Claude Code's `/usage` command. */
export function parseClaudeUsage(output: string, now = Date.now()): QuotaGroup[] {
  const group: QuotaGroup = { label: 'Claude' };
  const line = /^Current (session|week \(all models\)):\s*(\d+(?:\.\d+)?)% used(?:.*?resets\s+(.+))?$/gim;
  for (const [, scope, percent, reset] of output.matchAll(line)) {
    group[scope.toLowerCase() === 'session' ? 'fiveHour' : 'weekly'] = {
      usedPercent: clampPercent(Number(percent)),
      resetAt: reset ? parseClaudeReset(reset, now) : undefined
    };
  }
  return group.fiveHour || group.weekly ? [group] : [];
}

export function formatRemaining(milliseconds: number): string {
  const minutes = Math.max(0, Math.ceil(milliseconds / 60000));
  if (minutes >= 24 * 60) return `${Math.floor(minutes / 1440)}d${Math.floor((minutes % 1440) / 60)}h`;
  if (minutes >= 60) return `${Math.floor(minutes / 60)}h${minutes % 60}m`;
  return `${minutes}m`;
}

export function usageBar(percent: number, size = 5): string {
  const filled = Math.min(size, Math.ceil((percent / 100) * size));
  return '▰'.repeat(filled) + '▱'.repeat(size - filled);
}

/** A window whose reset time has passed no longer describes the current usage. */
export function isExpired(window: QuotaWindow | undefined, now: number): boolean {
  return window?.resetAt !== undefined && window.resetAt <= now;
}

export function formatQuota(group: QuotaGroup, now: number): string {
  const windows = [group.fiveHour, group.weekly]
    .filter((window): window is QuotaWindow => Boolean(window))
    .map((window) => {
      if (isExpired(window, now)) return '…';
      const left = window.resetAt === undefined ? '' : ` ${formatRemaining(window.resetAt - now)}`;
      return `${window.usedPercent}%${left}`;
    });
  const first = group.fiveHour || group.weekly;
  const bar = first && !isExpired(first, now) ? ` ${usageBar(first.usedPercent)}` : '';
  return `${group.label}${bar} ${windows.join(' · ')}`;
}

/** VS Code started from the Dock may not have the user's shell PATH. */
export function findCli(name: string): string {
  const directories = [
    ...(process.env.PATH || '').split(path.delimiter),
    path.join(os.homedir(), '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin'
  ];
  return directories.filter(Boolean).map((directory) => path.join(directory, name)).find((file) => existsSync(file)) || name;
}

function runCli(name: string, args: string[]): Promise<string> {
  const env = { ...process.env };
  // Keeps the agent hooks from treating this run as a conversation in an Orcal terminal.
  delete env.ORCAL_TERMINAL_ID;
  return new Promise((resolve, reject) => {
    const child = execFile(
      findCli(name),
      args,
      { cwd: os.tmpdir(), env, encoding: 'utf8', timeout: 30000, maxBuffer: 1024 * 1024 },
      (error, stdout) => (error ? reject(error) : resolve(stdout))
    );
    child.stdin?.end();
  });
}

export interface QuotaProvider {
  id: 'antigravity' | 'claude';
  read(): Promise<QuotaGroup[]>;
}

export const QUOTA_PROVIDERS: QuotaProvider[] = [
  { id: 'antigravity', read: async () => parseAntigravityUsage(await runCli('agy', ['usage'])) },
  {
    id: 'claude',
    // `/usage` is answered by the CLI itself: no model turn, so no quota is spent.
    read: async () => parseClaudeUsage(await runCli('claude', ['-p', '/usage', '--no-session-persistence', '--strict-mcp-config']))
  }
];
