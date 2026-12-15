import type { AgentSource } from './agentBoard';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import * as vscode from 'vscode';
import { formatPathsForShell, quotePathForShell } from './terminalPath';
import type { AgentActivityState, AgentStateSnapshot } from './agentState';
import {
  buildAgentLaunchCommand,
  buildAgentResumeCommand,
  detectAgentFromCommand,
  findDescendantAgentInProcesses,
  listSystemProcesses,
  getAgentDefaultTitleSuffix,
  type AgentKind,
  type AutoResumeMode,
  type PersistedAgentSession,
  type ProcessEntry
} from './agentSessions';
import type { HookSession } from './sessionHooks';
import { readOmpSessionId } from './ompSession';

const projectTag = 'ORCAL_PROJECT_ID';
const sessionTag = 'ORCAL_TERMINAL_ID';
const stateKey = 'orcal.terminalSessions';
const tabColors = ['Cyan', 'Magenta', 'Green', 'Yellow', 'Blue', 'Red'].map((color) => `terminal.ansi${color}`);

export const projectKey = (id: string) => createHash('sha256').update(id).digest('hex');

interface TerminalRecord {
  id: string;
  project: string;
  name: string;
  color?: string;
  originalName?: string;
  /** Last tab title taken from the conversation; a different name was chosen by the user. */
  autoTitle?: string;
  pid?: number;
  titlePinned?: boolean;
  viewColumn?: number;
  slot?: number;
  agent?: PersistedAgentSession;
}

interface LiveTerminal {
  record: TerminalRecord;
  terminal: vscode.Terminal;
}

interface TerminalSession {
  id: string;
  name: string;
  color?: string;
  active: boolean;
  status: 'open' | 'running' | 'unavailable';
  agent?: AgentKind;
  agentRunning?: boolean;
  agentState?: AgentActivityState;
  agentStateReason?: string;
}

export interface TerminalSessionDetail {
  id: string;
  projectId: string;
  name: string;
  color?: string;
  active: boolean;
  status: 'open' | 'running' | 'unavailable';
  shell?: string;
  cwd?: string;
  shellIntegrationActive: boolean;
  agent?: AgentKind;
  agentRunning?: boolean;
  agentState?: AgentActivityState;
  agentStateReason?: string;
}

export interface TerminalOpenOptions {
  create?: boolean;
  sessionId?: string;
  reopen?: boolean;
  agent?: { kind: AgentKind; resume?: boolean; sessionId?: string };
  initialCommand?: string;
}

export interface TerminalSessionInfo {
  sessionId: string;
  projectKey: string;
  projectId?: string;
  status: 'open' | 'running';
  shell?: string;
  cwd?: string;
  shellIntegrationActive: boolean;
}

export class ProjectTerminals implements vscode.Disposable {
  private records: TerminalRecord[];
  private readonly recent = new Map<string, string>();
  private readonly projectIds = new Map<string, string>();
  private readonly forgotten = new vscode.EventEmitter<string>();
  readonly onDidForgetSession = this.forgotten.event;
  private readonly recovered = new WeakMap<vscode.Terminal, { record: TerminalRecord; restoreName: boolean }>();
  private readonly revivedColumns = new WeakMap<vscode.Terminal, number>();
  private readonly revivedTabs = new WeakMap<vscode.Tab, vscode.Terminal>();
  private readonly revivedTabPositions = new Map<string, vscode.Terminal>();
  private readonly pendingAgentResumes = new Set<string>();
  /** Conversation each terminal's running agent reported, to tell a nested agent from a switch. */
  private readonly hookSessions = new Map<string, string>();
  private readonly switchedSessions = new Set<string>();
  private readonly agentEndTimers = new WeakMap<vscode.Terminal, ReturnType<typeof setTimeout>>();
  private readonly activityStates = new Map<string, AgentStateSnapshot>();
  private readonly running = new WeakMap<vscode.Terminal, Set<vscode.TerminalShellExecution>>();
  private readonly namedAtCwd = new WeakMap<vscode.Terminal, string | undefined>();

  constructor(private readonly state: vscode.Memento) {
    this.records = state.get<TerminalRecord[]>(stateKey, []);
  }

  dispose(): void {
    this.forgotten.dispose();
  }

  list(projectId: string): TerminalSession[] {
    const key = projectKey(projectId);
    this.projectIds.set(key, projectId);
    return this.sessions(key, this.forProject(projectId));
  }

  snapshot(activeId?: string): { counts: Map<string, number>; sessions: TerminalSession[] } {
    const active = activeId ? projectKey(activeId) : undefined;
    if (activeId && active) {
      this.projectIds.set(active, activeId);
    }
    const counts = new Map<string, number>();
    const activeTerminals: LiveTerminal[] = [];
    for (const entry of this.live()) {
      const { project } = entry.record;
      counts.set(project, (counts.get(project) ?? 0) + 1);
      if (project === active) activeTerminals.push(entry);
    }
    return { counts, sessions: active ? this.sessions(active, activeTerminals) : [] };
  }

  sessionDetails(projectId: string): TerminalSessionDetail[] {
    const project = projectKey(projectId);
    this.projectIds.set(project, projectId);
    const entries = this.forProject(projectId);
    const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
    const activeLabel = tab?.input instanceof vscode.TabInputTerminal ? tab.label : undefined;
    const activeTerminal = vscode.window.activeTerminal;
    const live: TerminalSessionDetail[] = entries.map(({ record, terminal }) => ({
      id: record.id,
      projectId,
      name: terminal.name || record.name,
      color: record.color,
      active: activeTerminal === terminal && activeLabel === terminal.name,
      status: this.running.get(terminal)?.size || record.agent?.wasRunning ? 'running' : 'open',
      shell: terminal.state.shell,
      cwd: this.formatCwd(terminal.shellIntegration?.cwd),
      shellIntegrationActive: Boolean(terminal.shellIntegration),
      agent: record.agent?.kind,
      agentRunning: Boolean(record.agent?.wasRunning),
      agentState: this.activityStates.get(record.id)?.state,
      agentStateReason: this.activityStates.get(record.id)?.reason
    }));
    const found = new Set(live.map(({ id }) => id));
    const unavailable: TerminalSessionDetail[] = this.records
      .filter(({ id, project: owner }) => owner === project && !found.has(id))
      .map(({ id, name, color, agent }) => ({
        id,
        projectId,
        name,
        color,
        active: false,
        status: 'unavailable',
        shellIntegrationActive: false,
        agent: agent?.kind,
        agentRunning: false
      }));
    return [...live, ...unavailable];
  }

  sessionInfo(terminal: vscode.Terminal): TerminalSessionInfo | undefined {
    const record = this.identify(terminal);
    if (!record) return undefined;
    return {
      sessionId: record.id,
      projectKey: record.project,
      projectId: this.resolveProjectId(record.project),
      status: this.running.get(terminal)?.size ? 'running' : 'open',
      shell: terminal.state.shell,
      cwd: this.formatCwd(terminal.shellIntegration?.cwd),
      shellIntegrationActive: Boolean(terminal.shellIntegration)
    };
  }

  private sessions(project: string, entries: LiveTerminal[]): TerminalSession[] {
    const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
    const activeLabel = tab?.input instanceof vscode.TabInputTerminal ? tab.label : undefined;
    const activeTerminal = vscode.window.activeTerminal;
    const live = entries.map(({ record, terminal }) => ({
      id: record.id,
      name: terminal.name || record.name,
      color: record.color,
      active: activeTerminal === terminal && activeLabel === terminal.name,
      status: this.running.get(terminal)?.size ? 'running' as const : 'open' as const,
      agent: record.agent?.kind,
      agentRunning: Boolean(record.agent?.wasRunning),
      agentState: this.activityStates.get(record.id)?.state,
      agentStateReason: this.activityStates.get(record.id)?.reason
    }));
    const found = new Set(live.map(({ id }) => id));
    return [...live, ...this.records.filter(({ id, project: owner }) => owner === project && !found.has(id))
      .map(({ id, name, color, agent }) => ({
        id,
        name,
        color,
        active: false,
        status: 'unavailable' as const,
        agent: agent?.kind,
        agentRunning: false
      }))];
  }

  commandStarted({ terminal, execution }: vscode.TerminalShellExecutionStartEvent, activeId?: string): boolean {
    const running = this.running.get(terminal) ?? new Set();
    const first = !running.size;
    running.add(execution);
    this.running.set(terminal, running);
    return first && this.belongsTo(terminal, activeId);
  }

  commandEnded({ terminal, execution }: vscode.TerminalShellExecutionEndEvent, activeId?: string): boolean {
    const running = this.running.get(terminal);
    return !!running?.delete(execution) && !running.size && this.belongsTo(terminal, activeId);
  }

  private belongsTo(terminal: vscode.Terminal, projectId?: string): boolean {
    return !!projectId && this.identify(terminal)?.project === projectKey(projectId);
  }

  close(sessionId: string): boolean {
    const entry = this.live().find(({ record }) => record.id === sessionId);
    if (!entry) return false;
    entry.terminal.dispose();
    return true;
  }

  async rename(projectId: string, sessionId: string, name: string): Promise<void> {
    const session = this.forProject(projectId).find(({ record }) => record.id === sessionId);
    if (!session) throw new Error('The terminal has closed or could not be restored.');
    const { record, terminal } = session;
    if (terminal.name === name) return;
    if (vscode.window.terminals.some((other) => other !== terminal && other.name === name) ||
      this.records.some((other) => other.id !== record.id && (other.name === name || other.originalName === name))) {
      throw new Error('Another terminal already uses that name.');
    }
    if (!this.focus(projectId, sessionId) || !await this.waitFor(terminal, () => vscode.window.activeTerminal === terminal, 'focus the terminal')) return;
    if (await this.setTitle(terminal, name)) await this.markTitlePinned(terminal, record, name);
  }

  async changeColor(projectId: string, sessionId: string): Promise<void> {
    const session = this.forProject(projectId).find(({ record }) => record.id === sessionId);
    if (!session) return;
    const { record, terminal } = session;
    if (!await this.waitFor(terminal, () => vscode.window.activeTerminal === terminal, 'focus the terminal')) return;
    const color = await vscode.commands.executeCommand<string | undefined>('workbench.action.terminal.changeColor');
    if (!color) return;
    const updated = { ...record, color };
    const recovered = this.recovered.get(terminal);
    if (recovered) recovered.record = updated;
    await this.saveRecords([updated]);
  }

  async forgetUnavailable(projectId: string, sessionId: string): Promise<void> {
    if (this.forProject(projectId).some(({ record }) => record.id === sessionId)) return;
    const key = projectKey(projectId);
    this.projectIds.set(key, projectId);
    const before = this.records.length;
    this.records = this.records.filter(({ project, id }) => project !== key || id !== sessionId);
    if (this.records.length !== before) {
      this.activityStates.delete(sessionId);
      await this.state.update(stateKey, this.records);
      this.forgotten.fire(sessionId);
    }
  }

  async track(terminal: vscode.Terminal): Promise<boolean> {
    const existing = this.identify(terminal);
    if (!existing && (terminal.creationOptions.location ||
      (!this.records.some(({ pid }) => pid) && !this.restoredByTitle(terminal)))) {
      return false;
    }
    const pid = await this.processId(terminal);
    if (!vscode.window.terminals.includes(terminal)) {
      return false;
    }
    const pidMatches = pid ? this.records.filter((entry) => entry.pid === pid) : [];
    const found = this.identify(terminal) ?? this.restoredByTitle(terminal) ??
      (pidMatches.length === 1 ? pidMatches[0] : undefined);
    if (!found) {
      return false;
    }
    const record = { ...found, color: found.color ?? this.nextColor(found.project) };
    if (pid) record.pid = pid;
    if (!existing || (record.originalName && record.name !== terminal.name)) {
      this.recovered.set(terminal, { record, restoreName: record.name !== terminal.name });
      if (!existing && record.agent?.wasRunning) {
        this.pendingAgentResumes.add(record.id);
      }
    }
    await this.saveRecords([record]);
    return true;
  }

  private isRevivedEditorCandidate(terminal: vscode.Terminal): boolean {
    const options = terminal.creationOptions;
    if (options.location) return false;
    const env = 'env' in options ? options.env : undefined;
    if (env?.[projectTag]) return false;
    if (options.name || ('cwd' in options && options.cwd)) return false;
    return true;
  }

  /**
   * Recovers revived editor terminals across full VS Code quit/restart, including
   * VS Code 1.150+ where revived terminals initially revert to their shell name
   * (e.g. "zsh") or TUI title (e.g. "claude", "codex", "agy").
   */
  async recoverRevivedTerminals(): Promise<void> {
    await Promise.all(vscode.window.terminals.map((terminal) => this.track(terminal)));

    const claimedRecordIds = new Set(this.live().map(({ record }) => record.id));
    const unmatchedRecords = this.records.filter(({ id }) => !claimedRecordIds.has(id));
    if (!unmatchedRecords.length) return;

    const unmatchedTerminals = vscode.window.terminals.filter(
      (terminal) => !this.identify(terminal) && this.isRevivedEditorCandidate(terminal)
    );
    if (!unmatchedTerminals.length) return;

    const claimedUniqueTitles = new Set(
      this.live()
        .filter(({ terminal }) => this.hasUniqueTitle(terminal))
        .map(({ terminal }) => terminal.name)
    );

    const groups = [...vscode.window.tabGroups.all].sort((a, b) => a.viewColumn - b.viewColumn);
    const unclaimedTabs: Array<{ group: vscode.TabGroup; tab: vscode.Tab; tabIndex: number; slot: number }> = [];
    for (const group of groups) {
      let slot = 0;
      for (const [tabIndex, tab] of group.tabs.entries()) {
        if (!(tab.input instanceof vscode.TabInputTerminal)) continue;
        if (claimedUniqueTitles.has(tab.label)) continue;
        unclaimedTabs.push({ group, tab, tabIndex, slot });
        slot++;
      }
    }
    if (!unclaimedTabs.length) return;

    const pairCount = Math.min(unmatchedTerminals.length, unclaimedTabs.length);
    const pairedByColumn = new Map<number, Array<{ terminal: vscode.Terminal; group: vscode.TabGroup; tab: vscode.Tab; tabIndex: number; slot: number }>>();
    for (let i = 0; i < pairCount; i++) {
      const info = unclaimedTabs[i];
      const list = pairedByColumn.get(info.group.viewColumn) ?? [];
      list.push({ terminal: unmatchedTerminals[i], ...info });
      pairedByColumn.set(info.group.viewColumn, list);
    }

    const availableRecords = [...unmatchedRecords];
    const takeRecord = (predicate: (r: TerminalRecord) => boolean): TerminalRecord | undefined => {
      const candidates = availableRecords
        .filter(predicate)
        .sort((a, b) => (a.slot ?? Number.MAX_SAFE_INTEGER) - (b.slot ?? Number.MAX_SAFE_INTEGER));
      const chosen = candidates[0];
      if (!chosen) return undefined;
      const idx = availableRecords.indexOf(chosen);
      if (idx >= 0) availableRecords.splice(idx, 1);
      return chosen;
    };

    const inferGroupProjectKey = (group: vscode.TabGroup): string | undefined => {
      const counts = new Map<string, number>();
      for (const { input } of group.tabs) {
        if (!(input instanceof vscode.TabInputText)) continue;
        const folder = vscode.workspace.getWorkspaceFolder(input.uri);
        if (!folder) continue;
        const key = projectKey(folder.uri.toString());
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
      return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
    };

    const inferTerminalCwdProjectKey = (terminal: vscode.Terminal): string | undefined => {
      const cwd = terminal.shellIntegration?.cwd;
      if (!cwd) return undefined;
      const folder = vscode.workspace.getWorkspaceFolder(cwd);
      return folder ? projectKey(folder.uri.toString()) : undefined;
    };

    const updates: TerminalRecord[] = [];
    const matchedPairs: Array<{
      terminal: vscode.Terminal;
      group: vscode.TabGroup;
      tab: vscode.Tab;
      tabIndex: number;
      slot: number;
      record: TerminalRecord;
    }> = [];

    // Pass 1: Exact saved viewColumn match
    const remainingSlots: Array<{ terminal: vscode.Terminal; group: vscode.TabGroup; tab: vscode.Tab; tabIndex: number; slot: number }> = [];
    for (const [col, slots] of pairedByColumn.entries()) {
      const hasSavedCol = availableRecords.some((r) => r.viewColumn === col);
      if (!hasSavedCol) {
        remainingSlots.push(...slots);
        continue;
      }
      for (const item of slots) {
        const matched = takeRecord((r) => r.viewColumn === col);
        if (matched) {
          matchedPairs.push({ ...item, record: matched });
        } else {
          remainingSlots.push(item);
        }
      }
    }

    // Pass 2: Group text-tab owner or terminal CWD owner, then fallback order
    for (const item of remainingSlots) {
      const groupOwner = inferGroupProjectKey(item.group);
      const cwdOwner = inferTerminalCwdProjectKey(item.terminal);
      const matched =
        (groupOwner ? takeRecord((r) => r.project === groupOwner) : undefined) ??
        (cwdOwner ? takeRecord((r) => r.project === cwdOwner) : undefined) ??
        takeRecord(() => true);
      if (matched) {
        matchedPairs.push({ ...item, record: matched });
      }
    }

    for (const { terminal, group, tab, tabIndex, slot, record } of matchedPairs) {
      const pid = await this.processId(terminal);
      if (!vscode.window.terminals.includes(terminal)) continue;
      const updated: TerminalRecord = {
        ...record,
        color: record.color ?? this.nextColor(record.project),
        viewColumn: group.viewColumn,
        slot,
        ...(pid ? { pid } : {})
      };
      this.revivedColumns.set(terminal, group.viewColumn);
      this.revivedTabs.set(tab, terminal);
      this.revivedTabPositions.set(`${group.viewColumn}:${tabIndex}`, terminal);
      this.recovered.set(terminal, { record: updated, restoreName: updated.name !== terminal.name });
      if (updated.agent?.wasRunning) {
        this.pendingAgentResumes.add(updated.id);
      }
      updates.push(updated);
    }

    if (updates.length) {
      await this.saveRecords(updates);
    }
  }

  async syncTabLayout(): Promise<void> {
    const liveEntries = this.live();
    if (!liveEntries.length) return;
    const byUniqueName = new Map<string, LiveTerminal | null>();
    for (const entry of liveEntries) {
      const name = entry.terminal.name;
      byUniqueName.set(name, byUniqueName.has(name) ? null : entry);
    }
    const updates: TerminalRecord[] = [];
    for (const group of vscode.window.tabGroups.all) {
      let slot = 0;
      for (const tab of group.tabs) {
        if (!(tab.input instanceof vscode.TabInputTerminal)) continue;
        const mapped = this.revivedTabs.get(tab);
        const entry = mapped
          ? liveEntries.find(({ terminal }) => terminal === mapped)
          : (byUniqueName.get(tab.label) ?? undefined);
        if (entry) {
          if (entry.record.viewColumn !== group.viewColumn || entry.record.slot !== slot) {
            const updated: TerminalRecord = { ...entry.record, viewColumn: group.viewColumn, slot };
            const rec = this.recovered.get(entry.terminal);
            if (rec) rec.record = updated;
            updates.push(updated);
          }
        }
        slot++;
      }
    }
    if (updates.length) {
      await this.saveRecords(updates);
    }
  }

  private restoredByTitle(terminal: vscode.Terminal): TerminalRecord | undefined {
    // VS Code can revive an editor with a new PID and without its extension
    // launch options. Its saved editor title is still available.
    const options = terminal.creationOptions;
    if (options.name || ('cwd' in options && options.cwd) ||
      !this.hasUniqueTitle(terminal) || !this.editorGroup(terminal)) return;
    const matches = this.records.filter(({ name, originalName }) => name === terminal.name || originalName === terminal.name);
    if (matches.length !== 1 || this.live().some(({ record }) => record.id === matches[0].id)) return;
    return matches[0];
  }

  rememberFocus(terminal: vscode.Terminal | undefined): void {
    const record = terminal && this.identify(terminal);
    if (record) {
      this.recent.set(record.project, record.id);
    }
  }

  async refreshTitle(terminal: vscode.Terminal): Promise<void> {
    const record = this.identify(terminal);
    const cwd = terminal.shellIntegration?.cwd?.toString();
    if (!record || terminal.name !== record.name || vscode.window.activeTerminal !== terminal ||
      !this.editorGroup(terminal)?.isActive ||
      (this.namedAtCwd.has(terminal) && this.namedAtCwd.get(terminal) === cwd)) return;
    if (await this.setTitle(terminal, record.name)) await this.markTitlePinned(terminal, record);
  }

  async refreshRestoredTitles(focusGroup: (group: vscode.TabGroup) => Promise<void>): Promise<boolean> {
    const originalColumn = vscode.window.tabGroups.activeTabGroup.viewColumn;
    const allGroups = [...vscode.window.tabGroups.all];
    const groups = [
      ...allGroups.filter((group) => group.viewColumn !== originalColumn),
      ...allGroups.filter((group) => group.viewColumn === originalColumn)
    ];
    const terminals = this.live().filter(({ terminal }) => this.recovered.has(terminal));
    let usedBackgroundGroup = false;
    for (const group of groups) {
      const col = group.viewColumn;
      const sessions = terminals.filter(({ terminal }) => this.editorGroup(terminal)?.viewColumn === col);
      if (!sessions.length) continue;
      const active = group.activeTab;
      const activeInput = active?.input;
      const activePreview = active?.isPreview;
      const activeIndex = active ? group.tabs.indexOf(active) : -1;
      const previousTerminal = active
        ? (this.revivedTabs.get(active) ??
          (activeIndex >= 0 ? this.revivedTabPositions.get(`${col}:${activeIndex}`) : undefined) ??
          (activeInput instanceof vscode.TabInputTerminal
            ? vscode.window.terminals.find((terminal) => terminal.name === active.label && this.hasUniqueTitle(terminal))
            : undefined))
        : undefined;

      for (const { record, terminal } of sessions) {
        if (this.namedAtCwd.has(terminal) || !vscode.window.terminals.includes(terminal)) continue;
        usedBackgroundGroup ||= col !== originalColumn;
        terminal.show(true);
        if (!await this.waitFor(terminal, () => vscode.window.activeTerminal === terminal, 'activate the restored session')) continue;
        await this.waitForInitialCwd(terminal);
        if (vscode.window.activeTerminal === terminal && await this.setTitle(terminal, record.name)) {
          await this.markTitlePinned(terminal, record);
        }
      }

      const currentGroup = vscode.window.tabGroups.all.find((g) => g.viewColumn === col);
      if (!currentGroup || activeIndex < 0) continue;
      if (previousTerminal && vscode.window.terminals.includes(previousTerminal)) {
        if (currentGroup.activeTab?.label !== previousTerminal.name || (col === originalColumn && vscode.window.activeTerminal !== previousTerminal)) {
          previousTerminal.show(col !== originalColumn);
        }
      } else if (activeInput instanceof vscode.TabInputText) {
        // Restore the background group's file without activating the group,
        // which would make VS Code reveal the other groups.
        await vscode.commands.executeCommand('vscode.open', activeInput.uri, {
          viewColumn: col, preserveFocus: true, preview: activePreview
        });
      } else if (currentGroup.tabs[activeIndex] && currentGroup.activeTab !== currentGroup.tabs[activeIndex]) {
        await focusGroup(currentGroup);
        await vscode.commands.executeCommand('workbench.action.openEditorAtIndex', activeIndex);
      }
    }
    this.revivedTabPositions.clear();
    await this.syncTabLayout();
    return usedBackgroundGroup;
  }

  async forget(terminal: vscode.Terminal): Promise<void> {
    const record = this.identify(terminal);
    const reason = terminal.exitStatus?.reason;
    if (!record || reason === undefined || reason === vscode.TerminalExitReason.Shutdown ||
      reason === vscode.TerminalExitReason.Unknown) {
      return;
    }
    const before = this.records.length;
    this.records = this.records.filter(({ id }) => id !== record.id);
    if (this.records.length !== before) {
      this.activityStates.delete(record.id);
      await this.state.update(stateKey, this.records);
      this.forgotten.fire(record.id);
    }
  }

  tabProjects(): (tab: vscode.Tab) => string | undefined {
    const terminals = new Map<string, vscode.Terminal | undefined>();
    for (const terminal of vscode.window.terminals) {
      terminals.set(terminal.name, terminals.has(terminal.name) ? undefined : terminal);
    }
    return (tab) => {
      if (!(tab.input instanceof vscode.TabInputTerminal)) return;
      const byName = terminals.get(tab.label);
      const posKey = `${tab.group.viewColumn}:${tab.group.tabs.indexOf(tab)}`;
      const terminal = byName ?? this.revivedTabs.get(tab) ?? this.revivedTabPositions.get(posKey);
      const record = terminal && this.identify(terminal);
      if (terminal && record && !this.isStandalone({ terminal, record }, tab.group)) return record.project;
    };
  }

  async restoreProject(
    projectId: string,
    destination: vscode.TabGroup,
    focusGroup: (group: vscode.TabGroup) => Promise<void>,
    isCurrent = () => true,
    moveToGroup?: (destination: vscode.TabGroup) => Promise<void>
  ): Promise<void> {
    const sessions = this.forProject(projectId);
    let usedPanel = false;
    try {
      for (const { record, terminal } of sessions) {
        if (!isCurrent() || !vscode.window.tabGroups.all.includes(destination)) break;
        const recovered = this.recovered.get(terminal);
        let source = this.editorGroup(terminal);
        if (record.titlePinned && !recovered?.restoreName && source === destination) continue;
        // Nếu terminal bị trùng tên (ví dụ "bash"), vẫn cho đặt lại tên riêng nếu record.name chưa bị dùng
        const canRenameUnique = !vscode.window.terminals.some((other) => other !== terminal && other.name === record.name);
        if (!this.hasUniqueTitle(terminal) && (!canRenameUnique || (!recovered && !this.identify(terminal)))) continue;
        if (!record.titlePinned || recovered?.restoreName || !this.hasUniqueTitle(terminal)) {
          usedPanel ||= !source;
          terminal.show(true);
          if (await this.waitFor(terminal, () => vscode.window.activeTerminal === terminal, 'recover the session')) {
            if (await this.setTitle(terminal, record.name)) await this.markTitlePinned(terminal, record);
          }
          source = this.editorGroup(terminal);
        }
        if (!isCurrent()) break;
        if (!vscode.window.terminals.includes(terminal)) continue;
        if (!source) {
          // Older versions parked inactive shells in the panel. Move them only
          // on their first visit and keep the resulting editor tabs in place.
          usedPanel = true;
          await this.moveFromPanel(terminal);
          source = this.editorGroup(terminal);
        }
        if (source && source !== destination) {
          if (this.isStandalone({ record, terminal }, source)) {
            await this.moveLegacyWindow(terminal, destination);
          } else {
            await focusGroup(source);
            await this.moveEditorTerminal(terminal, destination, moveToGroup);
          }
        }
      }
    } finally {
      if (usedPanel) {
        await vscode.commands.executeCommand('workbench.action.closePanel');
      }
    }
  }

  private isStandalone({ record, terminal }: LiveTerminal, group: vscode.TabGroup): boolean {
    // Orcal 0.1.0 used separate windows, which appear after the main editor groups.
    return record.id.startsWith('legacy:') && !terminal.creationOptions.location &&
      group.viewColumn !== vscode.ViewColumn.One && group.tabs.length === 1;
  }

  async open(
    folder: vscode.WorkspaceFolder,
    group: vscode.TabGroup,
    options: TerminalOpenOptions = {}
  ): Promise<void> {
    if (!vscode.workspace.isTrusted) {
      void vscode.window.showWarningMessage('Trust this workspace before opening a project terminal.');
      return;
    }
    if (!options.create && !options.agent) {
      if (this.focus(folder.uri.toString(), options.sessionId)) return;
      const matching = this.forProject(folder.uri.toString()).some(({ record }) => !options.sessionId || record.id === options.sessionId);
      if (matching) throw new Error('The terminal has a duplicate title. Rename one of the matching tabs in VS Code first.');
    }

    const project = projectKey(folder.uri.toString());
    this.projectIds.set(project, folder.uri.toString());
    const saved = options.sessionId
      ? this.records.find(({ id, project: owner }) => id === options.sessionId && owner === project)
      : undefined;
    if (options.sessionId && (!options.reopen || !saved)) throw new Error('This terminal is no longer available.');

    const stat = await vscode.workspace.fs.stat(folder.uri);
    if (!(stat.type & vscode.FileType.Directory) || !vscode.workspace.workspaceFolders?.some(({ uri }) => uri.toString() === folder.uri.toString())) {
      throw new Error('The project folder is no longer in this workspace.');
    }

    const titleSuffix = options.agent ? getAgentDefaultTitleSuffix(options.agent.kind) : 'Orcal';
    const prefix = `${folder.name} · ${titleSuffix}`;
    const usedNames = new Set([...this.records.flatMap(({ name, originalName }) => [name, originalName]),
      ...vscode.window.terminals.map(({ name }) => name)]);
    let number = 1;
    const candidateName = () => (options.agent && number === 1 && !usedNames.has(prefix) ? prefix : `${prefix} ${number}`);
    while (usedNames.has(candidateName())) {
      number++;
    }
    if (saved && vscode.window.terminals.some(({ name }) => name === saved.name)) {
      throw new Error('Another terminal already uses that name.');
    }
    const color = saved ? saved.color ?? this.nextColor(project) : this.nextColor(project);
    const initialAgent: PersistedAgentSession | undefined = options.agent
      ? {
          kind: options.agent.kind,
          sessionId: options.agent.sessionId,
          command: options.agent.sessionId
            ? buildAgentResumeCommand({ kind: options.agent.kind, sessionId: options.agent.sessionId })
            : buildAgentLaunchCommand(options.agent.kind, Boolean(options.agent.resume)),
          wasRunning: true,
          updatedAt: new Date().toISOString()
        }
      : saved?.agent;
    const record: TerminalRecord = saved
      ? { ...saved, color, viewColumn: group.viewColumn, ...(initialAgent ? { agent: initialAgent } : {}) }
      : {
          id: randomUUID(),
          project,
          name: candidateName(),
          color,
          viewColumn: group.viewColumn,
          ...(initialAgent ? { agent: initialAgent } : {})
        };
    await this.saveRecords([record]);
    if (!vscode.window.tabGroups.all.includes(group)) {
      if (!saved) await this.forgetUnavailable(folder.uri.toString(), record.id);
      throw new Error('The project editor group was closed. Try opening the terminal again.');
    }

    const tmuxBin = this.resolveTmuxForNewSession();
    const shortId = record.id.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 20) || 'session';
    const terminal = vscode.window.createTerminal({
      name: record.name,
      cwd: folder.uri,
      env: { [projectTag]: project, [sessionTag]: record.id },
      color: new vscode.ThemeColor(color),
      location: { viewColumn: group.viewColumn },
      ...(tmuxBin
        ? {
            shellPath: tmuxBin,
            shellArgs: ['new-session', '-A', '-s', `orcal-${shortId}`, '-c', folder.uri.fsPath]
          }
        : {})
    });
    this.rememberFocus(terminal);
    if (!await this.waitFor(terminal, () => this.editorGroup(terminal) === group, 'open the editor tab')) return;
    terminal.show();
    await this.track(terminal);
    await this.waitForInitialCwd(terminal, options.agent || options.initialCommand ? 2200 : 750);
    await this.refreshTitle(terminal);
    await this.syncTabLayout();

    const projectDir = folder.uri.fsPath;
    if (options.initialCommand && options.agent) {
      const cmd = options.agent.sessionId
        ? buildAgentResumeCommand({ kind: options.agent.kind, sessionId: options.agent.sessionId }, terminal.state.shell)
        : buildAgentLaunchCommand(options.agent.kind, Boolean(options.agent.resume));
      await this.executeInTerminal(terminal, `${options.initialCommand} && ${cmd}`, projectDir);
    } else if (options.initialCommand) {
      await this.executeInTerminal(terminal, options.initialCommand, projectDir);
    } else if (options.agent) {
      const cmd = options.agent.sessionId
        ? buildAgentResumeCommand({ kind: options.agent.kind, sessionId: options.agent.sessionId }, terminal.state.shell)
        : buildAgentLaunchCommand(options.agent.kind, Boolean(options.agent.resume));
      await this.executeInTerminal(terminal, cmd, projectDir);
    } else if (options.reopen && saved?.agent?.wasRunning && this.readAutoResumeMode() === 'auto') {
      const resumeCmd = buildAgentResumeCommand(saved.agent, terminal.state.shell);
      await this.executeInTerminal(terminal, resumeCmd, projectDir);
    }
  }

  private async executeInTerminal(terminal: vscode.Terminal, command: string, expectedCwd?: string): Promise<void> {
    if (!terminal.shellIntegration && vscode.workspace.getConfiguration('terminal.integrated').get('shellIntegration.enabled')) {
      await this.waitFor(terminal, () => !!terminal.shellIntegration, 'wait shell integration', false, 1500).catch(() => false);
    }
    const actualCwd = terminal.shellIntegration?.cwd?.fsPath;
    let finalCommand = command;
    if (expectedCwd && (!actualCwd || actualCwd !== expectedCwd)) {
      const quoted = `'${expectedCwd.replaceAll("'", "'\\''")}'`;
      finalCommand = `cd ${quoted} && ${command}`;
    }
    if (terminal.shellIntegration) {
      terminal.shellIntegration.executeCommand(finalCommand);
    } else {
      // Đợi thêm ngắn để bash/conda khởi tạo xong prompt trước khi gửi text
      await delay(500);
      terminal.sendText(finalCommand, true);
    }
  }

  getActivityState(sessionId: string): AgentStateSnapshot | undefined {
    return this.activityStates.get(sessionId);
  }

  setActivityState(sessionId: string, next: AgentStateSnapshot): boolean {
    const prev = this.activityStates.get(sessionId);
    if (prev && prev.state === next.state && prev.reason === next.reason) {
      return false;
    }
    this.activityStates.set(sessionId, next);
    return true;
  }

  allLiveSessionDetails(): TerminalSessionDetail[] {
    const result: TerminalSessionDetail[] = [];
    for (const { record, terminal } of this.live()) {
      const projectId = this.resolveProjectId(record.project);
      if (!projectId) continue;
      const activity = this.activityStates.get(record.id);
      result.push({
        id: record.id,
        projectId,
        name: terminal.name || record.name,
        color: record.color,
        active: vscode.window.activeTerminal === terminal,
        status: this.running.get(terminal)?.size || record.agent?.wasRunning ? 'running' : 'open',
        shell: terminal.state.shell,
        cwd: this.formatCwd(terminal.shellIntegration?.cwd),
        shellIntegrationActive: Boolean(terminal.shellIntegration),
        agent: record.agent?.kind,
        agentRunning: Boolean(record.agent?.wasRunning),
        agentState: activity?.state,
        agentStateReason: activity?.reason
      });
    }
    return result;
  }

  agentSources(): AgentSource[] {
    return this.live().flatMap(({ record, terminal }) => {
      const projectId = this.resolveProjectId(record.project);
      if (!record.agent || !projectId) return [];
      return [{
        terminalId: record.id,
        projectId,
        terminal: terminal.name || record.name,
        kind: record.agent.kind,
        sessionId: record.agent.sessionId,
        running: Boolean(record.agent.wasRunning),
        activity: this.activityStates.get(record.id)?.state
      }];
    });
  }

  /**
   * Names the terminal tab after its conversation. VS Code can only rename the active terminal,
   * so other tabs get their title when the user switches to them.
   */
  async applyAgentTitle(titleFor: (kind: string, sessionId: string) => string | undefined): Promise<void> {
    const terminal = vscode.window.activeTerminal;
    const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
    if (!terminal || !(input instanceof vscode.TabInputTerminal) ||
      vscode.window.tabGroups.activeTabGroup.activeTab?.label !== terminal.name) return;
    const entry = this.live().find((candidate) => candidate.terminal === terminal);
    const agent = entry?.record.agent;
    if (!entry || !agent?.wasRunning || !agent.sessionId) return;
    const { record } = entry;
    const projectId = this.resolveProjectId(record.project);
    const folder = vscode.workspace.workspaceFolders?.find(({ uri }) => uri.toString() === projectId);
    const automatic = record.autoTitle === record.name ||
      (!record.originalName && Boolean(folder) && record.name.startsWith(`${folder!.name} · `));
    if (!automatic || terminal.name !== record.name) return;
    const title = titleFor(agent.kind, agent.sessionId);
    if (!title) return;
    const taken = new Set([...this.records.filter(({ id }) => id !== record.id)
      .flatMap(({ name, originalName }) => [name, originalName]),
      ...vscode.window.terminals.filter((other) => other !== terminal).map(({ name }) => name)]);
    let name = title;
    for (let number = 2; taken.has(name); number++) name = `${title} ${number}`;
    if (name === record.name || !await this.setTitle(terminal, name)) return;
    // Saved first: markTitlePinned builds the new record from the stored one.
    await this.saveRecords([{ ...(this.records.find(({ id }) => id === record.id) ?? record), autoTitle: name }]);
    await this.markTitlePinned(terminal, { ...record, autoTitle: name }, name);
  }

  private readAutoResumeMode(): AutoResumeMode {
    const raw = vscode.workspace.getConfiguration('orcal.terminal').get<string>('autoResumeAgents', 'auto');
    if (raw === 'prompt' || raw === 'off') return raw;
    return 'auto';
  }

  private resolveTmuxForNewSession(): string | undefined {
    const enabled = vscode.workspace.getConfiguration('orcal.terminal').get<boolean>('useTmuxPersistence', false) === true;
    if (!enabled || process.platform === 'win32') return undefined;
    const candidates = [
      ...(process.env.PATH ?? '').split(path.delimiter).filter(Boolean).map((dir) => path.join(dir, 'tmux')),
      '/opt/homebrew/bin/tmux',
      '/usr/local/bin/tmux',
      '/usr/bin/tmux'
    ];
    return candidates.find((candidate) => {
      try {
        return fs.existsSync(candidate);
      } catch {
        return false;
      }
    });
  }

  noteCommandStarted(terminal: vscode.Terminal, commandLine: string): boolean {
    const pendingTimer = this.agentEndTimers.get(terminal);
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      this.agentEndTimers.delete(terminal);
    }
    const record = this.identify(terminal);
    if (!record) return false;
    const detected = detectAgentFromCommand(commandLine);
    if (!detected) return false;
    this.hookSessions.delete(record.id);
    const prevAgent = record.agent;
    const nextAgent: PersistedAgentSession = {
      kind: detected.kind,
      command: detected.command,
      sessionId: detected.sessionId ?? (prevAgent?.kind === detected.kind ? prevAgent.sessionId : undefined),
      wasRunning: true,
      updatedAt: new Date().toISOString()
    };
    const updated: TerminalRecord = { ...record, agent: nextAgent };
    const rec = this.recovered.get(terminal);
    if (rec) rec.record = updated;
    void this.saveRecords([updated]);
    return true;
  }

  noteCommandEnded(terminal: vscode.Terminal): void {
    if (this.running.get(terminal)?.size) return;
    const record = this.identify(terminal);
    if (!record?.agent?.wasRunning) return;

    const prevTimer = this.agentEndTimers.get(terminal);
    if (prevTimer) clearTimeout(prevTimer);

    // Delay clearing wasRunning so SIGHUP during VS Code shutdown (Cmd+Q)
    // does not wipe the running flag before the window closes.
    const timer = setTimeout(() => {
      this.agentEndTimers.delete(terminal);
      if (!vscode.window.terminals.includes(terminal) || terminal.exitStatus !== undefined) {
        return;
      }
      if (this.running.get(terminal)?.size) {
        return;
      }
      const latest = this.identify(terminal);
      if (!latest?.agent?.wasRunning) return;
      this.hookSessions.delete(latest.id);
      const updated: TerminalRecord = {
        ...latest,
        agent: { ...latest.agent, wasRunning: false, updatedAt: new Date().toISOString() }
      };
      const rec = this.recovered.get(terminal);
      if (rec) rec.record = updated;
      void this.saveRecords([updated]);
    }, 600);
    timer.unref?.();
    this.agentEndTimers.set(terminal, timer);
  }

  /** Stores the conversation id an agent reported. Returns false for a terminal this window does not own. */
  async noteHookSession(session: HookSession): Promise<boolean> {
    const entry = this.live().find(({ record }) => record.id === session.terminalId);
    if (!entry) return false;
    const { record, terminal } = entry;
    const { kind, sessionId } = session;
    if (session.switched) this.switchedSessions.add(sessionId);
    if (!session.resumable) return true;
    const current = this.hookSessions.get(record.id);
    // An agent run by another agent inherits the terminal; it must not replace the user's conversation.
    if (current && current !== sessionId && !this.switchedSessions.has(sessionId)) return true;
    this.switchedSessions.delete(sessionId);
    this.hookSessions.set(record.id, sessionId);
    const previous = record.agent?.kind === kind ? record.agent : undefined;
    if (previous?.sessionId === sessionId && previous.hooked) return true;
    const updated: TerminalRecord = {
      ...record,
      agent: { ...previous, kind, sessionId, hooked: true, wasRunning: true, updatedAt: new Date().toISOString() }
    };
    const recovered = this.recovered.get(terminal);
    if (recovered) recovered.record = updated;
    await this.saveRecords([updated]);
    return true;
  }

  async syncAgentsFromProcesses(processes: readonly ProcessEntry[]): Promise<boolean> {
    if (!processes.length) return false;
    const updates: TerminalRecord[] = [];
    const now = Date.now();

    for (const { record, terminal } of this.live()) {
      const pid = record.pid ?? await this.processId(terminal);
      if (!pid || !vscode.window.terminals.includes(terminal) || terminal.exitStatus !== undefined) continue;
      const detected = findDescendantAgentInProcesses(pid, processes);
      if (detected) {
        const prev = record.agent;
        const hooked = prev?.kind === detected.kind && prev.hooked;
        // Read on every pass: /new and /resume switch conversations inside one omp process.
        const openId = detected.kind === 'omp' ? await readOmpSessionId(pid, processes) : undefined;
        const nextSessionId = openId ?? (hooked ? prev.sessionId : detected.sessionId) ??
          (prev?.kind === detected.kind ? prev.sessionId : undefined);
        if (!prev?.wasRunning || prev.kind !== detected.kind || prev.sessionId !== nextSessionId || record.pid !== pid) {
          const updated: TerminalRecord = {
            ...record,
            pid,
            agent: {
              kind: detected.kind,
              command: detected.command,
              sessionId: nextSessionId,
              ...(hooked ? { hooked } : {}),
              wasRunning: true,
              updatedAt: new Date(now).toISOString()
            }
          };
          const rec = this.recovered.get(terminal);
          if (rec) rec.record = updated;
          updates.push(updated);
        }
      } else if (
        record.agent?.wasRunning &&
        // A revived shell has no agent yet; keep the flag until it has been resumed.
        !this.pendingAgentResumes.has(record.id) &&
        !this.running.get(terminal)?.size &&
        now - Date.parse(record.agent.updatedAt || '') > 3500
      ) {
        const updated: TerminalRecord = {
          ...record,
          pid,
          agent: { ...record.agent, wasRunning: false, updatedAt: new Date(now).toISOString() }
        };
        const rec = this.recovered.get(terminal);
        if (rec) rec.record = updated;
        updates.push(updated);
      }
    }

    if (!updates.length) return false;
    await this.saveRecords(updates);
    return true;
  }

  savedAgentForSession(projectId: string, sessionId: string): PersistedAgentSession | undefined {
    const owner = projectKey(projectId);
    return this.records.find(({ id, project }) => id === sessionId && project === owner)?.agent;
  }

  async resumeSessionAgent(projectId: string, sessionId: string, kindOverride?: AgentKind): Promise<boolean> {
    const entry = this.forProject(projectId).find(({ record }) => record.id === sessionId);
    if (!entry) return false;
    const { record, terminal } = entry;
    const kind = kindOverride ?? record.agent?.kind;
    if (!kind) return false;
    const sessionIdToUse = record.agent?.kind === kind ? record.agent.sessionId : undefined;
    const cmd = this.buildScopedResumeCommand(record, terminal, { kind, sessionId: sessionIdToUse });
    const updated: TerminalRecord = {
      ...record,
      agent: {
        kind,
        command: cmd,
        sessionId: sessionIdToUse,
        wasRunning: true,
        updatedAt: new Date().toISOString()
      }
    };
    const rec = this.recovered.get(terminal);
    if (rec) rec.record = updated;
    await this.saveRecords([updated]);
    this.rememberFocus(terminal);
    terminal.show(false);
    this.executeInTerminal(terminal, cmd);
    return true;
  }

  async resumePendingAgents(
    mode: AutoResumeMode = this.readAutoResumeMode(),
    readProcesses: () => Promise<ProcessEntry[]> = listSystemProcesses
  ): Promise<number> {
    if (!this.pendingAgentResumes.size) return 0;
    const pendingIds = new Set(this.pendingAgentResumes);
    this.pendingAgentResumes.clear();

    const targets = this.live().filter(
      ({ record }) => pendingIds.has(record.id) && Boolean(record.agent?.wasRunning)
    );
    if (!targets.length || mode === 'off') return 0;

    if (mode === 'prompt') {
      const summary = targets.map(({ record }) => `${record.name} (${record.agent!.kind})`).join(', ');
      const choice = await vscode.window.showInformationMessage(
        `Resume ${targets.length} AI agent session(s) from your previous VS Code session? ${summary}`,
        'Resume',
        'Skip'
      );
      if (choice !== 'Resume') {
        return 0;
      }
    }

    // Reload Window keeps the shells and their agents alive. Typing the resume command there
    // would send it to the running agent as a message.
    const processes = await readProcesses();
    let resumed = 0;
    for (const { record, terminal } of targets) {
      if (!vscode.window.terminals.includes(terminal) || !record.agent) continue;
      const pid = await this.processId(terminal);
      if (pid && findDescendantAgentInProcesses(pid, processes)) continue;
      resumed++;
      const cmd = this.buildScopedResumeCommand(record, terminal, record.agent);
      this.executeInTerminal(terminal, cmd);
    }
    return resumed;
  }

  private buildScopedResumeCommand(
    record: TerminalRecord,
    terminal: vscode.Terminal,
    agent: Pick<PersistedAgentSession, 'kind' | 'sessionId'>
  ): string {
    const resumeCmd = buildAgentResumeCommand(agent, terminal.state.shell);
    const projectId = this.resolveProjectId(record.project);
    const folder = projectId
      ? (vscode.workspace.workspaceFolders ?? []).find(({ uri }) => uri.toString() === projectId)
      : undefined;
    if (!folder || folder.uri.scheme !== 'file') {
      return resumeCmd;
    }
    const currentCwd = terminal.shellIntegration?.cwd?.scheme === 'file'
      ? terminal.shellIntegration.cwd.fsPath
      : undefined;
    if (currentCwd && path.resolve(currentCwd) === path.resolve(folder.uri.fsPath)) {
      return resumeCmd;
    }
    const quotedDir = quotePathForShell(folder.uri.fsPath, terminal.state.shell);
    return `cd ${quotedDir} && ${resumeCmd}`;
  }

  private async waitForInitialCwd(terminal: vscode.Terminal, timeoutMs = 750): Promise<void> {
    if (!vscode.workspace.getConfiguration('terminal.integrated').get('shellIntegration.enabled')) return;
    // The first cwd report can arrive after the PID and change how VS Code
    // serializes the editor's title.
    await this.waitFor(terminal, () => !!terminal.shellIntegration?.cwd, 'detect shell integration', false, timeoutMs)
      .catch(() => false);
  }

  private async setTitle(terminal: vscode.Terminal, name: string): Promise<boolean> {
    if (vscode.window.activeTerminal !== terminal ||
      vscode.window.terminals.some((other) => other !== terminal && other.name === name)) return false;
    // Setting the same title explicitly makes VS Code serialize it as a
    // fixed title after the initial shell title and cwd updates.
    await vscode.commands.executeCommand('workbench.action.terminal.renameWithArg', { name });
    return this.waitFor(terminal, () => terminal.name === name, 'set the terminal name', true);
  }

  private async markTitlePinned(terminal: vscode.Terminal, record: TerminalRecord, name = record.name): Promise<void> {
    this.namedAtCwd.set(terminal, terminal.shellIntegration?.cwd?.toString());
    const saved = this.records.find(({ id }) => id === record.id) ?? record;
    const updated = { ...saved, name, titlePinned: true };
    if (name !== saved.name) updated.originalName ??= saved.name;
    const recovered = this.recovered.get(terminal);
    if (recovered) {
      recovered.record = updated;
      recovered.restoreName = false;
    }
    await this.saveRecords([updated]);
  }

  focus(projectId: string, sessionId?: string): boolean {
    const sessions = this.forProject(projectId);
    const active = vscode.window.tabGroups.activeTabGroup.activeTab;
    const preferred = sessionId ?? this.recent.get(projectKey(projectId));
    const activeSession = active?.input instanceof vscode.TabInputTerminal
      ? sessions.find(({ terminal }) => terminal.name === active.label)
      : undefined;
    const session = sessionId
      ? sessions.find(({ record }) => record.id === sessionId)
      : activeSession ?? sessions.find(({ record }) => record.id === preferred) ?? sessions.at(-1);
    if (!session) {
      return false;
    }
    this.rememberFocus(session.terminal);
    session.terminal.show();
    return true;
  }

  terminalForTab(tab: vscode.Tab | undefined): vscode.Terminal | undefined {
    if (!tab || !(tab.input instanceof vscode.TabInputTerminal)) return undefined;
    const active = vscode.window.activeTerminal;
    if (active && active.name === tab.label && this.identify(active)) {
      return active;
    }
    const matches = this.live().filter(({ terminal }) => terminal.name === tab.label);
    return matches.length === 1 ? matches[0].terminal : undefined;
  }

  findLive(projectId: string, sessionId?: string): vscode.Terminal | undefined {
    const sessions = this.forProject(projectId);
    if (!sessions.length) return undefined;
    if (sessionId) {
      return sessions.find(({ record }) => record.id === sessionId)?.terminal;
    }
    const active = vscode.window.activeTerminal;
    if (active && sessions.some(({ terminal }) => terminal === active)) {
      return active;
    }
    const preferred = this.recent.get(projectKey(projectId));
    return sessions.find(({ record }) => record.id === preferred)?.terminal ?? sessions.at(-1)?.terminal;
  }

  sendPaths(
    terminal: vscode.Terminal,
    filePaths: readonly string[],
    options: { focus?: boolean } = {}
  ): boolean {
    const formatted = formatPathsForShell(filePaths, terminal.state.shell);
    if (!formatted) return false;
    this.rememberFocus(terminal);
    if (options.focus !== false) {
      terminal.show(false);
    }
    terminal.sendText(`${formatted} `, false);
    return true;
  }

  private async moveFromPanel(terminal: vscode.Terminal): Promise<void> {
    // Let the initial pty attach before moving its xterm container.
    await this.processId(terminal);
    if (!vscode.window.terminals.includes(terminal) || this.editorGroup(terminal)) {
      return;
    }
    terminal.show(true);
    if (!await this.waitFor(terminal, () => vscode.window.activeTerminal === terminal, 'activate the session') ||
      this.editorGroup(terminal)) {
      return;
    }
    await vscode.commands.executeCommand('workbench.action.terminal.moveToEditor');
    await this.waitFor(terminal, () => !!this.editorGroup(terminal), 'move the terminal tab');
  }

  private async moveLegacyWindow(terminal: vscode.Terminal, destination: vscode.TabGroup): Promise<void> {
    const source = this.editorGroup(terminal);
    terminal.show();
    if (await this.waitFor(terminal, () => {
      const active = vscode.window.tabGroups.activeTabGroup;
      return vscode.window.activeTerminal === terminal && active.activeTab?.input instanceof vscode.TabInputTerminal &&
        active.activeTab.label === terminal.name && active.tabs.length === 1;
    }, 'focus the standalone terminal') && vscode.window.tabGroups.all.includes(destination)) {
      await vscode.commands.executeCommand('moveActiveEditor', { to: 'position', by: 'group', value: destination.viewColumn });
      await this.waitFor(terminal, () => this.editorGroup(terminal) === destination, 'move the standalone terminal');
      if (source && vscode.window.tabGroups.all.includes(source) && !source.tabs.length) await vscode.window.tabGroups.close(source);
    }
  }

  private async moveEditorTerminal(
    terminal: vscode.Terminal,
    destination: vscode.TabGroup,
    moveToGroup?: (destination: vscode.TabGroup) => Promise<void>
  ): Promise<void> {
    terminal.show(true);
    if (await this.waitFor(terminal, () => {
      const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
      return tab?.input instanceof vscode.TabInputTerminal && tab.label === terminal.name &&
        vscode.window.activeTerminal === terminal;
    }, 'focus the terminal tab') && !destination.isActive && vscode.window.tabGroups.all.includes(destination)) {
      if (moveToGroup) {
        await moveToGroup(destination);
      } else {
        await vscode.commands.executeCommand('runCommands', {
          commands: [
            { command: 'moveActiveEditor', args: { to: 'position', by: 'group', value: destination.viewColumn } },
            'workbench.action.toggleMaximizeEditorGroup'
          ]
        });
      }
    }
  }

  private waitFor(
    terminal: vscode.Terminal, condition: () => boolean, action: string, watchName = false, timeoutMs = 2500
  ): Promise<boolean> {
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        listeners.forEach((listener) => listener.dispose());
        clearTimeout(timeout);
        clearInterval(nameCheck);
      };
      const check = () => {
        const alive = vscode.window.terminals.includes(terminal);
        if (!alive || condition()) {
          cleanup();
          resolve(alive);
        }
      };
      const listeners = [vscode.window.onDidChangeActiveTerminal(check), vscode.window.tabGroups.onDidChangeTabs(check),
        vscode.window.tabGroups.onDidChangeTabGroups(check), vscode.window.onDidCloseTerminal(check),
        vscode.window.onDidChangeTerminalShellIntegration(check)];
      const timeout = setTimeout(() => {
        cleanup();
        reject(new Error(`Could not ${action} for ${terminal.name}.`));
      }, timeoutMs);
      // Terminal rename has no public event when the terminal is in the panel.
      const nameCheck = watchName ? setInterval(check, 25) : undefined;
      check();
    });
  }

  private async processId(terminal: vscode.Terminal): Promise<number | undefined> {
    const deadline = new AbortController();
    try {
      return await Promise.race([terminal.processId, delay(3000, undefined, { signal: deadline.signal })]);
    } finally {
      deadline.abort();
    }
  }

  private editorGroup(terminal: vscode.Terminal): vscode.TabGroup | undefined {
    if (this.hasUniqueTitle(terminal)) {
      const byTitle = vscode.window.tabGroups.all.find(({ tabs }) => tabs.some(({ input, label }) =>
        input instanceof vscode.TabInputTerminal && label === terminal.name
      ));
      if (byTitle) return byTitle;
    }
    const col = this.revivedColumns.get(terminal);
    if (col !== undefined) {
      return vscode.window.tabGroups.all.find((group) => group.viewColumn === col);
    }
    return undefined;
  }

  private hasUniqueTitle(terminal: vscode.Terminal): boolean {
    return !vscode.window.terminals.some((other) => other !== terminal && other.name === terminal.name);
  }

  private nextColor(project: string): string {
    const usage = new Map(tabColors.map((color) => [color, { project: 0, workspace: 0 }]));
    for (const { color, project: owner } of this.records) {
      const count = color && usage.get(color);
      if (!count) continue;
      count.workspace++;
      if (owner === project) count.project++;
    }
    return tabColors.reduce((least, candidate) => {
      const first = usage.get(least)!;
      const next = usage.get(candidate)!;
      return next.project < first.project || (next.project === first.project && next.workspace < first.workspace) ? candidate : least;
    });
  }

  private formatCwd(cwdUri: vscode.Uri | undefined): string | undefined {
    if (!cwdUri) return undefined;
    return cwdUri.scheme === 'file' ? cwdUri.fsPath : cwdUri.toString();
  }

  private resolveProjectId(key: string): string | undefined {
    const cached = this.projectIds.get(key);
    if (cached) return cached;
    const folder = (vscode.workspace.workspaceFolders ?? []).find(
      ({ uri }) => uri.scheme === 'file' && projectKey(uri.toString()) === key
    );
    if (folder) {
      const id = folder.uri.toString();
      this.projectIds.set(key, id);
      return id;
    }
    return undefined;
  }

  private forProject(projectId: string): LiveTerminal[] {
    const project = projectKey(projectId);
    return this.live().filter(({ record }) => record.project === project);
  }

  private live(): LiveTerminal[] {
    return vscode.window.terminals.flatMap((terminal) => {
      const record = this.identify(terminal);
      return record ? [{ record, terminal }] : [];
    });
  }

  private identify(terminal: vscode.Terminal): TerminalRecord | undefined {
    const recovered = this.recovered.get(terminal)?.record;
    if (recovered) {
      return recovered;
    }
    const options = terminal.creationOptions;
    const env = 'env' in options ? options.env : undefined;
    const project = env?.[projectTag];
    if (project) {
      const id = env?.[sessionTag] ?? `legacy:${project}`;
      const saved = this.records.find((record) => record.id === id && record.project === project);
      if (saved) return saved;
      return {
        id,
        project,
        name: options.name || terminal.name
      };
    }
    // Untagged native sessions are associated once by track().
    return undefined;
  }

  private async saveRecords(records: TerminalRecord[]): Promise<void> {
    const known = new Map(this.records.map((record) => [record.id, record]));
    let changed = false;
    for (const record of records) {
      const previous = known.get(record.id);
      const prevAgentJson = previous?.agent ? JSON.stringify(previous.agent) : '';
      const nextAgentJson = record.agent ? JSON.stringify(record.agent) : '';
      if (
        !previous ||
        (record.pid && record.pid !== previous.pid) ||
        previous.name !== record.name ||
        previous.originalName !== record.originalName ||
        previous.color !== record.color ||
        previous.titlePinned !== record.titlePinned ||
        previous.autoTitle !== record.autoTitle ||
        previous.viewColumn !== record.viewColumn ||
        previous.slot !== record.slot ||
        prevAgentJson !== nextAgentJson
      ) {
        known.set(record.id, { ...previous, ...record });
        changed = true;
      }
    }
    if (changed) {
      this.records = [...known.values()];
      await this.state.update(stateKey, this.records);
    }
  }
}
