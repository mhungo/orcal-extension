import * as vscode from 'vscode';
import { Projects } from './projects';
import { ProjectsView } from './view';
import { ProjectTerminals } from './terminals';
import { ProjectEditorGroups } from './editorGroups';

interface ProjectSelection {
  terminal?: { create?: boolean; sessionId?: string };
  request?: number;
  preserveFocus?: boolean;
}

export function activate(context: vscode.ExtensionContext): void {
  const projects = new Projects(context.workspaceState);
  const terminals = new ProjectTerminals(context.workspaceState);
  const groups = new ProjectEditorGroups(() => terminals.tabProjects());
  const view = new ProjectsView(context.extensionUri, projects, terminals);
  let queue = Promise.resolve();
  let changingLayout = false;
  let switchRequest = 0;

  const run = async (operation: () => Promise<unknown>) => {
    try {
      await operation();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      void vscode.window.showErrorMessage(`Orcal Projects: ${message}`);
    } finally {
      view.refresh();
    }
  };

  const layout = (operation: () => Promise<void>) => {
    const task = queue.then(() => run(async () => {
      changingLayout = true;
      try {
        await operation();
      } finally {
        changingLayout = false;
      }
    }));
    queue = task;
    return task;
  };

  const select = async (folder: vscode.WorkspaceFolder, { terminal, request, preserveFocus }: ProjectSelection = {}) => {
    const id = folder.uri.toString();
    if (!projects.find(id)) {
      return;
    }
    const isCurrent = () => request === undefined || request === switchRequest;
    const group = await groups.show(id);
    if (!isCurrent()) return;
    const active = vscode.window.tabGroups.activeTabGroup.activeTab;
    const [, column] = await Promise.all([
      projects.setActive(id),
      terminals.restoreProject(id, group.column, (source) => groups.focus(source), isCurrent)
    ]);
    view.refresh();
    if (!isCurrent()) {
      return;
    }
    if (vscode.window.tabGroups.activeTabGroup.viewColumn !== column) await groups.show(id);
    if (terminal) {
      await terminals.open(folder, terminal);
    } else if (!active || (!group.changed && active.input instanceof vscode.TabInputText &&
      vscode.workspace.getWorkspaceFolder(active.input.uri)?.uri.toString() !== id)) {
      await projects.revealLastFile(id, preserveFocus);
    }
  };

  const projectCommand = (
    command: string,
    prompt: string,
    action: (folder: vscode.WorkspaceFolder, sessionId?: string) => Promise<void>
  ) => vscode.commands.registerCommand(command, (id?: string, sessionId?: string, useActiveProject?: boolean) => run(async () => {
    if (useActiveProject === true && command === 'orcal.newTerminal') {
      await layout(async () => {
        const folder = projects.find(projects.activeId);
        if (folder) await action(folder);
      });
      return;
    }
    const folder = typeof id === 'string' ? projects.find(id) : await projects.pick(prompt);
    if (folder) {
      await layout(() => action(folder, typeof sessionId === 'string' ? sessionId : undefined));
    }
  }));

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('orcal.projects', view),
    vscode.commands.registerCommand('orcal.addProject', () => run(() => projects.add())),
    vscode.commands.registerCommand('orcal.saveWorkspace', () => run(async () => {
      await vscode.commands.executeCommand('workbench.action.saveWorkspaceAs');
    })),
    vscode.commands.registerCommand('orcal.switchProject', (id?: string, fromSidebar?: boolean) => run(async () => {
      const folder = typeof id === 'string' ? projects.find(id) : await projects.pick('Switch to a project');
      if (!folder) {
        return;
      }
      const request = ++switchRequest;
      await layout(async () => {
        if (request === switchRequest) {
          await select(folder, { request, preserveFocus: fromSidebar === true });
        }
      });
    })),
    projectCommand('orcal.openTerminal', 'Open a project terminal tab', (folder, sessionId) => select(folder, { terminal: { sessionId } })),
    projectCommand('orcal.newTerminal', 'Choose a project for the new terminal tab', (folder) => select(folder, { terminal: { create: true } })),
    projectCommand('orcal.revealProject', 'Reveal a project in Explorer', (folder) => projects.revealInExplorer(folder)),
    projectCommand('orcal.removeProject', 'Remove a project from this workspace', async (folder) => {
      const wasActive = folder.uri.toString() === projects.activeId;
      await projects.remove(folder);
      const next = projects.find(projects.activeId);
      if (wasActive && next) await select(next);
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => view.refresh()),
    vscode.window.onDidOpenTerminal((terminal) => void run(() => terminals.track(terminal))),
    vscode.window.onDidCloseTerminal((terminal) => void run(() => terminals.forget(terminal))),
    vscode.window.onDidChangeActiveTerminal((terminal) => {
      if (!changingLayout) {
        terminals.rememberFocus(terminal);
        view.refresh();
      }
    }),
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      if (!changingLayout && editor) {
        void layout(async () => {
          if (editor !== vscode.window.activeTextEditor) {
            return;
          }
          const folder = await projects.remember(editor);
          if (folder && folder.uri.toString() !== projects.activeId) {
            const id = folder.uri.toString();
            const group = await groups.show(id, editor);
            await projects.setActive(id);
            const column = await terminals.restoreProject(id, group.column, (source) => groups.focus(source));
            const active = vscode.window.tabGroups.activeTabGroup.activeTab;
            if (active?.input instanceof vscode.TabInputTerminal) {
              await vscode.window.showTextDocument(editor.document, { viewColumn: column, preview: false });
            }
          }
        });
      }
    })
  );

  void layout(async () => {
    const folder = await projects.remember(vscode.window.activeTextEditor);
    if (folder && !context.workspaceState.get('orcal.activeProject')) {
      await projects.setActive(folder.uri.toString());
    }
    await Promise.all(vscode.window.terminals.map((terminal) => terminals.track(terminal)));
    const selected = projects.find(projects.activeId);
    if (selected && terminals.list(selected.uri.toString()).length) {
      await select(selected);
    }
  });
}
