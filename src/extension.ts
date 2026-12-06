import * as vscode from 'vscode';
import { Projects, projectColorToken } from './projects';
import { ProjectsView } from './view';
import { ProjectTerminals, projectKey } from './terminals';
import { ProjectEditorGroups } from './editorGroups';
import { ProjectFiles, type FileEntry } from './projectFiles';
import { chooseDestination } from './navigation';
import { ProjectBranches } from './git';

interface ProjectSelection {
  terminal?: { create?: boolean; sessionId?: string; reopen?: boolean };
  request?: number;
  preserveFocus?: boolean;
}

export function activate(context: vscode.ExtensionContext): void {
  const projects = new Projects(context.workspaceState);
  const terminals = new ProjectTerminals(context.workspaceState);
  const groups = new ProjectEditorGroups(() => terminals.tabProjects());
  const branches = new ProjectBranches();
  const view = new ProjectsView(context.extensionUri, projects, terminals, branches);
  const files = new ProjectFiles(context.workspaceState, (root, uri, preview) => openProjectFile(root, uri, preview));
  const projectStatus = vscode.window.createStatusBarItem('orcal.activeProject', vscode.StatusBarAlignment.Left, 25);
  projectStatus.name = 'Orcal Active Project';
  projectStatus.command = 'orcal.switchProject';
  let queue = Promise.resolve();
  let changingLayout = false;
  let switchRequest = 0;
  let syncQueued = false;
  let textFocusChangedDuringLayout = false;
  let orderChangedDuringLayout = false;
  let orderTimer: ReturnType<typeof setTimeout> | undefined;
  let activeStatus: string | undefined;
  let observedGroup: vscode.TabGroup | undefined;
  let observedTab: vscode.Tab | undefined;
  let observedOrder: { tab: vscode.Tab; pinned: boolean }[] = [];

  const refreshViews = () => {
    const active = projects.find(projects.activeId);
    files.setProject(active);
    view.refresh();
    const color = active && projectColorToken(projects.color(active.uri.toString()));
    const status = active && JSON.stringify([active.uri.toString(), active.name, color]);
    if (activeStatus === status) return;
    activeStatus = status;
    if (active && color) {
      projectStatus.text = `$(circle-filled) ${active.name.replaceAll('$(', '$\\(')}`;
      projectStatus.color = new vscode.ThemeColor(color);
      projectStatus.tooltip = active.uri.fsPath;
      projectStatus.accessibilityInformation = { label: `Orcal project ${active.name}. Switch project` };
      projectStatus.show();
    } else {
      projectStatus.hide();
    }
  };

  const run = async (operation: () => Promise<unknown>) => {
    try {
      await operation();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      void vscode.window.showErrorMessage(`Orcal Projects: ${message}`);
    } finally {
      refreshViews();
    }
  };

  const layout = (operation: () => Promise<void>, arrangeTabs = true) => {
    const task = queue.then(() => run(async () => {
      changingLayout = true;
      try {
        await operation();
      } finally {
        changingLayout = false;
        if (arrangeTabs || orderChangedDuringLayout) scheduleTabOrdering();
        orderChangedDuringLayout = false;
        if (textFocusChangedDuringLayout) {
          textFocusChangedDuringLayout = false;
          syncFocusedProject();
        }
      }
    }));
    queue = task;
    return task;
  };

  const scheduleTabOrdering = () => {
    clearTimeout(orderTimer);
    // Tab and active text-editor events arrive separately. Wait for the
    // native open and project routing to settle before moving a tab.
    orderTimer = setTimeout(() => {
      void layout(() => groups.orderTerminalTabs(), false);
    }, 40);
  };

  const openProjectFile = (root: vscode.Uri, uri: vscode.Uri, preview?: boolean) => {
    const id = root.toString();
    const request = switchRequest;
    return layout(async () => {
      if (request !== switchRequest || projects.activeId !== id ||
        vscode.workspace.getWorkspaceFolder(uri)?.uri.toString() !== id) return;
      const { group } = await groups.show(id);
      if (request !== switchRequest || !vscode.window.tabGroups.all.includes(group)) return;
      // An explicit column targets this group even when VS Code has locked it.
      await vscode.commands.executeCommand('vscode.open', uri, { viewColumn: group.viewColumn, preview });
    });
  };

  const select = async (folder: vscode.WorkspaceFolder, { terminal, request, preserveFocus }: ProjectSelection = {}) => {
    const id = folder.uri.toString();
    if (!projects.find(id)) {
      return;
    }
    const isCurrent = () => request === undefined || request === switchRequest;
    const { group, changed } = await groups.show(id);
    if (!isCurrent()) return;
    await projects.setActive(id);
    refreshViews();
    await Promise.all([
      request === undefined && !terminal ? undefined : files.introduce(),
      terminals.restoreProject(id, group, (source) => groups.focus(source), isCurrent, (destination) => groups.moveActiveTo(destination))
    ]);
    if (!isCurrent()) {
      return;
    }
    if (terminal) {
      await terminals.open(folder, group, terminal);
    } else {
      const destination = group.isActive ? group : (await groups.show(id)).group;
      const input = destination.activeTab?.input;
      if (isCurrent() && !changed && input instanceof vscode.TabInputText &&
        vscode.workspace.getWorkspaceFolder(input.uri)?.uri.toString() !== id) {
        await projects.revealLastOpenFile(id, destination, preserveFocus);
      }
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

  const syncFocusedProject = () => {
    if (changingLayout || syncQueued) return;
    syncQueued = true;
    const request = switchRequest;
    void layout(async () => {
      syncQueued = false;
      if (request !== switchRequest) return;
      const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
      if (tab?.input instanceof vscode.TabInputTerminal) {
        const key = terminals.tabProjects()(tab);
        const folder = key && projects.folders.find(({ uri }) => projectKey(uri.toString()) === key);
        if (folder) await projects.setActive(folder.uri.toString());
        return;
      }
      const editor = vscode.window.activeTextEditor;
      if (!(tab?.input instanceof vscode.TabInputText) || tab.input.uri.toString() !== editor?.document.uri.toString()) return;
      const folder = await projects.remember(editor);
      if (!folder || editor !== vscode.window.activeTextEditor || request !== switchRequest) return;
      const id = folder.uri.toString();
      if (id === projects.activeId) return;
      const { group } = await groups.show(id, editor);
      scheduleTabOrdering();
      if (request !== switchRequest) return;
      await projects.setActive(id);
      await terminals.restoreProject(id, group, (source) => groups.focus(source), () => request === switchRequest, (destination) => groups.moveActiveTo(destination));
      const active = vscode.window.tabGroups.activeTabGroup.activeTab;
      if (request === switchRequest && vscode.window.tabGroups.all.includes(group) && active?.input instanceof vscode.TabInputTerminal) {
        await vscode.window.showTextDocument(editor.document, { viewColumn: group.viewColumn, preview: false });
      }
    }, false);
  };

  const observeTabs = () => {
    const group = vscode.window.tabGroups.activeTabGroup;
    const active = group.activeTab;
    const focusChanged = group !== observedGroup || active !== observedTab;
    const tabs = group.tabs;
    const orderChanged = group !== observedGroup || tabs.length !== observedOrder.length ||
      tabs.some((tab, index) => tab !== observedOrder[index].tab || tab.isPinned !== observedOrder[index].pinned);
    observedGroup = group;
    observedTab = active;
    if (orderChanged) observedOrder = tabs.map((tab) => ({ tab, pinned: tab.isPinned }));
    if (changingLayout) {
      orderChangedDuringLayout ||= orderChanged;
      return;
    }
    if (focusChanged) syncFocusedProject();
    if (orderChanged) scheduleTabOrdering();
  };

  const removeProject = async (folder: vscode.WorkspaceFolder) => {
    const id = folder.uri.toString();
    const count = terminals.list(id).filter(({ status }) => status !== 'unavailable').length;
    const confirm = await vscode.window.showQuickPick([
      { label: 'Cancel', remove: false },
      {
        label: 'Remove from Workspace',
        description: 'Files stay on disk',
        detail: count ? `${count} Orcal terminal(s) will keep running. You can undo the removal.`
          : 'You can undo the removal from the Command Palette.',
        remove: true
      }
    ], { title: `Remove “${folder.name}”?`, placeHolder: 'Confirm the workspace change' });
    if (!confirm?.remove) return;
    const wasActive = id === projects.activeId;
    await projects.remove(folder);
    const next = projects.find(projects.activeId);
    if (wasActive && next) await select(next);
    void vscode.window.showInformationMessage(`Removed “${folder.name}” from this workspace.`, 'Undo').then((choice) => {
      if (choice === 'Undo') void vscode.commands.executeCommand('orcal.undoRemoveProject', id);
    });
  };

  const switchTo = (folder: vscode.WorkspaceFolder, preserveFocus = false, sessionId?: string) => {
    const request = ++switchRequest;
    return layout(async () => {
      if (request !== switchRequest) return;
      await select(folder, { request, preserveFocus, terminal: sessionId ? { sessionId } : undefined });
    });
  };

  const terminalActions = async (id: string, sessionId: string) => {
    const session = terminals.list(id).find((item) => item.id === sessionId);
    const folder = projects.find(id);
    if (!session || !folder) return;
    const options = session.status === 'unavailable' ? [
      { label: 'Reopen Terminal', action: 'reopen' },
      { label: 'Forget Unavailable Session', action: 'forget' }
    ] : [
      { label: 'Rename Terminal…', action: 'rename' },
      { label: 'Change Terminal Color…', action: 'color' }
    ];
    const choice = await vscode.window.showQuickPick(options, { title: session.name });
    if (choice?.action === 'reopen') await layout(() => select(folder, { terminal: { sessionId, reopen: true } }));
    if (choice?.action === 'forget') await layout(() => terminals.forgetUnavailable(id, sessionId));
    if (choice?.action === 'color') {
      await layout(async () => {
        await select(folder, { terminal: { sessionId } });
        await terminals.changeColor(id, sessionId);
      });
    }
    if (choice?.action === 'rename') {
      const name = (await vscode.window.showInputBox({
        title: 'Rename Terminal', value: session.name, validateInput: (value) => !value.trim() ? 'Enter a name.' : undefined
      }))?.trim();
      if (!name) return;
      await layout(async () => {
        await select(folder, { terminal: { sessionId } });
        await terminals.rename(id, sessionId, name);
      });
    }
  };

  const fileCommand = (id: string, action: (entry?: FileEntry) => Promise<void>) =>
    vscode.commands.registerCommand(id, (entry?: FileEntry) => run(() => action(entry)));

  context.subscriptions.push(
    files,
    branches,
    branches.onDidChange(() => view.refresh()),
    projectStatus,
    { dispose: () => clearTimeout(orderTimer) },
    vscode.window.registerWebviewViewProvider('orcal.projects', view),
    vscode.commands.registerCommand('orcal.showProjectFiles', () => run(() => files.show())),
    vscode.commands.registerCommand('orcal.refreshProjectFiles', () => files.refresh()),
    fileCommand('orcal.openProjectFile', (entry) => files.open(entry)),
    fileCommand('orcal.revealProjectFile', async (entry) => { if (entry) await files.revealInExplorer(entry); }),
    fileCommand('orcal.findProjectFile', () => files.findFile()),
    fileCommand('orcal.searchProject', (entry) => files.searchContents(entry)),
    fileCommand('orcal.revealActiveProjectFile', () => files.revealActiveFile()),
    fileCommand('orcal.copyProjectRelativePath', async (entry) => { if (entry) await files.copyRelativePath(entry); }),
    fileCommand('orcal.newProjectFile', (entry) => files.create(entry, false)),
    fileCommand('orcal.newProjectFolder', (entry) => files.create(entry, true)),
    fileCommand('orcal.renameProjectFile', async (entry) => { if (entry) await files.rename(entry); }),
    vscode.commands.registerCommand('orcal.addProject', () => run(() => projects.add())),
    vscode.commands.registerCommand('orcal.scanProjects', (uri?: vscode.Uri | string) =>
      run(() => projects.scan(typeof uri === 'string' ? vscode.Uri.parse(uri) : uri))),
    vscode.commands.registerCommand('orcal.openWorkspace', (uri?: vscode.Uri | string) =>
      run(() => projects.openWorkspace(typeof uri === 'string' ? vscode.Uri.parse(uri) : uri))),
    vscode.commands.registerCommand('orcal.saveWorkspace', () => run(async () => {
      await vscode.commands.executeCommand('workbench.action.saveWorkspaceAs');
    })),
    vscode.commands.registerCommand('orcal.switchProject', (id?: string, fromSidebar?: boolean) => run(async () => {
      if (typeof id === 'string') {
        const folder = projects.find(id);
        if (folder) await switchTo(folder, fromSidebar === true);
      } else {
        const picked = await chooseDestination(projects, terminals);
        if (picked?.folder) await switchTo(picked.folder, false, picked.sessionId);
      }
    })),
    vscode.commands.registerCommand('orcal.previousProject', () => run(async () => {
      const previous = projects.previous;
      if (previous) await switchTo(previous);
      else void vscode.window.showInformationMessage('There is no previous visible project.');
    })),
    vscode.commands.registerCommand('orcal.toggleCompactProjects', () => layout(() => projects.toggleCompact())),
    vscode.commands.registerCommand('orcal.terminalActions', (id: string, sessionId: string) => run(() => terminalActions(id, sessionId))),
    vscode.commands.registerCommand('orcal.runProjectTask', () => run(async () => {
      const project = projects.find(projects.activeId);
      if (!project) return;
      if (!vscode.workspace.isTrusted) {
        void vscode.window.showWarningMessage('Trust this workspace before running project tasks.');
        return;
      }
      const id = project.uri.toString();
      const tasks = (await vscode.tasks.fetchTasks()).filter(({ scope }) =>
        typeof scope === 'object' && scope.uri.toString() === id);
      if (!tasks.length) {
        void vscode.window.showInformationMessage(`No VS Code tasks are configured for ${project.name}.`);
        return;
      }
      const selected = await vscode.window.showQuickPick(tasks.map((task) => ({
        label: task.name, description: task.source, task
      })), { title: `Run Task in ${project.name}` });
      if (selected && projects.activeId === id) await vscode.tasks.executeTask(selected.task);
    })),
    projectCommand('orcal.openTerminal', 'Open a project terminal tab', (folder, sessionId) => select(folder, { terminal: { sessionId } })),
    projectCommand('orcal.newTerminal', 'Choose a project for the new terminal tab', (folder) => select(folder, { terminal: { create: true } })),
    projectCommand('orcal.revealProject', 'Reveal a project in Explorer', (folder) => projects.revealInExplorer(folder)),
    projectCommand('orcal.removeProject', 'Remove a project from this workspace', removeProject),
    vscode.commands.registerCommand('orcal.projectActions', (id: string) => run(async () => {
      const folder = projects.find(id);
      if (!folder) return;
      const choice = await vscode.window.showQuickPick([
        { label: 'Hide from Orcal Projects', description: 'Keep the folder in the workspace', action: 'hide' },
        { label: 'Change Project Color…', action: 'color' },
        { label: projects.isPinned(id) ? 'Unpin Project' : 'Pin Project', action: 'pin' },
        { label: 'Reveal in VS Code Explorer', action: 'reveal' },
        { label: 'Remove from Workspace…', description: 'Keep the files and running terminals', action: 'remove' }
      ], { title: folder.name, placeHolder: 'Choose a project action' });
      if (choice?.action === 'remove') await layout(() => removeProject(folder));
      if (choice?.action === 'color') await projects.chooseColor(folder);
      if (choice?.action === 'pin') await layout(() => projects.togglePin(id));
      if (choice?.action === 'reveal') await projects.revealInExplorer(folder);
      if (choice?.action === 'hide') {
        await layout(async () => {
          if (projects.find(id)) await projects.setHidden(id, true);
          const next = projects.visibleFolders[0];
          if (projects.activeId === id && next) await select(next);
        });
      }
    })),
    vscode.commands.registerCommand('orcal.showHiddenProjects', () => run(async () => {
      const hidden = projects.hiddenFolders;
      if (!hidden.length) {
        void vscode.window.showInformationMessage('There are no hidden projects.');
        return;
      }
      const choice = await vscode.window.showQuickPick(hidden.map((folder) => ({
        label: folder.name, description: folder.uri.fsPath, id: folder.uri.toString()
      })), { placeHolder: 'Show a project in Orcal Projects', matchOnDescription: true });
      if (choice) await layout(() => projects.setHidden(choice.id, false));
    })),
    vscode.commands.registerCommand('orcal.undoRemoveProject', (id?: string) => layout(async () => {
      if (!await projects.restoreRemoved(id)) void vscode.window.showInformationMessage('There is no project removal to undo.');
    })),
    vscode.workspace.onDidChangeWorkspaceFolders(() => void run(async () => {
      await projects.assignColors();
      await branches.refresh(projects.folders);
      files.refresh();
    })),
    vscode.window.onDidOpenTerminal((terminal) => void run(() => terminals.track(terminal))),
    vscode.window.onDidCloseTerminal((terminal) => void run(() => terminals.forget(terminal))),
    vscode.window.onDidChangeTerminalShellIntegration(({ terminal }) => {
      if (terminal === vscode.window.activeTerminal) void layout(() => terminals.refreshTitle(terminal), false);
    }),
    vscode.window.onDidStartTerminalShellExecution((event) => {
      if (terminals.commandStarted(event, projects.activeId)) view.refresh();
    }),
    vscode.window.onDidEndTerminalShellExecution((event) => {
      if (terminals.commandEnded(event, projects.activeId)) view.refresh();
    }),
    vscode.window.onDidChangeActiveTerminal((terminal) => {
      if (!changingLayout) {
        terminals.rememberFocus(terminal);
        syncFocusedProject();
        if (terminal) void layout(() => terminals.refreshTitle(terminal), false);
      }
    }),
    vscode.window.onDidChangeActiveTextEditor(() => {
      if (changingLayout) textFocusChangedDuringLayout = true;
      else syncFocusedProject();
    }),
    vscode.window.tabGroups.onDidChangeTabGroups(observeTabs),
    vscode.window.tabGroups.onDidChangeTabs(({ opened, closed, changed }) => {
      if ([...opened, ...closed, ...changed].some((tab) => tab.group.isActive)) observeTabs();
      if (changed.some(({ input }) => input instanceof vscode.TabInputTerminal)) view.refresh();
    })
  );

  if (vscode.workspace.workspaceFile?.scheme === 'file') {
    void run(async () => {
      await vscode.commands.executeCommand('orcal.projects.focus', { preserveFocus: true });
    });
  }

  void layout(async () => {
    await projects.assignColors();
    await branches.refresh(projects.folders);
    const folder = await projects.remember(vscode.window.activeTextEditor);
    if (folder && !context.workspaceState.get('orcal.activeProject')) {
      await projects.setActive(folder.uri.toString());
    }
    await Promise.all(vscode.window.terminals.map((terminal) => terminals.track(terminal)));
    const originalGroup = vscode.window.tabGroups.activeTabGroup;
    const refreshed = await terminals.refreshRestoredTitles((group) => groups.focus(group));
    if (vscode.window.tabGroups.all.length > 1) {
      await groups.ensureVerticalMaximized(originalGroup);
    } else if (refreshed) {
      await groups.finishTerminalRestore(originalGroup);
    }
    const selected = projects.find(projects.activeId);
    if (selected && terminals.list(selected.uri.toString()).some((session) => session.status !== 'unavailable')) {
      await select(selected);
    }
  });
}
