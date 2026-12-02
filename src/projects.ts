import * as vscode from 'vscode';

const activeProjectKey = 'orcal.activeProject';
const fileKey = (id: string) => `orcal.lastFile:${id}`;

export class Projects {
  private changingFolders = false;

  constructor(private readonly state: vscode.Memento) {}

  get folders(): vscode.WorkspaceFolder[] {
    return (vscode.workspace.workspaceFolders ?? []).filter(({ uri }) => uri.scheme === 'file');
  }

  get activeId(): string | undefined {
    const saved = this.state.get<string>(activeProjectKey);
    return this.find(saved)?.uri.toString() ?? this.folders[0]?.uri.toString();
  }

  async setActive(id: string): Promise<void> {
    if (this.find(id)) {
      await this.setState(activeProjectKey, id);
    }
  }

  find(id?: string): vscode.WorkspaceFolder | undefined {
    return this.folders.find(({ uri }) => uri.toString() === id);
  }

  async pick(placeholder: string): Promise<vscode.WorkspaceFolder | undefined> {
    const folders = this.folders;
    if (!folders.length) {
      void vscode.window.showInformationMessage('Add a project folder to get started.');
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
    if (current) {
      await this.updateFolders(current.index, 1, []);
    }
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
    const openGroup = vscode.window.tabGroups.all.find(({ tabs }) =>
      tabs.some(({ input }) => input instanceof vscode.TabInputText && input.uri.toString() === last)
    );
    await vscode.window.showTextDocument(document, {
      viewColumn: openGroup?.viewColumn ?? vscode.ViewColumn.One,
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

  private async updateFolders(start: number, count: number, additions: { uri: vscode.Uri }[]): Promise<void> {
    if (this.changingFolders) {
      throw new Error('VS Code is still updating the workspace folders.');
    }

    this.changingFolders = true;
    try {
      // VS Code rejects overlapping updateWorkspaceFolders calls. Changing the
      // first folder can restart this extension host instead of emitting an event.
      await new Promise<void>((resolve, reject) => {
        const listener = vscode.workspace.onDidChangeWorkspaceFolders(() => {
          clearTimeout(timeout);
          listener.dispose();
          resolve();
        });
        const timeout = setTimeout(() => {
          listener.dispose();
          resolve();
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
