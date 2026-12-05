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

  constructor(private readonly state: vscode.Memento) {
    this.records = state.get<TerminalRecord[]>(stateKey, []);
  }

  list(projectId: string): TerminalSession[] {
    const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
    const activeLabel = tab?.input instanceof vscode.TabInputTerminal ? tab.label : undefined;
    const live = this.forProject(projectId).map(({ record, terminal }) => ({
      id: record.id,
      name: terminal.name || record.name,
      color: record.color,
      active: vscode.window.activeTerminal === terminal && activeLabel === terminal.name,
      status: this.running.get(terminal)?.size ? 'running' as const : 'open' as const
    }));
    const found = new Set(live.map(({ id }) => id));
    const key = projectKey(projectId);
    return [...live, ...this.records.filter(({ id, project }) => project === key && !found.has(id))
      .map(({ id, name, color }) => ({ id, name, color, active: false, status: 'unavailable' as const }))];
  }

  commandStarted({ terminal, execution }: vscode.TerminalShellExecutionStartEvent): void {
    const running = this.running.get(terminal) ?? new Set();
    running.add(execution);
    this.running.set(terminal, running);
  }

  commandEnded({ terminal, execution }: vscode.TerminalShellExecutionEndEvent): void {
    this.running.get(terminal)?.delete(execution);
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
    await vscode.commands.executeCommand('workbench.action.terminal.renameWithArg', { name });
    if (await this.waitFor(terminal, () => terminal.name === name, 'rename the terminal', true)) {
      const updated = { ...record, name, originalName: record.originalName ?? record.name };
      const recovered = this.recovered.get(terminal);
      if (recovered) recovered.record = updated;
      await this.saveRecords([updated]);
    }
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
    if (!existing && (terminal.creationOptions.location || !this.records.some(({ pid }) => pid))) {
      return false;
    }
    const pid = await this.processId(terminal);
    if (!vscode.window.terminals.includes(terminal)) {
      return false;
    }
    const pidMatches = pid ? this.records.filter((entry) => entry.pid === pid) : [];
    const found = this.identify(terminal) ?? existing ?? (pidMatches.length === 1 ? pidMatches[0] : undefined);
    if (!found) {
      return false;
    }
    const record = { ...found, color: found.color ?? this.nextColor(found.project) };
    if (!existing || this.records.some((entry) => entry.id === record.id && entry.originalName && entry.name !== terminal.name)) {
      // Reloaded ptys can have their template title in place of the original name.
      this.recovered.set(terminal, { record, restoreName: true });
    }
    await this.saveRecords([pid ? { ...record, pid } : record]);
    return true;
  }

  rememberFocus(terminal: vscode.Terminal | undefined): void {
    const record = terminal && this.identify(terminal);
    if (record) {
      this.recent.set(record.project, record.id);
    }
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
    destination: vscode.ViewColumn,
    focusGroup: (group: vscode.TabGroup) => Promise<void>,
    isCurrent = () => true
  ): Promise<vscode.ViewColumn> {
    const sessions = this.forProject(projectId);
    let usedPanel = false;
    try {
      for (const { record, terminal } of sessions) {
        if (!isCurrent()) break;
        if (!this.hasUniqueTitle(terminal)) continue;
        const recovered = this.recovered.get(terminal);
        if (recovered?.restoreName && terminal.name !== record.name) {
          usedPanel ||= !this.editorGroup(terminal);
          terminal.show(true);
          if (await this.waitFor(terminal, () => vscode.window.activeTerminal === terminal, 'recover the session')) {
            await vscode.commands.executeCommand('workbench.action.terminal.renameWithArg', { name: record.name });
            await this.waitFor(terminal, () => terminal.name === record.name, 'restore the terminal name', true);
          }
        }
        if (recovered) recovered.restoreName = false;
        if (!isCurrent()) break;
        if (!vscode.window.terminals.includes(terminal)) continue;
        if (!this.editorGroup(terminal)) {
          // Older versions parked inactive shells in the panel. Move them only
          // on their first visit and keep the resulting editor tabs in place.
          usedPanel = true;
          await this.moveFromPanel(terminal);
        }
        const source = this.editorGroup(terminal);
        if (source && source.viewColumn !== destination) {
          if (this.isStandalone({ record, terminal }, source)) {
            await this.moveLegacyWindow(terminal, destination);
          } else {
            await focusGroup(source);
            destination = await this.moveEditorTerminal(terminal, destination);
          }
        }
      }
    } finally {
      if (usedPanel) {
        await vscode.commands.executeCommand('workbench.action.closePanel');
      }
    }
    return destination;
  }

  private isStandalone({ record, terminal }: LiveTerminal, group: vscode.TabGroup): boolean {
    // Orcal 0.1.0 used separate windows, which appear after the main editor groups.
    return record.id.startsWith('legacy:') && !terminal.creationOptions.location &&
      group.viewColumn !== vscode.ViewColumn.One && group.tabs.length === 1;
  }

  async open(folder: vscode.WorkspaceFolder, options: { create?: boolean; sessionId?: string } = {}): Promise<void> {
    if (!vscode.workspace.isTrusted) {
      void vscode.window.showWarningMessage('Trust this workspace before opening a project terminal.');
      return;
    }
    if (!options.create) {
      if (this.focus(folder.uri.toString(), options.sessionId)) return;
      const matching = this.forProject(folder.uri.toString()).some(({ record }) => !options.sessionId || record.id === options.sessionId);
      if (matching) throw new Error('The terminal has a duplicate title. Rename one of the matching tabs in VS Code first.');
      if (options.sessionId) throw new Error('This terminal is no longer available. Use New Terminal to start another shell.');
    }

    const stat = await vscode.workspace.fs.stat(folder.uri);
    if (!(stat.type & vscode.FileType.Directory) || !vscode.workspace.workspaceFolders?.some(({ uri }) => uri.toString() === folder.uri.toString())) {
      throw new Error('The project folder is no longer in this workspace.');
    }

    const project = projectKey(folder.uri.toString());
    const prefix = `${folder.name} · Orcal`;
    const usedNames = new Set([...this.records.map(({ name }) => name), ...vscode.window.terminals.map(({ name }) => name)]);
    let number = 1;
    while (usedNames.has(`${prefix} ${number}`)) {
      number++;
    }
    const color = this.nextColor(project);
    const record = { id: randomUUID(), project, name: `${prefix} ${number}`, color };
    await this.saveRecords([record]);
    const terminal = vscode.window.createTerminal({
      name: record.name,
      cwd: folder.uri,
      env: { [projectTag]: project, [sessionTag]: record.id },
      color: new vscode.ThemeColor(color),
      location: { viewColumn: vscode.window.tabGroups.activeTabGroup.viewColumn }
    });
    this.rememberFocus(terminal);
    terminal.show();
    await this.waitFor(terminal, () => !!this.editorGroup(terminal), 'open the editor tab');
    await this.track(terminal);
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

  private async moveLegacyWindow(terminal: vscode.Terminal, destination: vscode.ViewColumn): Promise<void> {
    const source = this.editorGroup(terminal)?.viewColumn;
    terminal.show();
    if (await this.waitFor(terminal, () => {
      const active = vscode.window.tabGroups.activeTabGroup;
      return vscode.window.activeTerminal === terminal && active.activeTab?.input instanceof vscode.TabInputTerminal &&
        active.activeTab.label === terminal.name && active.tabs.length === 1;
    }, 'focus the standalone terminal')) {
      await vscode.commands.executeCommand('moveActiveEditor', { to: 'position', by: 'group', value: destination });
      await this.waitFor(terminal, () => this.editorGroup(terminal)?.viewColumn === destination, 'move the standalone terminal');
      const empty = vscode.window.tabGroups.all.find((group) => group.viewColumn === source && !group.tabs.length);
      if (empty) await vscode.window.tabGroups.close(empty);
    }
  }

  private async moveEditorTerminal(terminal: vscode.Terminal, destination: vscode.ViewColumn): Promise<vscode.ViewColumn> {
    terminal.show(true);
    if (await this.waitFor(terminal, () => {
      const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
      return tab?.input instanceof vscode.TabInputTerminal && tab.label === terminal.name &&
        vscode.window.activeTerminal === terminal;
    }, 'focus the terminal tab')) {
      await vscode.commands.executeCommand('runCommands', {
        commands: [
          { command: 'moveActiveEditor', args: { to: 'position', by: 'group', value: destination } },
          'workbench.action.toggleMaximizeEditorGroup'
        ]
      });
      return vscode.window.tabGroups.activeTabGroup.viewColumn;
    }
    return destination;
  }

  private waitFor(terminal: vscode.Terminal, condition: () => boolean, action: string, watchName = false): Promise<boolean> {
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
        vscode.window.tabGroups.onDidChangeTabGroups(check), vscode.window.onDidCloseTerminal(check)];
      const timeout = setTimeout(() => {
        cleanup();
        reject(new Error(`Could not ${action} for ${terminal.name}.`));
      }, 2500);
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
    // A title can also belong to an unrelated terminal. track() may recover
    // an untagged terminal via its saved process ID, but never by title alone.
    return undefined;
  }

  private async saveRecords(records: TerminalRecord[]): Promise<void> {
    const known = new Map(this.records.map((record) => [record.id, record]));
    let changed = false;
    for (const record of records) {
      const previous = known.get(record.id);
      if (!previous || (record.pid && record.pid !== previous.pid) || previous.name !== record.name ||
        previous.originalName !== record.originalName || previous.color !== record.color) {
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
