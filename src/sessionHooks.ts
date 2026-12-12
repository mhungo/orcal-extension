// Learns the exact conversation id of an agent from the CLI's own hooks. Without it, a session
// started as plain `claude` or `agy` can only be resumed as "the latest one in this folder".
// Only the official hook configuration is edited; no credentials are read and nothing is proxied.
import * as fs from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export type HookAgent = 'claude' | 'agy';

export interface HookSession {
  kind: HookAgent;
  terminalId: string;
  sessionId: string;
  /** The user switched conversations inside the running agent (/resume, /clear). */
  switched: boolean;
  /** A conversation with at least one turn; an empty one cannot be resumed. */
  resumable: boolean;
}

const marker = '.orcal/hook.sh';
const antigravityBundle = 'orcal-status';
const claudeEvents = ['SessionStart', 'UserPromptSubmit'];
const antigravityEvent = 'PreInvocation';
const sessionIdPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/;
const staleEventMs = 10 * 60 * 1000;

// Outside an Orcal terminal the script only drains stdin. Antigravity expects a JSON reply.
const script = `#!/bin/sh
# Installed by Orcal Projects. Records agent session ids for terminals opened by Orcal.
if [ -n "$ORCAL_TERMINAL_ID" ]; then
  umask 077
  dir="$HOME/.orcal/events"
  mkdir -p "$dir"
  tmp="$dir/.$$.tmp"
  { printf '%s\\n%s\\n%s\\n' "$1" "$2" "$ORCAL_TERMINAL_ID"; cat; } > "$tmp" && mv "$tmp" "$dir/$(date +%s)-$$-$2.evt"
else
  cat > /dev/null
fi
[ "$1" = agy ] && echo '{}'
exit 0
`;

export function hookPaths(home = homedir()) {
  return {
    script: join(home, '.orcal', 'hook.sh'),
    events: join(home, '.orcal', 'events'),
    claude: join(home, '.claude', 'settings.json'),
    antigravity: join(home, '.gemini', 'config', 'hooks.json')
  };
}

/** An event file holds three header lines (agent, event, terminal) followed by the hook JSON. */
export function parseHookSession(content: string): HookSession | undefined {
  const [kind, event, terminalId, ...rest] = content.split('\n');
  if ((kind !== 'claude' && kind !== 'agy') || !terminalId) return;
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(rest.join('\n'));
  } catch {
    return;
  }
  const sessionId = kind === 'claude' ? payload?.session_id : payload?.conversationId;
  if (typeof sessionId !== 'string' || !sessionIdPattern.test(sessionId)) return;
  // Antigravity subagents have their own conversation; the user can only resume the root one.
  if (kind === 'agy' && payload.rootConversationId && payload.rootConversationId !== sessionId) return;
  const switched = event === 'SessionStart' && (payload.source === 'resume' || payload.source === 'clear');
  const resumable = event !== 'SessionStart' || payload.source === 'resume' || payload.source === 'compact';
  return { kind, terminalId, sessionId, switched, resumable };
}

type Json = Record<string, any>;

const command = (path: string, agent: string, event: string) => `'${path.replaceAll("'", "'\\''")}' ${agent} ${event}`;

export function withClaudeHooks(settings: Json, scriptPath: string | undefined): Json {
  const hooks: Json = { ...settings.hooks };
  for (const event of new Set([...Object.keys(hooks), ...claudeEvents])) {
    const groups = (Array.isArray(hooks[event]) ? hooks[event] : []).flatMap((group: Json) => {
      const entries: Json[] = Array.isArray(group?.hooks) ? group.hooks : [];
      const others = entries.filter((entry) => !String(entry?.command ?? '').includes(marker));
      if (others.length === entries.length) return [group];
      return others.length ? [{ ...group, hooks: others }] : [];
    });
    if (scriptPath && claudeEvents.includes(event)) {
      groups.push({ hooks: [{ type: 'command', command: command(scriptPath, 'claude', event), timeout: 10 }] });
    }
    if (groups.length) hooks[event] = groups;
    else delete hooks[event];
  }
  const next: Json = { ...settings, hooks };
  if (!Object.keys(hooks).length) delete next.hooks;
  return next;
}

export function withAntigravityHooks(config: Json, scriptPath: string | undefined): Json {
  const next = { ...config };
  delete next[antigravityBundle];
  if (scriptPath) {
    next[antigravityBundle] = {
      [antigravityEvent]: [{ type: 'command', command: command(scriptPath, 'agy', antigravityEvent) }]
    };
  }
  return next;
}

async function update(file: string, change: (value: Json) => Json): Promise<void> {
  const raw = await fs.readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  const value: Json = raw?.trim() ? JSON.parse(raw) : {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${file} is not a JSON object.`);
  const next = change(value);
  if (JSON.stringify(next) === JSON.stringify(value)) return;
  await fs.mkdir(dirname(file), { recursive: true });
  if (raw !== undefined) await fs.writeFile(`${file}.orcal-backup`, raw, { mode: 0o600 });
  await fs.writeFile(file, `${JSON.stringify(next, undefined, 2)}\n`);
}

const exists = (path: string) => fs.stat(path).then(() => true, () => false);

export async function installHooks(paths = hookPaths()): Promise<string[]> {
  await fs.mkdir(paths.events, { recursive: true, mode: 0o700 });
  await fs.writeFile(paths.script, script, { mode: 0o700 });
  await fs.chmod(paths.script, 0o700);
  const installed: string[] = [];
  if (await exists(dirname(paths.claude))) {
    await update(paths.claude, (value) => withClaudeHooks(value, paths.script));
    installed.push('Claude Code');
  }
  if (await exists(dirname(dirname(paths.antigravity)))) {
    await update(paths.antigravity, (value) => withAntigravityHooks(value, paths.script));
    installed.push('Antigravity');
  }
  return installed;
}

export async function removeHooks(paths = hookPaths()): Promise<void> {
  if (await exists(paths.claude)) await update(paths.claude, (value) => withClaudeHooks(value, undefined));
  if (await exists(paths.antigravity)) await update(paths.antigravity, (value) => withAntigravityHooks(value, undefined));
  await fs.rm(paths.script, { force: true });
}

export const hooksInstalled = (paths = hookPaths()) => exists(paths.script);

/** Reads pending events in the order written. `accept` returns false for another window's terminal. */
export async function drainEvents(accept: (session: HookSession) => Promise<boolean>, paths = hookPaths()): Promise<void> {
  const names = (await fs.readdir(paths.events).catch(() => [] as string[])).filter((name) => name.endsWith('.evt'));
  const files = (await Promise.all(names.map(async (name) => {
    const path = join(paths.events, name);
    const stat = await fs.stat(path).catch(() => undefined);
    return stat ? { path, time: stat.mtimeMs } : undefined;
  }))).filter((file) => !!file).sort((left, right) => left.time - right.time);
  for (const { path, time } of files) {
    const content = await fs.readFile(path, 'utf8').catch(() => undefined);
    const session = content === undefined ? undefined : parseHookSession(content);
    if (!session || await accept(session) || Date.now() - time > staleEventMs) await fs.rm(path, { force: true });
  }
}
