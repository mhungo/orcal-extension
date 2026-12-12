// What the sidebar and the terminal tabs show for each agent.
import { formatRemaining } from './quota';
import { oneLine, type ConversationInfo } from './agentTitles';

export interface AgentSource {
  terminalId: string;
  projectId: string;
  terminal: string;
  kind: string;
  sessionId?: string;
  running: boolean;
  activity?: string;
}

export interface AgentRow {
  terminalId: string;
  agent: string;
  title: string;
  preview?: string;
  status: 'waiting' | 'working' | 'done' | 'saved';
  age?: string;
}

const order = { waiting: 0, working: 1, done: 2, saved: 3 };

export function agentStatus(source: AgentSource, info: ConversationInfo | undefined): AgentRow['status'] {
  if (!source.running) return 'saved';
  if (source.activity === 'needs_input') return 'waiting';
  // The CLI's own record beats guessing from terminal output.
  if (info?.busy !== undefined) return info.busy ? 'working' : 'done';
  return source.activity === 'working' ? 'working' : 'done';
}

export function buildAgentRows(
  sources: readonly AgentSource[],
  conversations: ReadonlyMap<string, ConversationInfo>,
  now: number
): Map<string, AgentRow[]> {
  const projects = new Map<string, AgentRow[]>();
  for (const source of sources) {
    const info = source.sessionId ? conversations.get(source.sessionId) : undefined;
    const rows = projects.get(source.projectId) ?? [];
    rows.push({
      terminalId: source.terminalId,
      agent: source.kind,
      title: info?.title ?? source.terminal,
      preview: info?.preview,
      status: agentStatus(source, info),
      age: info?.updatedAt === undefined ? undefined : formatRemaining(Math.max(0, now - info.updatedAt))
    });
    projects.set(source.projectId, rows);
  }
  for (const rows of projects.values()) rows.sort((left, right) => order[left.status] - order[right.status]);
  return projects;
}

export const tabTitle = (kind: string, title: string) => `${kind} · ${oneLine(title, 32)}`;
