import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import * as vscode from 'vscode';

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
  pid?: number;
  titlePinned?: boolean;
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
}

export class ProjectTerminals {
  private records: TerminalRecord[];
  private readonly recent = new Map<string, string>();
  private readonly recovered = new WeakMap<vscode.Terminal, { record: TerminalRecord; restoreName: boolean }>();
  private readonly running = new WeakMap<vscode.Terminal, Set<vscode.TerminalShellExecution>>();
  private readonly namedAtCwd = new WeakMap<vscode.Terminal, string | undefined>();

  constructor(private readonly state: vscode.Memento) {
    this.records = state.get<TerminalRecord[]>(stateKey, []);
  }

  list(projectId: string): TerminalSession[] {
    return this.sessions(projectKey(projectId), this.forProject(projectId));
  }

  snapshot(activeId?: string): { counts: Map<string, number>; sessions: TerminalSession[] } {
    const active = activeId ? projectKey(activeId) : undefined;
    const counts = new Map<string, number>();
    const activeTerminals: LiveTerminal[] = [];
    for (const entry of this.live()) {
      const { project } = entry.record;
      counts.set(project, (counts.get(project) ?? 0) + 1);
      if (project === active) activeTerminals.push(entry);
    }
    return { counts, sessions: active ? this.sessions(active, activeTerminals) : [] };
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
      status: this.running.get(terminal)?.size ? 'running' as const : 'open' as const
    }));
    const found = new Set(live.map(({ id }) => id));
    return [...live, ...this.records.filter(({ id, project: owner }) => owner === project && !found.has(id))
      .map(({ id, name, color }) => ({ id, name, color, active: false, status: 'unavailable' as const }))];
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
    this.records = this.records.filter(({ project, id }) => project !== key || id !== sessionId);
    await this.state.update(stateKey, this.records);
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
    }
    await this.saveRecords([record]);
    return true;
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
    const originalGroup = vscode.window.tabGroups.activeTabGroup;
    const groups = [...vscode.window.tabGroups.all.filter((group) => group !== originalGroup), originalGroup];
    const terminals = this.live().filter(({ terminal }) => this.recovered.has(terminal) && this.hasUniqueTitle(terminal));
    let usedBackgroundGroup = false;
    for (const group of groups) {
      const sessions = terminals.filter(({ terminal }) => this.editorGroup(terminal) === group);
      if (!sessions.length) continue;
      const active = group.activeTab;
      for (const { record, terminal } of sessions) {
        if (this.namedAtCwd.has(terminal) || !vscode.window.terminals.includes(terminal)) continue;
        usedBackgroundGroup ||= group !== originalGroup;
        terminal.show(true);
        if (!await this.waitFor(terminal, () => vscode.window.activeTerminal === terminal, 'activate the restored session')) continue;
        await this.waitForInitialCwd(terminal);
        if (vscode.window.activeTerminal === terminal && await this.setTitle(terminal, record.name)) {
          await this.markTitlePinned(terminal, record);
        }
      }
      const index = active ? group.tabs.indexOf(active) : -1;
      if (!active || index < 0 || group.activeTab === active) continue;
      const previousTerminal = active.input instanceof vscode.TabInputTerminal
        ? vscode.window.terminals.find((terminal) => terminal.name === active.label && this.hasUniqueTitle(terminal))
        : undefined;
      if (previousTerminal) {
        previousTerminal.show(true);
      } else if (active.input instanceof vscode.TabInputText) {
        // Restore the background group's file without activating the group,
        // which would make VS Code reveal the other groups.
        await vscode.commands.executeCommand('vscode.open', active.input.uri, {
          viewColumn: group.viewColumn, preserveFocus: true, preview: active.isPreview
        });
      } else {
        await focusGroup(group);
        await vscode.commands.executeCommand('workbench.action.openEditorAtIndex', index);
      }
    }
    return usedBackgroundGroup;
  }

  async forget(terminal: vscode.Terminal): Promise<void> {
    const record = this.identify(terminal);
    const reason = terminal.exitStatus?.reason;
    if (!record || reason === undefined || reason === vscode.TerminalExitReason.Shutdown ||
      reason === vscode.TerminalExitReason.Unknown) {
      return;
    }
    this.records = this.records.filter(({ id }) => id !== record.id);
    await this.state.update(stateKey, this.records);
  }

  tabProjects(): (tab: vscode.Tab) => string | undefined {
    const terminals = new Map<string, vscode.Terminal | undefined>();
    for (const terminal of vscode.window.terminals) {
      terminals.set(terminal.name, terminals.has(terminal.name) ? undefined : terminal);
    }
    return (tab) => {
      if (!(tab.input instanceof vscode.TabInputTerminal)) return;
      const terminal = terminals.get(tab.label);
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
        if (!this.hasUniqueTitle(terminal)) continue;
        if (!record.titlePinned || recovered?.restoreName) {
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
    options: { create?: boolean; sessionId?: string; reopen?: boolean } = {}
  ): Promise<void> {
    if (!vscode.workspace.isTrusted) {
      void vscode.window.showWarningMessage('Trust this workspace before opening a project terminal.');
      return;
    }
    if (!options.create) {
      if (this.focus(folder.uri.toString(), options.sessionId)) return;
      const matching = this.forProject(folder.uri.toString()).some(({ record }) => !options.sessionId || record.id === options.sessionId);
      if (matching) throw new Error('The terminal has a duplicate title. Rename one of the matching tabs in VS Code first.');
    }

    const project = projectKey(folder.uri.toString());
    const saved = options.sessionId && this.records.find(({ id, project: owner }) => id === options.sessionId && owner === project);
    if (options.sessionId && (!options.reopen || !saved)) throw new Error('This terminal is no longer available.');

    const stat = await vscode.workspace.fs.stat(folder.uri);
    if (!(stat.type & vscode.FileType.Directory) || !vscode.workspace.workspaceFolders?.some(({ uri }) => uri.toString() === folder.uri.toString())) {
      throw new Error('The project folder is no longer in this workspace.');
    }

    const prefix = `${folder.name} · Orcal`;
    const usedNames = new Set([...this.records.flatMap(({ name, originalName }) => [name, originalName]),
      ...vscode.window.terminals.map(({ name }) => name)]);
    let number = 1;
    while (usedNames.has(`${prefix} ${number}`)) {
      number++;
    }
    if (saved && vscode.window.terminals.some(({ name }) => name === saved.name)) {
      throw new Error('Another terminal already uses that name.');
    }
    const color = saved ? saved.color ?? this.nextColor(project) : this.nextColor(project);
    const record = saved || { id: randomUUID(), project, name: `${prefix} ${number}`, color };
    await this.saveRecords([record]);
    if (!vscode.window.tabGroups.all.includes(group)) {
      if (!saved) await this.forgetUnavailable(folder.uri.toString(), record.id);
      throw new Error('The project editor group was closed. Try opening the terminal again.');
    }
    const terminal = vscode.window.createTerminal({
      name: record.name,
      cwd: folder.uri,
      env: { [projectTag]: project, [sessionTag]: record.id },
      color: new vscode.ThemeColor(color),
      location: { viewColumn: group.viewColumn }
    });
    this.rememberFocus(terminal);
    if (!await this.waitFor(terminal, () => this.editorGroup(terminal) === group, 'open the editor tab')) return;
    terminal.show();
    await this.track(terminal);
    await this.waitForInitialCwd(terminal);
    await this.refreshTitle(terminal);
  }

  private async waitForInitialCwd(terminal: vscode.Terminal): Promise<void> {
    if (!vscode.workspace.getConfiguration('terminal.integrated').get('shellIntegration.enabled')) return;
    // The first cwd report can arrive after the PID and change how VS Code
    // serializes the editor's title.
    await this.waitFor(terminal, () => !!terminal.shellIntegration?.cwd, 'detect shell integration', false, 750)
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
    if (!session || !this.hasUniqueTitle(session.terminal)) {
      return false;
    }
    this.rememberFocus(session.terminal);
    session.terminal.show();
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
    return vscode.window.tabGroups.all.find(({ tabs }) => tabs.some(({ input, label }) =>
      input instanceof vscode.TabInputTerminal && label === terminal.name
    ));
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
      if (!previous || (record.pid && record.pid !== previous.pid) || previous.name !== record.name ||
        previous.originalName !== record.originalName || previous.color !== record.color || previous.titlePinned !== record.titlePinned) {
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
