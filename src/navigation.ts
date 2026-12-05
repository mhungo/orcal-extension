import * as vscode from 'vscode';
import { projectColorToken, type Projects } from './projects';
import type { ProjectTerminals } from './terminals';

interface Destination extends vscode.QuickPickItem {
  folder?: vscode.WorkspaceFolder;
  sessionId?: string;
}

export async function chooseDestination(projects: Projects, terminals: ProjectTerminals): Promise<Destination | undefined> {
  const projectsByUse = [...new Map([...projects.recentFolders, ...projects.visibleFolders]
    .map((folder) => [folder.uri.toString(), folder])).values()];
  if (!projectsByUse.length) {
    const folder = await projects.pick('Switch to a project');
    return folder && { label: folder.name, folder };
  }

  const remembered = new Set(projects.recentFolders.map(({ uri }) => uri.toString()));
  const projectItem = (folder: vscode.WorkspaceFolder): Destination => ({
    label: folder.name,
    iconPath: new vscode.ThemeIcon('circle-filled', new vscode.ThemeColor(projectColorToken(projects.color(folder.uri.toString())))),
    description: folder.uri.toString() === projects.activeId ? 'Current' : undefined,
    detail: folder.uri.fsPath,
    folder
  });
  const recent = projectsByUse.filter(({ uri }) => remembered.has(uri.toString())).map(projectItem);
  const other = projectsByUse.filter(({ uri }) => !remembered.has(uri.toString())).map(projectItem);
  const shells = projectsByUse.flatMap((folder) => terminals.list(folder.uri.toString())
    .filter(({ status }) => status !== 'unavailable')
    .map((session) => ({ label: session.name, description: folder.name, detail: folder.uri.fsPath, folder, sessionId: session.id })));
  const section = (label: string, items: Destination[]): Destination[] =>
    items.length ? [{ label, kind: vscode.QuickPickItemKind.Separator }, ...items] : [];

  const picker = vscode.window.createQuickPick<Destination>();
  picker.title = 'Jump to Project or Terminal';
  picker.placeholder = 'Type a project name, path or terminal name';
  picker.matchOnDescription = true;
  picker.matchOnDetail = true;
  picker.items = [...section('Recent Projects', recent), ...section('Projects', other), ...section('Terminals', shells)];
  const previous = recent.find((item) => item.folder?.uri.toString() === projects.previous?.uri.toString());
  if (previous) picker.activeItems = [previous];
  try {
    return await new Promise((resolve) => {
      picker.onDidAccept(() => {
        resolve(picker.selectedItems[0]);
        picker.hide();
      });
      picker.onDidHide(() => resolve(undefined));
      picker.show();
    });
  } finally {
    picker.dispose();
  }
}
