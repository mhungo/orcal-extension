import * as vscode from 'vscode';
import { posix, relative, sep } from 'node:path';
import {
  chooseIsolatedOpenOptions,
  evaluatePendingOrcalFocus,
  findOwningProjectUri,
  insertRegisteredProject,
  isFolderInWorkspace,
  mergeRegisteredProjects,
  normalizeIsolationMode,
  removeRegisteredProject,
  type PendingOrcalFocus,
  type ProjectIsolationMode,
  type RegisteredProject
} from './projectRegistry';

const activeProjectKey = 'orcal.activeProject';
const globalProjectsKey = 'orcal.globalProjects';
const isolationModeKey = 'orcal.isolationMode';
const pendingOrcalFocusKey = 'orcal.pendingFocusOnOpen';
const hiddenProjectsKey = 'orcal.hiddenProjects';
const removedProjectsKey = 'orcal.removedProjects';
const recentProjectsKey = 'orcal.recentProjects';
const pinnedProjectsKey = 'orcal.pinnedProjects';
const compactProjectsKey = 'orcal.compactProjects';
const projectColorsKey = 'orcal.projectColors';
const fileKey = (id: string) => `orcal.lastFile:${id}`;
const ignoredScanDirs = new Set([
  'node_modules', 'dist', 'build', 'out', 'target', 'vendor', 'venv',
  '__pycache__', 'pods', 'coverage', 'tmp', 'temp'
]);
const projectMarkers = new Map<string, string>([
  ['.git', 'Git'],
  ['package.json', 'package.json'],
  ['pyproject.toml', 'pyproject.toml'],
  ['Cargo.toml', 'Cargo.toml'],
  ['go.mod', 'go.mod'],
  ['pom.xml', 'pom.xml'],
  ['build.gradle', 'build.gradle'],
  ['build.gradle.kts', 'build.gradle.kts'],
  ['pubspec.yaml', 'pubspec.yaml'],
  ['composer.json', 'composer.json'],
  ['Gemfile', 'Gemfile'],
  ['Makefile', 'Makefile'],
  ['CMakeLists.txt', 'CMakeLists.txt'],
  ['tsconfig.json', 'tsconfig.json']
]);
const byPath = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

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

  constructor(
    private readonly state: vscode.Memento,
    private readonly globalState?: vscode.Memento
  ) {}

  get isolationMode(): ProjectIsolationMode {
    const cfg = vscode.workspace.getConfiguration('orcal.projects');
    const inspected = cfg.inspect<string>('isolationMode');
    const configured =
      inspected?.workspaceFolderValue ??
      inspected?.workspaceValue ??
      inspected?.globalValue;
    if (configured !== undefined) {
      return normalizeIsolationMode(configured);
    }
    return normalizeIsolationMode(this.globalState?.get<string>(isolationModeKey));
  }

  async setIsolationMode(mode: ProjectIsolationMode): Promise<void> {
    await this.globalState?.update(isolationModeKey, mode);
    try {
      await vscode.workspace
        .getConfiguration('orcal.projects')
        .update('isolationMode', mode, vscode.ConfigurationTarget.Global);
    } catch {
      // Fallback to globalState when workbench configuration schema is not yet
      // reloaded after installing a new VSIX or when settings.json is unwritable.
    }
  }

  async syncIsolationModeFromSettings(): Promise<void> {
    const cfg = vscode.workspace.getConfiguration('orcal.projects');
    const inspected = cfg.inspect<string>('isolationMode');
    const configured =
      inspected?.workspaceFolderValue ??
      inspected?.workspaceValue ??
      inspected?.globalValue;
    if (configured !== undefined) {
      await this.globalState?.update(isolationModeKey, normalizeIsolationMode(configured));
    }
  }

  get isSingleFolderMode(): boolean {
    return this.isolationMode === 'singleFolder' && Boolean(this.globalState);
  }

  get isDetachedMode(): boolean {
    return this.isolationMode === 'detached' && Boolean(this.globalState);
  }

  get isIsolatedMode(): boolean {
    return this.isolationMode === 'isolatedWindow' && Boolean(this.globalState);
  }

  get usesGlobalRegistry(): boolean {
    return (
      this.isolationMode === 'singleFolder' ||
      this.isolationMode === 'detached' ||
      this.isolationMode === 'isolatedWindow'
    ) && Boolean(this.globalState);
  }

  private get metaState(): vscode.Memento {
    return this.usesGlobalRegistry && this.globalState ? this.globalState : this.state;
  }

  get currentWindowFolders(): vscode.WorkspaceFolder[] {
    return (vscode.workspace.workspaceFolders ?? []).filter(({ uri }) => uri.scheme === 'file');
  }

  isInCurrentWindow(id: string): boolean {
    return isFolderInWorkspace(id, this.currentWindowFolders.map(({ uri }) => uri.toString()));
  }

  async syncWorkspaceIntoGlobalRegistry(): Promise<void> {
    if (!this.globalState) return;
    const existing = this.globalState.get<RegisteredProject[]>(globalProjectsKey, []);
    const current = this.currentWindowFolders.map((folder) => ({
      uri: folder.uri.toString(),
      name: folder.name
    }));
    const merged = mergeRegisteredProjects(existing, current);
    const changed =
      merged.length !== existing.length ||
      merged.some((item, index) => existing[index]?.uri !== item.uri || existing[index]?.name !== item.name);
    if (changed) {
      await this.globalState.update(globalProjectsKey, merged);
    }
  }

  async registerExternalProject(uri: vscode.Uri, name?: string): Promise<void> {
    if (!this.globalState || uri.scheme !== 'file') return;
    const existing = this.globalState.get<RegisteredProject[]>(globalProjectsKey, []);
    const entry: RegisteredProject = {
      uri: uri.toString(),
      name: name?.trim() || posix.basename(uri.path) || uri.fsPath
    };
    const merged = mergeRegisteredProjects(existing, [entry]);
    if (merged.length !== existing.length) {
      await this.globalState.update(globalProjectsKey, merged);
    }
  }

  get folders(): vscode.WorkspaceFolder[] {
    const current = this.currentWindowFolders;
    if (!this.usesGlobalRegistry || !this.globalState) {
      return current;
    }
    const byId = new Map(current.map((folder) => [folder.uri.toString(), folder]));
    const registered = this.globalState.get<RegisteredProject[]>(globalProjectsKey, []);
    const merged = mergeRegisteredProjects(
      registered,
      current.map((folder) => ({ uri: folder.uri.toString(), name: folder.name }))
    );
    return merged.map((entry, index) => {
      const live = byId.get(entry.uri);
      if (live) return live;
      const uri = vscode.Uri.parse(entry.uri);
      return {
        uri,
        name: entry.name || posix.basename(uri.path) || uri.fsPath,
        index
      };
    });
  }

  get activeId(): string | undefined {
    if ((this.isSingleFolderMode || this.isIsolatedMode) && this.currentWindowFolders.length === 1) {
      return this.currentWindowFolders[0].uri.toString();
    }
    const saved = this.state.get<string>(activeProjectKey);
    return this.find(saved)?.uri.toString() ?? this.visibleFolders[0]?.uri.toString() ?? this.folders[0]?.uri.toString();
  }

  get visibleFolders(): vscode.WorkspaceFolder[] {
    const hidden = this.metaState.get<string[]>(hiddenProjectsKey, []);
    const pinned = new Set(this.metaState.get<string[]>(pinnedProjectsKey, []));
    return this.folders.filter((folder) => !hidden.includes(folder.uri.toString()))
      .sort((left, right) => Number(pinned.has(right.uri.toString())) - Number(pinned.has(left.uri.toString())));
  }

  isPinned(id: string): boolean {
    return this.metaState.get<string[]>(pinnedProjectsKey, []).includes(id);
  }

  get compact(): boolean {
    return this.state.get(compactProjectsKey, false);
  }

  async toggleCompact(): Promise<void> {
    await this.state.update(compactProjectsKey, !this.compact);
  }

  color(id: string): ProjectColor {
    return this.metaState.get<Record<string, ProjectColor>>(projectColorsKey, {})[id] ?? projectColors[0];
  }

  async assignColors(): Promise<void> {
    const saved = this.metaState.get<Record<string, ProjectColor>>(projectColorsKey, {});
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
    if (changed) await this.metaState.update(projectColorsKey, colors);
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
    const saved = this.metaState.get<Record<string, ProjectColor>>(projectColorsKey, {});
    await this.metaState.update(projectColorsKey, { ...saved, [id]: selected.color });
  }

  async togglePin(id: string): Promise<void> {
    const pinned = this.metaState.get<string[]>(pinnedProjectsKey, []);
    await this.metaState.update(pinnedProjectsKey, pinned.includes(id) ? pinned.filter((value) => value !== id) : [...pinned, id]);
  }

  get previous(): vscode.WorkspaceFolder | undefined {
    return this.recentFolders.find(({ uri }) => uri.toString() !== this.activeId);
  }

  get recentFolders(): vscode.WorkspaceFolder[] {
    const accessible = new Map(this.visibleFolders.map((folder) => [folder.uri.toString(), folder]));
    return this.metaState.get<string[]>(recentProjectsKey, []).flatMap((id) => {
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
    const hidden = this.metaState.get<string[]>(hiddenProjectsKey, []);
    return this.folders.filter((folder) => hidden.includes(folder.uri.toString()));
  }

  async setHidden(id: string, hide: boolean): Promise<void> {
    const hidden = new Set(this.metaState.get<string[]>(hiddenProjectsKey, []));
    if (hide) hidden.add(id);
    else hidden.delete(id);
    await this.metaState.update(hiddenProjectsKey, [...hidden]);
  }

  async setActive(id: string): Promise<void> {
    if (this.find(id)) {
      const recent = this.metaState.get<string[]>(recentProjectsKey, []);
      const previous = this.activeId;
      const ordered = [...new Set([id, ...(previous ? [previous] : []), ...recent])].slice(0, 100);
      if (ordered.join('\n') !== recent.join('\n')) await this.metaState.update(recentProjectsKey, ordered);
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

    const useGlobal = this.usesGlobalRegistry;
    const existing = useGlobal ? this.folders : (vscode.workspace.workspaceFolders ?? []);
    const known = new Set(existing.map(({ uri }) => uri.toString()));
    const additions: Array<{ uri: vscode.Uri; name: string }> = [];
    for (const uri of selected) {
      if (uri.scheme === 'file' && !known.has(uri.toString())) {
        known.add(uri.toString());
        additions.push({ uri, name: posix.basename(uri.path) || uri.fsPath });
      }
    }
    if (!additions.length) {
      void vscode.window.showInformationMessage(
        useGlobal
          ? 'The selected folders are already in Orcal Projects.'
          : 'The selected folders are already in this workspace.'
      );
      return;
    }

    if (useGlobal && this.globalState) {
      const current = this.globalState.get<RegisteredProject[]>(globalProjectsKey, []);
      const merged = mergeRegisteredProjects(
        current,
        additions.map((item) => ({ uri: item.uri.toString(), name: item.name }))
      );
      await this.globalState.update(globalProjectsKey, merged);
      await this.assignColors();
      if (this.isSingleFolderMode && this.currentWindowFolders.length === 0) {
        await this.openInSameWindow({ uri: additions[0].uri, name: additions[0].name, index: 0 });
      } else if (this.isIsolatedMode && this.currentWindowFolders.length === 0) {
        await this.openInIsolatedWindow({ uri: additions[0].uri, name: additions[0].name, index: 0 });
      } else if (!this.state.get<string>(activeProjectKey)) {
        await this.setActive(additions[0].uri.toString());
      }
      return;
    }

    await this.updateFolders(existing.length, 0, additions.map(({ uri }) => ({ uri })));
  }

  async scan(rootUri?: vscode.Uri): Promise<void> {
    if (vscode.env.remoteName) {
      void vscode.window.showInformationMessage('Open a local VS Code window to add project folders.');
      return;
    }
    const root = rootUri instanceof vscode.Uri && rootUri.scheme === 'file'
      ? rootUri
      : (await vscode.window.showOpenDialog({
        title: 'Scan Folder for Projects',
        openLabel: 'Scan Folder',
        canSelectFiles: false,
        canSelectFolders: true,
        canSelectMany: false
      }))?.[0];
    if (!root || root.scheme !== 'file') return;

    const discovered: Array<{ uri: vscode.Uri; markers: string[] }> = [];
    const top = await this.inspectDirectory(root);
    for (const dir of top.subdirs) {
      const info = await this.inspectDirectory(dir);
      if (info.markers.length) {
        discovered.push({ uri: dir, markers: info.markers });
        continue;
      }
      const nested: Array<{ uri: vscode.Uri; markers: string[] }> = [];
      for (const child of info.subdirs) {
        const childInfo = await this.inspectDirectory(child);
        if (childInfo.markers.length) nested.push({ uri: child, markers: childInfo.markers });
      }
      if (nested.length) discovered.push(...nested);
      else discovered.push({ uri: dir, markers: [] });
    }

    const useGlobal = this.usesGlobalRegistry;
    const existing = useGlobal ? this.folders : (vscode.workspace.workspaceFolders ?? []);
    const known = new Set(existing.map(({ uri }) => uri.toString()));
    const candidates = discovered
      .filter(({ uri }) => !known.has(uri.toString()))
      .sort((a, b) => byPath.compare(relative(root.fsPath, a.uri.fsPath), relative(root.fsPath, b.uri.fsPath)));
    if (!candidates.length) {
      void vscode.window.showInformationMessage(discovered.length
        ? (useGlobal ? 'All discovered folders are already in Orcal Projects.' : 'All discovered folders are already in this workspace.')
        : 'No project folders were found in the selected folder.');
      return;
    }

    const anyMarkers = candidates.some(({ markers }) => markers.length > 0);
    const picked = await vscode.window.showQuickPick(
      candidates.map(({ uri, markers }) => ({
        label: posix.basename(uri.path),
        description: relative(root.fsPath, uri.fsPath),
        detail: markers.length ? markers.join(' · ') : uri.fsPath,
        picked: anyMarkers ? markers.length > 0 : true,
        uri
      })),
      {
        canPickMany: true,
        matchOnDescription: true,
        title: 'Add Scanned Projects',
        placeHolder: useGlobal
          ? 'Select project folders to add to Orcal Projects'
          : 'Select project folders to add to this workspace'
      }
    );
    if (!picked?.length) return;

    const current = useGlobal ? this.folders : (vscode.workspace.workspaceFolders ?? []);
    const currentKnown = new Set(current.map(({ uri }) => uri.toString()));
    const additions = picked
      .filter(({ uri }) => uri.scheme === 'file' && !currentKnown.has(uri.toString()) && currentKnown.add(uri.toString()))
      .map(({ uri }) => ({ uri, name: posix.basename(uri.path) || uri.fsPath }));
    if (!additions.length) return;

    if (useGlobal && this.globalState) {
      const stored = this.globalState.get<RegisteredProject[]>(globalProjectsKey, []);
      const merged = mergeRegisteredProjects(
        stored,
        additions.map((item) => ({ uri: item.uri.toString(), name: item.name }))
      );
      await this.globalState.update(globalProjectsKey, merged);
      await this.assignColors();
      if (this.isSingleFolderMode && this.currentWindowFolders.length === 0) {
        await this.openInSameWindow({ uri: additions[0].uri, name: additions[0].name, index: 0 });
      } else if (this.isIsolatedMode && this.currentWindowFolders.length === 0) {
        await this.openInIsolatedWindow({ uri: additions[0].uri, name: additions[0].name, index: 0 });
      } else if (!this.state.get<string>(activeProjectKey)) {
        await this.setActive(additions[0].uri.toString());
      }
      return;
    }

    await this.updateFolders(current.length, 0, additions.map(({ uri }) => ({ uri })));
  }

  private async markPendingOrcalFocus(uri: vscode.Uri): Promise<void> {
    await this.globalState?.update(pendingOrcalFocusKey, {
      uri: uri.toString(),
      expiresAt: Date.now() + 30_000
    } satisfies PendingOrcalFocus);
  }

  async consumePendingOrcalFocus(): Promise<boolean> {
    const pending = this.globalState?.get<PendingOrcalFocus>(pendingOrcalFocusKey);
    const { shouldFocus, shouldClear } = evaluatePendingOrcalFocus(
      pending,
      this.currentWindowFolders.map(({ uri }) => uri.toString()),
      Date.now()
    );
    if (shouldClear) {
      await this.globalState?.update(pendingOrcalFocusKey, undefined);
    }
    return shouldFocus;
  }

  async openInSameWindow(folder: vscode.WorkspaceFolder): Promise<void> {
    if (vscode.env.remoteName) {
      void vscode.window.showInformationMessage('Open a local VS Code window to switch project folders.');
      return;
    }
    await this.registerExternalProject(folder.uri, folder.name);
    await this.markPendingOrcalFocus(folder.uri);
    await vscode.commands.executeCommand('vscode.openFolder', folder.uri, { forceNewWindow: false });
  }

  async openInIsolatedWindow(folder: vscode.WorkspaceFolder): Promise<void> {
    if (vscode.env.remoteName) {
      void vscode.window.showInformationMessage('Open a local VS Code window to open a project in an isolated window.');
      return;
    }
    await this.registerExternalProject(folder.uri, folder.name);
    const { forceNewWindow } = chooseIsolatedOpenOptions(
      this.currentWindowFolders.map(({ uri }) => uri.toString())
    );
    await this.markPendingOrcalFocus(folder.uri);
    await vscode.commands.executeCommand('vscode.openFolder', folder.uri, { forceNewWindow });
  }

  async openWorkspace(targetUri?: vscode.Uri): Promise<void> {
    if (vscode.env.remoteName) {
      void vscode.window.showInformationMessage('Open a local VS Code window to open a workspace file.');
      return;
    }
    const uri = targetUri instanceof vscode.Uri
      ? targetUri
      : (await vscode.window.showOpenDialog({
        title: 'Open Project Workspace',
        openLabel: 'Open Workspace',
        canSelectFiles: true,
        canSelectFolders: false,
        canSelectMany: false,
        filters: { 'VS Code Workspace': ['code-workspace'] }
      }))?.[0];
    if (!uri) return;
    if (uri.scheme !== 'file' || !uri.path.toLowerCase().endsWith('.code-workspace')) {
      throw new Error('Select a .code-workspace file.');
    }
    const stat = await vscode.workspace.fs.stat(uri).then((value) => value, () => undefined);
    if (!stat || !(stat.type & vscode.FileType.File)) {
      throw new Error('The workspace file could not be found.');
    }
    await vscode.commands.executeCommand('vscode.openFolder', uri, { forceNewWindow: false });
  }

  private async inspectDirectory(dir: vscode.Uri): Promise<{ markers: string[]; subdirs: vscode.Uri[] }> {
    let entries: [string, vscode.FileType][];
    try {
      entries = await vscode.workspace.fs.readDirectory(dir);
    } catch {
      return { markers: [], subdirs: [] };
    }
    const markers: string[] = [];
    const subdirs: vscode.Uri[] = [];
    for (const [name, type] of entries) {
      const marker = projectMarkers.get(name);
      if (marker) {
        markers.push(marker);
      } else if (!(type & vscode.FileType.Directory) && /\.(?:sln|csproj)$/i.test(name)) {
        markers.push(name);
      }
      if ((type & vscode.FileType.Directory) && !name.startsWith('.') && !ignoredScanDirs.has(name.toLowerCase())) {
        subdirs.push(vscode.Uri.joinPath(dir, name));
      }
    }
    return { markers, subdirs };
  }

  async remove(folder: vscode.WorkspaceFolder): Promise<void> {
    const current = this.find(folder.uri.toString());
    if (!current) return;
    const id = current.uri.toString();
    const previous = this.metaState.get<RemovedProject[]>(removedProjectsKey, []);
    await this.metaState.update(removedProjectsKey, [
      ...previous.filter((entry) => entry.id !== id), { id, name: current.name, index: current.index }
    ]);
    if (this.usesGlobalRegistry && this.globalState) {
      const registered = this.globalState.get<RegisteredProject[]>(globalProjectsKey, []);
      const { next } = removeRegisteredProject(registered, id);
      await this.globalState.update(globalProjectsKey, next);
      return;
    }
    try {
      await this.updateFolders(current.index, 1, []);
    } catch (error) {
      await this.metaState.update(removedProjectsKey, previous);
      throw error;
    }
  }

  async restoreRemoved(id?: string): Promise<boolean> {
    const removed = this.metaState.get<RemovedProject[]>(removedProjectsKey, []);
    const entry = id ? removed.find((item) => item.id === id) : removed.at(-1);
    if (!entry) return false;
    if (!this.find(entry.id)) {
      const uri = vscode.Uri.parse(entry.id);
      const stat = await vscode.workspace.fs.stat(uri).then((value) => value, () => undefined);
      if (!stat || !(stat.type & vscode.FileType.Directory)) {
        throw new Error(`The project folder no longer exists at ${uri.fsPath}.`);
      }
      if (this.usesGlobalRegistry && this.globalState) {
        const registered = this.globalState.get<RegisteredProject[]>(globalProjectsKey, []);
        const next = insertRegisteredProject(
          registered,
          { uri: entry.id, name: entry.name },
          entry.index
        );
        await this.globalState.update(globalProjectsKey, next);
      } else {
        const index = Math.min(entry.index, vscode.workspace.workspaceFolders?.length ?? 0);
        await this.updateFolders(index, 0, [{ uri, name: entry.name }]);
      }
    }
    await this.setHidden(entry.id, false);
    await this.metaState.update(removedProjectsKey, removed.filter((item) => item.id !== entry.id));
    return true;
  }

  ownerOf(uri: vscode.Uri | undefined): vscode.WorkspaceFolder | undefined {
    if (!uri || uri.scheme !== 'file') {
      return undefined;
    }
    const ownerUri = findOwningProjectUri(
      uri.fsPath,
      this.folders.map((folder) => ({ uri: folder.uri.toString(), fsPath: folder.uri.fsPath }))
    );
    return ownerUri ? this.find(ownerUri) : undefined;
  }

  async remember(editor: vscode.TextEditor | undefined): Promise<vscode.WorkspaceFolder | undefined> {
    if (!editor || editor.document.uri.scheme !== 'file') {
      return;
    }

    const folder = this.ownerOf(editor.document.uri);
    if (!folder) {
      return;
    }

    const id = folder.uri.toString();
    await this.setState(fileKey(id), editor.document.uri.toString());
    return folder;
  }

  async revealLastOpenFile(id: string, group: vscode.TabGroup, preserveFocus = false): Promise<void> {
    const last = this.state.get<string>(fileKey(id));
    const tab = last && group.tabs.find(({ input }) => input instanceof vscode.TabInputText && input.uri.toString() === last);
    if (!tab || !(tab.input instanceof vscode.TabInputText) || !group.isActive ||
      this.ownerOf(tab.input.uri)?.uri.toString() !== id) return;
    await vscode.commands.executeCommand('vscode.open', tab.input.uri, {
      viewColumn: group.viewColumn,
      preserveFocus,
      preview: tab.isPreview
    });
  }

  async revealInExplorer(folder: vscode.WorkspaceFolder): Promise<void> {
    if (!this.find(folder.uri.toString())) {
      return;
    }
    if (!this.isInCurrentWindow(folder.uri.toString())) {
      await vscode.commands.executeCommand('revealFileInOS', folder.uri);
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
