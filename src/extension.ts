import * as vscode from 'vscode';
import { Projects } from './projects';
import { ProjectsView } from './view';
import { ProjectTerminals } from './terminals';

interface ProjectSelection {
  terminal?: { create?: boolean; sessionId?: string };
  request?: number;
  preserveFocus?: boolean;
}

export function activate(context: vscode.ExtensionContext): void {
  const projects = new Projects(context.workspaceState);
  const terminals = new ProjectTerminals(context.workspaceState);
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
      await terminals.showProject(projects.activeId);
      return;
    }
    const previousTab = vscode.window.tabGroups.activeTabGroup.activeTab;
    const wasTerminal = previousTab?.input instanceof vscode.TabInputTerminal;
    const isCurrent = () => request === undefined || request === switchRequest;
    const rememberProject = projects.setActive(id);
    view.refresh();
    const results = await Promise.allSettled([rememberProject, terminals.showProject(id, isCurrent)]);
    const failure = results.find((result) => result.status === 'rejected');
    if (failure) {
      throw failure.reason;
    }
    if (!isCurrent()) {
      return;
    }
    if (terminal) {
      await terminals.open(folder, terminal);
    } else if (!(wasTerminal && terminals.focus(id)) && !await projects.revealLastFile(id, preserveFocus)) {
      terminals.focus(id);
    }
  };

  const projectCommand = (
    command: string,
    prompt: string,
    action: (folder: vscode.WorkspaceFolder, sessionId?: string) => Promise<void>
  ) => vscode.commands.registerCommand(command, (id?: string, sessionId?: string) => run(async () => {
    const folder = typeof id === 'string' ? projects.find(id) : await projects.pick(prompt);
    if (folder) {
      await layout(() => action(folder, typeof sessionId === 'string' ? sessionId : undefined));
    }
  }));

  const syncTerminals = async () => {
    const editor = vscode.window.activeTextEditor;
    await terminals.showProject(projects.activeId);
    if (editor && vscode.window.activeTextEditor !== editor) {
      await vscode.window.showTextDocument(editor.document, { viewColumn: editor.viewColumn });
    }
  };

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
      await projects.remove(folder);
      await syncTerminals();
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      view.refresh();
      if (!changingLayout) {
        void layout(syncTerminals);
      }
    }),
    vscode.window.onDidOpenTerminal((terminal) => void run(async () => {
      view.refresh();
      if (await terminals.track(terminal) && !changingLayout) {
        await layout(syncTerminals);
      }
    })),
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
            await projects.setActive(folder.uri.toString());
            await syncTerminals();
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
    await syncTerminals();
  });
  void run(async () => {
    if ((await Promise.all(vscode.window.terminals.map((terminal) => terminals.track(terminal)))).some(Boolean)) {
      await layout(syncTerminals);
    }
  });
}
