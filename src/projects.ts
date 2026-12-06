import * as vscode from 'vscode';
import { sep } from 'node:path';

const activeProjectKey = 'orcal.activeProject';
const hiddenProjectsKey = 'orcal.hiddenProjects';
const removedProjectsKey = 'orcal.removedProjects';
const recentProjectsKey = 'orcal.recentProjects';
const pinnedProjectsKey = 'orcal.pinnedProjects';
const compactProjectsKey = 'orcal.compactProjects';
const projectColorsKey = 'orcal.projectColors';
const fileKey = (id: string) => `orcal.lastFile:${id}`;

export const projectColors = [
  'Sky', 'Violet', 'Mint', 'Amber', 'Rose', 'Indigo',
  'Teal', 'Copper', 'Lime', 'Orchid', 'Coral', 'Slate'
] as const;
type ProjectColor = typeof projectColors[number];
export const projectColorToken = (color: ProjectColor) => `orcal.project${color}`;

interface RemovedProject {
  id: string;
  name: string;
  index: number;
}

export class Projects {
  private changingFolders = false;

  constructor(private readonly state: vscode.Memento) {}

  get folders(): vscode.WorkspaceFolder[] {
    return (vscode.workspace.workspaceFolders ?? []).filter(({ uri }) => uri.scheme === 'file');
  }

  get activeId(): string | undefined {
    const saved = this.state.get<string>(activeProjectKey);
    return this.find(saved)?.uri.toString() ?? this.visibleFolders[0]?.uri.toString() ?? this.folders[0]?.uri.toString();
  }

  get visibleFolders(): vscode.WorkspaceFolder[] {
    const hidden = this.state.get<string[]>(hiddenProjectsKey, []);
    const pinned = new Set(this.state.get<string[]>(pinnedProjectsKey, []));
    return this.folders.filter((folder) => !hidden.includes(folder.uri.toString()))
      .sort((left, right) => Number(pinned.has(right.uri.toString())) - Number(pinned.has(left.uri.toString())));
  }

  isPinned(id: string): boolean {
    return this.state.get<string[]>(pinnedProjectsKey, []).includes(id);
  }

  get compact(): boolean {
    return this.state.get(compactProjectsKey, false);
  }

  async toggleCompact(): Promise<void> {
    await this.state.update(compactProjectsKey, !this.compact);
  }

  color(id: string): ProjectColor {
    return this.state.get<Record<string, ProjectColor>>(projectColorsKey, {})[id] ?? projectColors[0];
  }

  async assignColors(): Promise<void> {
    const saved = this.state.get<Record<string, ProjectColor>>(projectColorsKey, {});
    const colors = { ...saved };
    const ids = this.folders.map(({ uri }) => uri.toString());
    const usage = new Map<ProjectColor, number>(projectColors.map((color) => [color, 0]));
    for (const id of ids) {
      const color = colors[id];
      if (usage.has(color)) usage.set(color, (usage.get(color) ?? 0) + 1);
    }
    let changed = false;
    for (const id of ids) {
      if (usage.has(colors[id])) continue;
      const color = projectColors.reduce((least, next) => usage.get(next)! < usage.get(least)! ? next : least);
      colors[id] = color;
      usage.set(color, usage.get(color)! + 1);
      changed = true;
    }
    if (changed) await this.state.update(projectColorsKey, colors);
  }

  async chooseColor(folder: vscode.WorkspaceFolder): Promise<void> {
    const id = folder.uri.toString();
    const all = projectColors.map((color) => {
      const users = this.folders.filter((other) => other.uri.toString() !== id &&
        this.color(other.uri.toString()) === color).map(({ name }) => name);
      return {
        label: color,
        description: this.color(id) === color ? 'Current' : users.join(', '),
        iconPath: new vscode.ThemeIcon('circle-filled', new vscode.ThemeColor(projectColorToken(color))),
        color, used: users.length > 0
      };
    });
    const palette = all.some(({ color, used }) => !used && color !== this.color(id))
      ? all.filter(({ color, used }) => !used || color === this.color(id))
      : all;
    const selected = await vscode.window.showQuickPick(palette, { title: `Project Color · ${folder.name}` });
    if (!selected || !this.find(id)) return;
    const saved = this.state.get<Record<string, ProjectColor>>(projectColorsKey, {});
    await this.state.update(projectColorsKey, { ...saved, [id]: selected.color });
  }

  async togglePin(id: string): Promise<void> {
    const pinned = this.state.get<string[]>(pinnedProjectsKey, []);
    await this.state.update(pinnedProjectsKey, pinned.includes(id) ? pinned.filter((value) => value !== id) : [...pinned, id]);
  }

  get previous(): vscode.WorkspaceFolder | undefined {
    return this.recentFolders.find(({ uri }) => uri.toString() !== this.activeId);
  }

  get recentFolders(): vscode.WorkspaceFolder[] {
    const accessible = new Map(this.visibleFolders.map((folder) => [folder.uri.toString(), folder]));
    return this.state.get<string[]>(recentProjectsKey, []).flatMap((id) => {
      const folder = accessible.get(id);
      return folder ? [folder] : [];
    });
  }

  disambiguation(folder: vscode.WorkspaceFolder, visibleFolders: readonly vscode.WorkspaceFolder[]): string | undefined {
    const namesakes = visibleFolders.filter((other) => other.name.toLowerCase() === folder.name.toLowerCase() &&
      other.uri.toString() !== folder.uri.toString());
    if (!namesakes.length) return;
    const parts = folder.uri.fsPath.split(sep);
    for (let count = 2; count <= parts.length; count++) {
      const end = parts.slice(-count).join(sep);
      if (namesakes.every((other) => other.uri.fsPath.split(sep).slice(-count).join(sep) !== end)) return end;
    }
    return folder.uri.fsPath;
  }

  get hiddenFolders(): vscode.WorkspaceFolder[] {
    const hidden = this.state.get<string[]>(hiddenProjectsKey, []);
    return this.folders.filter((folder) => hidden.includes(folder.uri.toString()));
  }

  async setHidden(id: string, hide: boolean): Promise<void> {
    const hidden = new Set(this.state.get<string[]>(hiddenProjectsKey, []));
    if (hide) hidden.add(id);
    else hidden.delete(id);
    await this.state.update(hiddenProjectsKey, [...hidden]);
  }

  async setActive(id: string): Promise<void> {
    if (this.find(id)) {
      const recent = this.state.get<string[]>(recentProjectsKey, []);
      const previous = this.activeId;
      const ordered = [...new Set([id, ...(previous ? [previous] : []), ...recent])].slice(0, 100);
      if (ordered.join('\n') !== recent.join('\n')) await this.state.update(recentProjectsKey, ordered);
      await this.setState(activeProjectKey, id);
    }
  }

  find(id?: string): vscode.WorkspaceFolder | undefined {
    return this.folders.find(({ uri }) => uri.toString() === id);
  }

  async pick(placeholder: string): Promise<vscode.WorkspaceFolder | undefined> {
    const folders = this.visibleFolders;
    if (!folders.length) {
      void vscode.window.showInformationMessage(this.hiddenFolders.length
        ? 'Use Orcal: Show Hidden Projects to restore projects to the list.'
        : 'Add a project folder to get started.');
      return;
    }

    const pick = await vscode.window.showQuickPick(folders.map((folder) => ({
      label: folder.name,
      description: folder.uri.fsPath,
      folder
    })), { placeHolder: placeholder, matchOnDescription: true });
    return pick?.folder;
  }

  async add(): Promise<void> {
    if (vscode.env.remoteName) {
      void vscode.window.showInformationMessage('Open a local VS Code window to add project folders.');
      return;
    }
    const selected = await vscode.window.showOpenDialog({
      title: 'Add Project Folders',
      openLabel: 'Add to Workspace',
      canSelectFiles: false,
      canSelectFolders: true,
      canSelectMany: true
    });
    if (!selected?.length) {
      return;
    }

    const existing = vscode.workspace.workspaceFolders ?? [];
    const known = new Set(existing.map(({ uri }) => uri.toString()));
    const additions = [];
    for (const uri of selected) {
      if (uri.scheme === 'file' && !known.has(uri.toString())) {
        known.add(uri.toString());
        additions.push({ uri });
      }
    }
    if (additions.length) {
      await this.updateFolders(existing.length, 0, additions);
    } else {
      void vscode.window.showInformationMessage('The selected folders are already in this workspace.');
    }
  }

  async remove(folder: vscode.WorkspaceFolder): Promise<void> {
    const current = this.find(folder.uri.toString());
    if (!current) return;
    const id = current.uri.toString();
    const previous = this.state.get<RemovedProject[]>(removedProjectsKey, []);
    await this.state.update(removedProjectsKey, [
      ...previous.filter((entry) => entry.id !== id), { id, name: current.name, index: current.index }
    ]);
    try {
      await this.updateFolders(current.index, 1, []);
    } catch (error) {
      await this.state.update(removedProjectsKey, previous);
      throw error;
    }
  }

  async restoreRemoved(id?: string): Promise<boolean> {
    const removed = this.state.get<RemovedProject[]>(removedProjectsKey, []);
    const entry = id ? removed.find((item) => item.id === id) : removed.at(-1);
    if (!entry) return false;
    if (!this.find(entry.id)) {
      const uri = vscode.Uri.parse(entry.id);
      const stat = await vscode.workspace.fs.stat(uri).then((value) => value, () => undefined);
      if (!stat || !(stat.type & vscode.FileType.Directory)) {
        throw new Error(`The project folder no longer exists at ${uri.fsPath}.`);
      }
      const index = Math.min(entry.index, vscode.workspace.workspaceFolders?.length ?? 0);
      await this.updateFolders(index, 0, [{ uri, name: entry.name }]);
    }
    await this.setHidden(entry.id, false);
    await this.state.update(removedProjectsKey, removed.filter((item) => item.id !== entry.id));
    return true;
  }

  async remember(editor: vscode.TextEditor | undefined): Promise<vscode.WorkspaceFolder | undefined> {
    if (!editor || editor.document.uri.scheme !== 'file') {
      return;
    }

    const folder = vscode.workspace.getWorkspaceFolder(editor.document.uri);
    if (!folder) {
      return;
    }

    const id = folder.uri.toString();
    await this.setState(fileKey(id), editor.document.uri.toString());
    return folder;
  }

  async revealLastFile(id: string, preserveFocus = false): Promise<boolean> {
    const last = this.state.get<string>(fileKey(id));
    if (!last) {
      return false;
    }
    const uri = vscode.Uri.parse(last);
    if (vscode.workspace.getWorkspaceFolder(uri)?.uri.toString() !== id) {
      return false;
    }
    // A file renamed or removed outside VS Code should not block a switch.
    const document = await vscode.workspace.openTextDocument(uri).then((doc) => doc, () => undefined);
    if (!document) {
      return false;
    }
    await vscode.window.showTextDocument(document, {
      viewColumn: vscode.window.tabGroups.activeTabGroup.viewColumn,
      preserveFocus,
      preview: false
    });
    return true;
  }

  async revealInExplorer(folder: vscode.WorkspaceFolder): Promise<void> {
    if (!this.find(folder.uri.toString())) {
      return;
    }
    await vscode.commands.executeCommand('revealInExplorer', folder.uri);
    // A multi-root project is itself an item in the Explorer tree.
    if (this.folders.length > 1) {
      await vscode.commands.executeCommand('list.expand');
    }
  }

  private async setState(key: string, value: string): Promise<void> {
    if (this.state.get(key) !== value) {
      await this.state.update(key, value);
    }
  }

  private async updateFolders(start: number, count: number, additions: { uri: vscode.Uri; name?: string }[]): Promise<void> {
    if (this.changingFolders) {
      throw new Error('VS Code is still updating the workspace folders.');
    }

    this.changingFolders = true;
    const expected = (vscode.workspace.workspaceFolders ?? []).map(({ uri }) => uri.toString());
    expected.splice(start, count, ...additions.map(({ uri }) => uri.toString()));
    const updated = () => {
      const current = vscode.workspace.workspaceFolders ?? [];
      return current.length === expected.length && current.every(({ uri }, index) => uri.toString() === expected[index]);
    };
    try {
      // VS Code rejects overlapping updateWorkspaceFolders calls. Changing the
      // first folder can restart this extension host instead of emitting an event.
      await new Promise<void>((resolve, reject) => {
        const listener = vscode.workspace.onDidChangeWorkspaceFolders(() => {
          if (!updated()) return;
          clearTimeout(timeout);
          listener.dispose();
          resolve();
        });
        const timeout = setTimeout(() => {
          listener.dispose();
          if (updated()) resolve();
          else reject(new Error('VS Code did not apply the workspace folder change.'));
        }, 3000);
        if (!vscode.workspace.updateWorkspaceFolders(start, count, ...additions)) {
          clearTimeout(timeout);
          listener.dispose();
          reject(new Error('VS Code could not update the workspace folders.'));
        }
      });
    } finally {
      this.changingFolders = false;
    }
  }
}
