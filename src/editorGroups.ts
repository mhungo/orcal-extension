import * as vscode from 'vscode';
import { projectKey } from './terminals';

const maximize = 'workbench.action.toggleMaximizeEditorGroup';
const focusByColumn = [
  'First', 'Second', 'Third', 'Fourth', 'Fifth', 'Sixth', 'Seventh', 'Eighth'
].map((ordinal) => `workbench.action.focus${ordinal}EditorGroup`);
const focusLast = 'workbench.action.focusLastEditorGroup';
const focusPrevious = 'workbench.action.focusPreviousGroup';

export class ProjectEditorGroups {
  // VS Code remembers populated groups across reload. These hints cover empty
  // groups and files moved into a group while it is active.
  private readonly columns = new Map<string, vscode.ViewColumn>();
  private needsMaximize = false;

  constructor(
    private readonly tabProjects: () => (tab: vscode.Tab) => string | undefined,
    private readonly findOwner: (uri: vscode.Uri) => vscode.WorkspaceFolder | undefined = (uri) =>
      vscode.workspace.getWorkspaceFolder(uri)
  ) {}

  async focus(group: vscode.TabGroup): Promise<void> {
    if (!group.isActive) {
      if (vscode.window.tabGroups.all.length > 1) this.needsMaximize = true;
      const column = group.viewColumn;
      await this.run(this.focusCommands(group));
      await this.waitForTabGroups(() =>
        vscode.window.tabGroups.activeTabGroup.viewColumn === column ||
        !vscode.window.tabGroups.all.some((candidate) => candidate.viewColumn === column)
      );
    }
  }

  async moveActiveTo(destination: vscode.TabGroup): Promise<void> {
    const column = destination.viewColumn;
    await this.run([
      { command: 'moveActiveEditor', args: { to: 'position', by: 'group', value: column } },
      maximize
    ]);
    await this.waitForTabGroups(() =>
      vscode.window.tabGroups.activeTabGroup.viewColumn === column ||
      !vscode.window.tabGroups.all.some((candidate) => candidate.viewColumn === column)
    );
    this.needsMaximize = false;
  }

  async finishTerminalRestore(group: vscode.TabGroup): Promise<void> {
    const other = vscode.window.tabGroups.all.find((candidate) => candidate !== group);
    if (!other || !vscode.window.tabGroups.all.includes(group)) return;
    const column = group.viewColumn;
    // Focusing a different group leaves VS Code's maximized mode. Switch
    // back and maximize in the same workbench command.
    await this.run([
      ...(group.isActive ? this.focusCommands(other) : []),
      ...this.focusCommands(group),
      maximize
    ]);
    await this.waitForTabGroups(() =>
      vscode.window.tabGroups.activeTabGroup.viewColumn === column ||
      !vscode.window.tabGroups.all.some((candidate) => candidate.viewColumn === column)
    );
    this.needsMaximize = false;
  }

  async ensureVerticalMaximized(group: vscode.TabGroup): Promise<void> {
    const all = vscode.window.tabGroups.all;
    if (all.length < 2) return;
    const target = all.find((candidate) => candidate.viewColumn === group.viewColumn) ?? vscode.window.tabGroups.activeTabGroup;
    const column = target.viewColumn;
    // Convert any previously saved horizontal groups to a vertical stack
    // (which also resets maximized state) before focusing and maximizing
    // the target group in the same workbench command.
    await this.run([
      { command: 'vscode.setEditorLayout', args: { orientation: 1, groups: all.map(() => ({})) } },
      ...this.focusCommands(target),
      maximize
    ]);
    await this.waitForTabGroups(() =>
      vscode.window.tabGroups.activeTabGroup.viewColumn === column ||
      !vscode.window.tabGroups.all.some((candidate) => candidate.viewColumn === column)
    );
    this.needsMaximize = false;
  }

  async orderTerminalTabs(): Promise<void> {
    const group = vscode.window.tabGroups.activeTabGroup;
    const active = group.activeTab;
    const tabs = [...group.tabs];
    if (!active || tabs.length < 2 || !tabs.some((tab) => !tab.isPinned && tab.input instanceof vscode.TabInputTerminal)) return;

    const projectForTab = this.tabProjects();
    const isTerminal = (tab: vscode.Tab) => !tab.isPinned && !!projectForTab(tab);
    const pinned = tabs.filter((tab) => tab.isPinned).length;
    const terminals = tabs.filter(isTerminal);
    if (!terminals.length || terminals.every((tab, index) => tabs[pinned + index] === tab)) return;

    const openAt = (index: number) => ({ command: 'workbench.action.openEditorAtIndex', args: [index] });
    const moveTo = (index: number) => ({ command: 'moveActiveEditor', args: { to: 'position', by: 'tab', value: index + 1 } });
    const ordered = [...tabs.slice(0, pinned), ...terminals, ...tabs.slice(pinned).filter((tab) => !isTerminal(tab))];
    const otherTabs = tabs.filter((tab) => tab !== active);
    if (ordered.filter((tab) => tab !== active).every((tab, index) => tab === otherTabs[index])) {
      // A new file or terminal is usually the only tab out of place.
      await this.run([moveTo(ordered.indexOf(active))]);
      return;
    }

    const commands = [];
    let selected = active;
    for (const [index, tab] of terminals.entries()) {
      const from = tabs.indexOf(tab);
      const to = pinned + index;
      if (from === to) continue;
      if (tab !== selected) commands.push(openAt(from));
      commands.push(moveTo(to));
      tabs.splice(from, 1);
      tabs.splice(to, 0, tab);
      selected = tab;
    }
    if (selected !== active) commands.push(openAt(ordered.indexOf(active)));
    // Batch the repair of older layouts and return to the original active tab.
    await this.run(commands);
  }

  async show(projectId: string, openedFile?: vscode.TextEditor) {
    const key = projectKey(projectId);
    const { all, activeTabGroup: source } = vscode.window.tabGroups;
    const groups = [...all].sort((a, b) => a.viewColumn - b.viewColumn);
    const terminalProject = this.tabProjects();
    const terminalGroups = groups.map((group) => {
      for (const tab of group.tabs) {
        const owner = terminalProject(tab);
        if (owner) return owner;
      }
      return undefined;
    });
    const owners = new Map(groups.map((group, index) => [group, terminalGroups[index] ?? this.fileOwner(group)]));
    const hinted = groups.find((group) => group.viewColumn === this.columns.get(key));
    const target = groups.find((_, index) => terminalGroups[index] === key)
      ?? (hinted && (owners.get(hinted) === key || !owners.get(hinted)) ? hinted : undefined)
      ?? groups.find((group) => owners.get(group) === key)
      ?? groups.find((group) => !group.tabs.length && ![...this.columns.values()].includes(group.viewColumn))
      ?? (groups.length === 1 && !owners.get(source) && this.columns.size === 0 ? source : undefined);

    let created: vscode.TabGroup | undefined;
    if (openedFile && target !== source) {
      // An Explorer click opens in the current group. Move its actual editor,
      // preserving the existing tab and any unsaved changes.
      if (!target) {
        created = await this.createGroup(groups);
      }
      const destinationGroup = target ?? created!;
      const destination = destinationGroup.viewColumn;
      const currentSource = vscode.window.tabGroups.all.find((group) => group.viewColumn === source.viewColumn);
      const name = openedFile.document.uri.toString();
      const input = currentSource?.activeTab?.input;
      if (currentSource && input instanceof vscode.TabInputText && input.uri.toString() === name) {
        const commands = currentSource.isActive ? [] : this.focusCommands(currentSource);
        await this.run([...commands, { command: 'moveActiveEditor', args: { to: 'position', by: 'group', value: destination } }, maximize]);
        await this.waitForTabGroups(() =>
          vscode.window.tabGroups.activeTabGroup.viewColumn === destination
        );
        this.needsMaximize = false;
      } else {
        const commands = destinationGroup.isActive ? [] : this.focusCommands(destinationGroup);
        await this.run([...commands, maximize]);
        await this.waitForTabGroups(() =>
          vscode.window.tabGroups.activeTabGroup.viewColumn === destination ||
          !vscode.window.tabGroups.all.some((candidate) => candidate.viewColumn === destination)
        );
        this.needsMaximize = false;
      }
    } else if (!target) {
      created = await this.createGroup(groups, true);
    } else if (target !== source) {
      // Execute both commands inside the workbench. Activating a hidden group
      // restores the grid first, then the second command maximizes the new group.
      const targetColumn = target.viewColumn;
      await this.run([...this.focusCommands(target), maximize]);
      await this.waitForTabGroups(() =>
        vscode.window.tabGroups.activeTabGroup.viewColumn === targetColumn ||
        !vscode.window.tabGroups.all.some((candidate) => candidate.viewColumn === targetColumn)
      );
      this.needsMaximize = false;
    } else if (this.needsMaximize && groups.length > 1) {
      await this.run([maximize]);
      this.needsMaximize = false;
    }

    const wantedColumn = (target ?? created)?.viewColumn;
    const group = (wantedColumn !== undefined
      ? vscode.window.tabGroups.all.find((candidate) => candidate.viewColumn === wantedColumn)
      : undefined) ?? vscode.window.tabGroups.activeTabGroup;
    const column = group.viewColumn;
    for (const [id, previousColumn] of this.columns) {
      if (id !== key && previousColumn === column) this.columns.delete(id);
    }
    this.columns.set(key, column);
    return { group, changed: target !== source };
  }

  private fileOwner(group: vscode.TabGroup): string | undefined {
    const entries = new Map<string, number>();
    for (const { input } of group.tabs) {
      if (!(input instanceof vscode.TabInputText)) continue;
      const folder = this.findOwner(input.uri);
      if (!folder) continue;
      const key = projectKey(folder.uri.toString());
      entries.set(key, (entries.get(key) ?? 0) + 1);
    }
    return [...entries].sort((a, b) => b[1] - a[1])[0]?.[0];
  }

  private async createGroup(groups: vscode.TabGroup[], fullSize = false): Promise<vscode.TabGroup> {
    const existingColumns = new Set(groups.map((group) => group.viewColumn));
    const last = groups.at(-1)!;
    // Stack project groups vertically so the editor grid keeps a single-column
    // minimum width and never squeezes the primary or secondary sidebars.
    await this.run([
      ...(last.isActive ? [] : [focusLast]),
      'workbench.action.newGroupBelow',
      ...(fullSize ? [maximize] : [])
    ]);
    this.needsMaximize = !fullSize;
    await this.waitForTabGroups(() =>
      vscode.window.tabGroups.all.some((group) => !existingColumns.has(group.viewColumn)) &&
      !existingColumns.has(vscode.window.tabGroups.activeTabGroup.viewColumn)
    );
    return vscode.window.tabGroups.all.find((group) => !existingColumns.has(group.viewColumn))
      ?? vscode.window.tabGroups.activeTabGroup;
  }

  private waitForTabGroups(predicate: () => boolean, timeoutMs = 400): Promise<boolean> {
    if (predicate()) return Promise.resolve(true);
    return new Promise((resolve) => {
      const cleanup = () => {
        groupsListener.dispose();
        tabsListener.dispose();
        clearTimeout(timer);
      };
      const check = () => {
        if (!predicate()) return;
        cleanup();
        resolve(true);
      };
      const groupsListener = vscode.window.tabGroups.onDidChangeTabGroups(check);
      const tabsListener = vscode.window.tabGroups.onDidChangeTabs(check);
      const timer = setTimeout(() => {
        cleanup();
        resolve(predicate());
      }, timeoutMs);
    });
  }

  private focusCommands(target: vscode.TabGroup): string[] {
    const column = target.viewColumn;
    const command = focusByColumn[column - 1];
    if (command) return [command];
    const last = Math.max(...vscode.window.tabGroups.all.map((group) => group.viewColumn));
    return [focusLast, ...Array.from({ length: last - column }, () => focusPrevious)];
  }

  private async run(commands: Array<string | { command: string; args: object }>): Promise<void> {
    await vscode.commands.executeCommand('runCommands', { commands });
  }
}
