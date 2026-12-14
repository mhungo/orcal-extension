import { posix } from 'node:path';
import { Minimatch } from 'minimatch';
import * as vscode from 'vscode';

export interface FileEntry {
  root: vscode.Uri;
  uri: vscode.Uri;
  directory: boolean;
}

type Exclude = boolean | { when: string };
interface FileRules {
  include: Minimatch[];
  exclude: Array<{ pattern: Minimatch; enabled: Exclude }>;
}
const viewId = 'orcal.projectFiles';
const introducedKey = 'orcal.projectFilesIntroduced';
const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

function parentUri(uri: vscode.Uri): vscode.Uri {
  return uri.with({ path: posix.dirname(uri.path) });
}

function escapeGlob(text: string): string {
  return text.replace(/[\[\]*?{}]/g, (character) => `[${character}]`);
}

function entryId(root: vscode.Uri, uri: vscode.Uri): string {
  return `${root.toString()}|${uri.toString()}`;
}

export class ProjectFiles implements
  vscode.TreeDataProvider<FileEntry>,
  vscode.TreeDragAndDropController<FileEntry>,
  vscode.Disposable {
  readonly dragMimeTypes = ['text/uri-list'];
  readonly dropMimeTypes: readonly string[] = [];
  private readonly changed = new vscode.EventEmitter<FileEntry[] | undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  private readonly expanded = new Set<string>();
  private readonly tree = vscode.window.createTreeView(viewId, {
    treeDataProvider: this,
    dragAndDropController: this,
    canSelectMany: true,
    showCollapseAll: true
  });
  private readonly listeners = [
    this.tree.onDidChangeVisibility(({ visible }) => {
      this.syncWatcher();
      if (!visible) return;
      void this.markIntroduced();
      this.refresh();
    }),
    this.tree.onDidExpandElement(({ element }) => this.expanded.add(entryId(element.root, element.uri))),
    this.tree.onDidCollapseElement(({ element }) => this.expanded.delete(entryId(element.root, element.uri))),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (!event.affectsConfiguration('files.exclude', this.project?.uri)) return;
      this.rules = undefined;
      this.refresh();
    })
  ];
  private project?: vscode.WorkspaceFolder;
  private rules?: FileRules;
  private watcher?: vscode.FileSystemWatcher;
  private readonly directories = new Map<string, FileEntry>();
  private readonly dirtyDirectories = new Set<string>();
  private rootDirty = false;
  private revision = 0;
  private pendingRefresh?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly state: vscode.Memento,
    private readonly openInProject: (root: vscode.Uri, uri: vscode.Uri, preview?: boolean) => Promise<void>,
    private readonly getFolders: () => readonly vscode.WorkspaceFolder[] = () =>
      (vscode.workspace.workspaceFolders ?? []),
    private readonly findOwner: (uri: vscode.Uri) => vscode.WorkspaceFolder | undefined = (uri) =>
      vscode.workspace.getWorkspaceFolder(uri)
  ) {}

  setProject(project: vscode.WorkspaceFolder | undefined): void {
    if (this.project?.uri.toString() === project?.uri.toString() && this.project?.name === project?.name) return;
    this.project = project;
    this.rules = undefined;
    this.tree.description = project?.name;
    this.syncWatcher();
    this.refresh();
  }

  async show(): Promise<void> {
    await this.markIntroduced();
    if (!this.tree.visible) {
      await vscode.commands.executeCommand(`${viewId}.focus`, { preserveFocus: true });
    }
  }

  async introduce(): Promise<void> {
    // VS Code owns the view's visibility after the first use, including a
    // user's choice to close the secondary sidebar or select a different view.
    if (!this.state.get<boolean>(introducedKey)) await this.show();
  }

  refresh(): void {
    this.clearPendingRefresh();
    this.revision++;
    this.directories.clear();
    this.tree.message = this.project ? undefined : 'Select a project in Orcal Projects.';
    if (this.tree.visible) this.changed.fire(undefined);
  }

  getTreeItem(entry: FileEntry): vscode.TreeItem {
    const id = entryId(entry.root, entry.uri);
    const state = this.expanded.has(id) ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed;
    const item = new vscode.TreeItem(entry.uri, entry.directory ? state : vscode.TreeItemCollapsibleState.None);
    item.id = id;
    item.contextValue = entry.directory ? 'orcalFolder' : 'orcalFile';
    item.iconPath = entry.directory ? vscode.ThemeIcon.Folder : vscode.ThemeIcon.File;
    if (!entry.directory) item.command = { command: 'orcal.openProjectFile', title: 'Open File', arguments: [entry] };
    return item;
  }

  handleDrag(source: readonly FileEntry[], dataTransfer: vscode.DataTransfer): void {
    const uriList = source
      .map((entry) => entry?.uri?.toString())
      .filter((value): value is string => Boolean(value))
      .join('\r\n');
    if (uriList) {
      dataTransfer.set('text/uri-list', new vscode.DataTransferItem(uriList));
    }
  }

  async open(entry?: FileEntry): Promise<void> {
    if (!entry || entry.directory || !this.isCurrent(entry.root)) return;
    const { root, uri } = this.requireLocation(entry);
    await this.openInProject(root, uri, true);
  }

  getParent(entry: FileEntry): FileEntry | undefined {
    const parent = parentUri(entry.uri);
    return parent.path !== entry.root.path ? { root: entry.root, uri: parent, directory: true } : undefined;
  }

  async getChildren(parent?: FileEntry): Promise<FileEntry[]> {
    const project = this.project;
    if (!project || (parent && parent.root.toString() !== project.uri.toString())) return [];
    const directory = parent?.uri ?? project.uri;
    const revision = this.revision;
    if (parent) this.directories.set(directory.path, parent);
    let children: [string, vscode.FileType][];
    try {
      children = await vscode.workspace.fs.readDirectory(directory);
    } catch {
      if (revision === this.revision && !parent) this.tree.message = `Unable to open ${project.name}.`;
      return [];
    }
    if (revision !== this.revision) return [];
    const visible = this.visibleEntries(project.uri, directory, children);
    if (!parent) this.tree.message = visible.length ? undefined : 'No visible files in this project.';
    return visible.sort((a, b) => Number(b.directory) - Number(a.directory) || byName.compare(a.uri.path, b.uri.path));
  }

  async revealInExplorer(entry: FileEntry): Promise<void> {
    if (entry?.root instanceof vscode.Uri && entry.uri instanceof vscode.Uri &&
      entry.root.toString() === this.project?.uri.toString()) {
      await vscode.commands.executeCommand('revealInExplorer', entry.uri);
    }
  }

  async revealActiveFile(): Promise<void> {
    const root = this.project?.uri;
    const uri = vscode.window.activeTextEditor?.document.uri;
    if (!root || !uri || !this.belongsTo(uri, root)) {
      void vscode.window.showInformationMessage('Open a file in the active project first.');
      return;
    }
    await this.show();
    try {
      await this.tree.reveal({ root, uri, directory: false }, { select: true, focus: true });
    } catch {
      void vscode.window.showInformationMessage('This file is not visible in Project Files. Check files.exclude or use the built-in Explorer.');
    }
  }

  async copyRelativePath(entry: FileEntry): Promise<void> {
    const location = this.requireLocation(entry);
    await vscode.env.clipboard.writeText(posix.relative(location.root.path, location.uri.path));
  }

  /** The entry, or the folder that holds it when the entry is a file. */
  folderOf(entry: FileEntry): vscode.Uri {
    const { uri } = this.requireLocation(entry);
    return entry.directory ? uri : parentUri(uri);
  }

  async copyPath(entry: FileEntry): Promise<void> {
    await vscode.env.clipboard.writeText(this.requireLocation(entry).uri.fsPath);
  }

  async revealInFileManager(entry: FileEntry): Promise<void> {
    await vscode.commands.executeCommand('revealFileInOS', this.requireLocation(entry).uri);
  }

  async delete(entry: FileEntry): Promise<void> {
    const { root, uri } = this.requireLocation(entry);
    if (!entry || uri.path === root.path) return;
    if (this.getFolders().some((folder) =>
      folder.uri.path === uri.path || folder.uri.path.startsWith(`${uri.path}/`))) {
      throw new Error('Remove the nested project folder before deleting this directory.');
    }
    const confirm = 'Move to Trash';
    const choice = await vscode.window.showWarningMessage(
      `Move "${posix.basename(uri.path)}" to the Trash?`, { modal: true }, confirm);
    if (choice !== confirm || !this.isCurrent(root)) return;
    await vscode.workspace.fs.delete(uri, { recursive: true, useTrash: true });
    if (this.isCurrent(root)) this.refresh();
  }

  async searchContents(entry?: FileEntry): Promise<void> {
    const { uri } = this.requireLocation(entry);
    const folder = entry && !entry.directory ? parentUri(uri) : uri;
    await vscode.commands.executeCommand('workbench.action.findInFiles', {
      filesToInclude: folder.fsPath,
      triggerSearch: false
    });
  }

  async findFile(): Promise<void> {
    const { root } = this.requireLocation();
    const picker = vscode.window.createQuickPick<vscode.QuickPickItem & { uri: vscode.Uri }>();
    picker.title = `Find File in ${this.project?.name}`;
    picker.placeholder = 'Type a file name or part of its path';
    picker.matchOnDescription = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let request: vscode.CancellationTokenSource | undefined;
    const search = () => {
      clearTimeout(timer);
      request?.cancel();
      picker.busy = true;
      timer = setTimeout(async () => {
        const current = new vscode.CancellationTokenSource();
        request = current;
        const query = picker.value.trim().replaceAll('\\', '/');
        const pattern = query ? `**/*${escapeGlob(query)}*` : '**/*';
        try {
          const matches = await vscode.workspace.findFiles(new vscode.RelativePattern(root, pattern), undefined, 150, current.token);
          if (current.token.isCancellationRequested) return;
          picker.items = matches.filter((uri) => this.belongsTo(uri, root))
            .map((uri) => ({ uri, label: posix.basename(uri.path), description: posix.relative(root.path, uri.path) }))
            .sort((a, b) => byName.compare(a.description, b.description));
        } catch (error) {
          if (!current.token.isCancellationRequested) {
            picker.items = [];
            void vscode.window.showErrorMessage(`Could not search this project: ${String(error)}`);
          }
        } finally {
          if (request === current) {
            request = undefined;
            picker.busy = false;
          }
          current.dispose();
        }
      }, 120);
    };
    try {
      const picked = await new Promise<vscode.Uri | undefined>((resolve) => {
        picker.onDidChangeValue(search);
        picker.onDidAccept(() => {
          const uri = picker.selectedItems[0]?.uri;
          if (uri) {
            resolve(uri);
            picker.hide();
          }
        });
        picker.onDidHide(() => resolve(undefined));
        picker.show();
        search();
      });
      if (picked && this.isCurrent(root)) await this.openInProject(root, picked);
    } finally {
      clearTimeout(timer);
      request?.cancel();
      request = undefined;
      picker.dispose();
    }
  }

  async create(entry: FileEntry | undefined, directory: boolean): Promise<void> {
    const { root, uri } = this.requireLocation(entry);
    const parent = entry && !entry.directory ? parentUri(uri) : uri;
    const name = await this.askName(directory ? 'New Folder' : 'New File');
    if (!name || !this.isCurrent(root)) return;
    const target = vscode.Uri.joinPath(parent, name);
    if (!this.belongsTo(target, root)) throw new Error('Choose a location within the active project.');
    const parentStat = await vscode.workspace.fs.stat(parent);
    if (!(parentStat.type & vscode.FileType.Directory)) throw new Error('The parent folder is no longer available.');
    if (directory) {
      // createDirectory also succeeds for existing folders, so check first.
      const children = await vscode.workspace.fs.readDirectory(parent);
      if (children.some(([child]) => this.sameFileName(child, name))) throw new Error('A file or folder already uses that name.');
      if (!this.isCurrent(root)) return;
      await vscode.workspace.fs.createDirectory(target);
    } else {
      const edit = new vscode.WorkspaceEdit();
      edit.createFile(target, { overwrite: false, ignoreIfExists: false });
      if (!this.isCurrent(root)) return;
      if (!await vscode.workspace.applyEdit(edit)) throw new Error('The file could not be created.');
      if (this.isCurrent(root)) await this.openInProject(root, target, false);
    }
    if (this.isCurrent(root)) this.refresh();
  }

  async rename(entry: FileEntry): Promise<void> {
    const { root, uri } = this.requireLocation(entry);
    if (!entry || uri.path === root.path) return;
    const original = posix.basename(uri.path);
    const name = await this.askName('Rename', original);
    if (!name || name === original || !this.isCurrent(root)) return;
    const target = vscode.Uri.joinPath(parentUri(uri), name);
    if (!this.belongsTo(target, root)) throw new Error('Choose a name within the active project.');
    // A directory may contain another registered project folder.
    if (entry.directory && this.getFolders().some((folder) =>
      folder.uri.path === uri.path || folder.uri.path.startsWith(`${uri.path}/`))) {
      throw new Error('Remove the nested project folder before renaming this directory.');
    }
    const edit = new vscode.WorkspaceEdit();
    edit.renameFile(uri, target, { overwrite: false, ignoreIfExists: false });
    if (!await vscode.workspace.applyEdit(edit)) throw new Error('The file or folder could not be renamed.');
    if (this.isCurrent(root)) this.refresh();
  }

  dispose(): void {
    this.clearPendingRefresh();
    this.watcher?.dispose();
    for (const listener of this.listeners) listener.dispose();
    this.tree.dispose();
    this.changed.dispose();
  }

  private async markIntroduced(): Promise<void> {
    if (!this.state.get<boolean>(introducedKey)) await this.state.update(introducedKey, true);
  }

  private isCurrent(root: vscode.Uri): boolean {
    return this.project?.uri.toString() === root.toString();
  }

  private belongsTo(uri: vscode.Uri, root: vscode.Uri): boolean {
    return uri.scheme === root.scheme && uri.authority === root.authority &&
      (uri.path === root.path || uri.path.startsWith(root.path.endsWith('/') ? root.path : `${root.path}/`)) &&
      this.findOwner(uri)?.uri.toString() === root.toString();
  }

  private requireLocation(entry?: FileEntry): { root: vscode.Uri; uri: vscode.Uri } {
    const root = this.project?.uri;
    const uri = entry?.uri ?? root;
    if (!root || !uri || !(uri instanceof vscode.Uri) ||
      (entry && entry.root?.toString() !== root.toString()) || !this.belongsTo(uri, root)) {
      throw new Error('Choose a file or folder in the current project.');
    }
    return { root, uri };
  }

  private sameFileName(left: string, right: string): boolean {
    return process.platform === 'linux' ? left === right : left.toLowerCase() === right.toLowerCase();
  }

  private askName(title: string, value?: string): Thenable<string | undefined> {
    return vscode.window.showInputBox({
      title, value, prompt: 'Enter a name without a path',
      validateInput: (name) => {
        if (!name.trim() || name === '.' || name === '..' || /[\\/\x00-\x1f]/.test(name) ||
          (process.platform === 'win32' && (/[<>:"|?*]|[. ]$/.test(name) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)))) {
          return 'Enter a valid file or folder name.';
        }
      }
    });
  }

  private syncWatcher(): void {
    if (!this.tree.visible || !this.project) {
      this.watcher?.dispose();
      this.watcher = undefined;
      this.clearPendingRefresh();
      return;
    }
    if (this.watcher) return;
    // A string glob subscribes to VS Code's existing workspace watcher.
    this.watcher = vscode.workspace.createFileSystemWatcher('**/*', false, true, false);
    this.watcher.onDidCreate((uri) => this.queueDirectoryRefresh(uri));
    this.watcher.onDidDelete((uri) => {
      this.directories.delete(uri.path);
      this.queueDirectoryRefresh(uri);
    });
  }

  private queueDirectoryRefresh(uri: vscode.Uri): void {
    const root = this.project?.uri;
    if (!root || root.scheme !== uri.scheme || root.authority !== uri.authority) return;
    const parent = posix.dirname(uri.path);
    if (parent === root.path) this.rootDirty = true;
    else if (this.directories.has(parent)) this.dirtyDirectories.add(parent);
    else return;
    if (this.pendingRefresh) return;
    this.pendingRefresh = setTimeout(() => {
      if (this.rootDirty) {
        this.refresh();
        return;
      }
      const entries = [...this.dirtyDirectories].flatMap((path) => {
        const entry = this.directories.get(path);
        return entry ? [entry] : [];
      });
      this.clearPendingRefresh();
      if (entries.length) this.changed.fire(entries);
    }, 100);
  }

  private clearPendingRefresh(): void {
    clearTimeout(this.pendingRefresh);
    this.pendingRefresh = undefined;
    this.dirtyDirectories.clear();
    this.rootDirty = false;
  }

  private readRules(root: vscode.Uri): FileRules {
    const options = { dot: true, nocase: process.platform !== 'linux', nonegate: true, nocomment: true };
    const configuration = vscode.workspace.getConfiguration('files', root);
    const rules = Object.entries(configuration.get<Record<string, Exclude>>('exclude', {})).filter(([, enabled]) => enabled);
    return {
      include: rules.filter(([pattern]) => pattern.startsWith('!')).map(([pattern]) => new Minimatch(pattern.slice(1), options)),
      exclude: rules.filter(([pattern]) => !pattern.startsWith('!'))
        .map(([pattern, enabled]) => ({ pattern: new Minimatch(pattern, options), enabled }))
    };
  }

  private visibleEntries(root: vscode.Uri, directory: vscode.Uri, children: [string, vscode.FileType][]): FileEntry[] {
    const { include, exclude } = this.rules ??= this.readRules(root);
    const names = exclude.some(({ enabled }) => typeof enabled === 'object') ? new Set(children.map(([name]) => name)) : undefined;
    const relativeDirectory = posix.relative(root.path, directory.path);
    const insideIncludedDirectory = include.some((pattern) => {
      let path = relativeDirectory;
      while (path && path !== '.') {
        if (pattern.match(path)) return true;
        path = posix.dirname(path);
      }
      return false;
    });

    return children.flatMap(([name, type]) => {
      const uri = vscode.Uri.joinPath(directory, name);
      if (!this.belongsTo(uri, root)) return [];
      const isDirectory = !!(type & vscode.FileType.Directory);
      const path = posix.relative(root.path, uri.path);
      const hidden = exclude.some(({ pattern, enabled }) => (pattern.match(path) || pattern.match(uri.path)) &&
        (enabled === true || (typeof enabled === 'object' && typeof enabled.when === 'string' &&
          names?.has(enabled.when.replace('$(basename)', posix.parse(name).name)))));
      if (hidden && !insideIncludedDirectory && !include.some((pattern) => pattern.match(path, isDirectory))) return [];
      return [{ root, uri, directory: isDirectory }];
    });
  }
}
