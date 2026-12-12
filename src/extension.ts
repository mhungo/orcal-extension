import * as vscode from 'vscode';
import { Projects, projectColorToken } from './projects';
import { ProjectsView } from './view';
import { ProjectTerminals, projectKey, type TerminalOpenOptions } from './terminals';
import { getAgentDisplayName, listSystemProcesses, type AgentKind } from './agentSessions';
import { ProjectEditorGroups } from './editorGroups';
import { ProjectFiles, type FileEntry } from './projectFiles';
import { chooseDestination } from './navigation';
import { ProjectBranches } from './git';
import { TerminalOutputTracker } from './terminalOutput';
import { RemoteConnectController } from './remoteConnect';
import {
  parseUriList,
  readClipboardImageToFile,
  saveDroppedImageBuffer,
  shouldRedirectDroppedTab,
  shouldRouteSplitTabIntoOrcal,
  type TerminalDropBehavior
} from './terminalPath';

interface ProjectSelection {
  terminal?: TerminalOpenOptions;
  request?: number;
  preserveFocus?: boolean;
}

export function activate(context: vscode.ExtensionContext): void {
  const projects = new Projects(context.workspaceState);
  const terminals = new ProjectTerminals(context.workspaceState);
  const groups = new ProjectEditorGroups(() => terminals.tabProjects());
  const branches = new ProjectBranches();
  const tracker = new TerminalOutputTracker();
  const remoteConnect = new RemoteConnectController(projects, terminals, branches, tracker, {
    storageDir: context.globalStorageUri.fsPath,
  });
  const readDropBehavior = (): TerminalDropBehavior => {
    const raw = vscode.workspace.getConfiguration('orcal.terminal').get<string>('dropBehavior', 'imagesAndExternal');
    if (raw === 'allFiles' || raw === 'openInOrcalTab' || raw === 'off') return raw;
    return 'imagesAndExternal';
  };

  const readPreventEditorSplit = (): boolean =>
    vscode.workspace.getConfiguration('orcal.terminal').get<boolean>('preventEditorSplit', true) !== false;

  const view = new ProjectsView(
    context.extensionUri,
    projects,
    terminals,
    branches,
    () => remoteConnect.isRunning(),
    readDropBehavior
  );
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
  let lastFocusedTerminal: {
    group: vscode.TabGroup;
    tab: vscode.Tab;
    terminal: vscode.Terminal;
    blurredAt?: number;
  } | undefined;
  let intentionalFileOpenUntil = 0;
  let agentPollInFlight = false;
  let agentProbeTimer: ReturnType<typeof setTimeout> | undefined;

  const pollAgentProcesses = async () => {
    if (agentPollInFlight || vscode.window.terminals.length === 0) return;
    agentPollInFlight = true;
    try {
      const procs = await listSystemProcesses();
      if (await terminals.syncAgentsFromProcesses(procs)) {
        view.refresh();
        remoteConnect.scheduleBroadcast();
      }
    } finally {
      agentPollInFlight = false;
    }
  };

  const scheduleAgentProbe = (delayMs = 1200) => {
    clearTimeout(agentProbeTimer);
    agentProbeTimer = setTimeout(() => {
      agentProbeTimer = undefined;
      void pollAgentProcesses();
    }, delayMs);
    agentProbeTimer.unref?.();
  };

  const agentPollInterval = setInterval(() => {
    void pollAgentProcesses();
  }, 4000);
  agentPollInterval.unref?.();

  const markIntentionalFileOpen = () => {
    intentionalFileOpenUntil = Date.now() + 250;
  };

  const extractTabFile = (tab: vscode.Tab): { uri: vscode.Uri; filePath: string; isImagePreviewTab: boolean } | undefined => {
    const { input } = tab;
    if (input instanceof vscode.TabInputText && input.uri.scheme === 'file') {
      return { uri: input.uri, filePath: input.uri.fsPath, isImagePreviewTab: false };
    }
    if (input instanceof vscode.TabInputCustom && input.uri.scheme === 'file') {
      return {
        uri: input.uri,
        filePath: input.uri.fsPath,
        isImagePreviewTab: input.viewType === 'imagePreview.previewEditor'
      };
    }
    if (input instanceof vscode.TabInputNotebook && input.uri.scheme === 'file') {
      return { uri: input.uri, filePath: input.uri.fsPath, isImagePreviewTab: false };
    }
    return undefined;
  };

  const collectLocalPaths = (first?: unknown, rest?: unknown[]): string[] => {
    const items = Array.isArray(rest) && rest.length > 0 ? rest : (first !== undefined ? [first] : []);
    const paths: string[] = [];
    const seen = new Set<string>();
    const pushUri = (uri: vscode.Uri | undefined) => {
      if (uri?.scheme === 'file' && uri.fsPath && !seen.has(uri.fsPath)) {
        seen.add(uri.fsPath);
        paths.push(uri.fsPath);
      }
    };
    for (const item of items) {
      if (item instanceof vscode.Uri) {
        pushUri(item);
      } else if (item && typeof item === 'object' && 'uri' in item && item.uri instanceof vscode.Uri) {
        pushUri(item.uri);
      } else if (typeof item === 'string' && item.trim()) {
        for (const parsed of parseUriList(item)) {
          if (!seen.has(parsed)) {
            seen.add(parsed);
            paths.push(parsed);
          }
        }
      }
    }
    if (!paths.length && vscode.window.activeTextEditor?.document.uri.scheme === 'file') {
      pushUri(vscode.window.activeTextEditor.document.uri);
    }
    return paths;
  };

  const resolveOrOpenTargetTerminal = async (
    projectId?: string,
    sessionId?: string
  ): Promise<vscode.Terminal | undefined> => {
    const targetProjectId = projectId ?? projects.activeId;
    if (targetProjectId) {
      const existing = terminals.findLive(targetProjectId, sessionId);
      if (existing) {
        if (projectId && projectId !== projects.activeId) {
          const folder = projects.find(projectId);
          if (folder) await select(folder, { terminal: { sessionId } });
        }
        return terminals.findLive(targetProjectId, sessionId) ?? existing;
      }
      const folder = projects.find(targetProjectId);
      if (folder) {
        await select(folder, { terminal: sessionId ? { sessionId, reopen: true } : {} });
        return terminals.findLive(targetProjectId, sessionId) ?? terminals.findLive(targetProjectId);
      }
    }
    return vscode.window.activeTerminal;
  };

  const refreshViews = () => {
    const active = projects.find(projects.activeId);
    files.setProject(active);
    view.refresh();
    remoteConnect.scheduleBroadcast();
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
    markIntentionalFileOpen();
    return layout(async () => {
      if (request !== switchRequest || projects.activeId !== id ||
        vscode.workspace.getWorkspaceFolder(uri)?.uri.toString() !== id) return;
      const { group } = await groups.show(id);
      if (request !== switchRequest || !vscode.window.tabGroups.all.includes(group)) return;
      markIntentionalFileOpen();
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
    const prevTab = observedTab;
    const focusChanged = group !== observedGroup || active !== observedTab;
    const tabs = group.tabs;
    const orderChanged = group !== observedGroup || tabs.length !== observedOrder.length ||
      tabs.some((tab, index) => tab !== observedOrder[index].tab || tab.isPinned !== observedOrder[index].pinned);
    observedGroup = group;
    observedTab = active;
    if (active?.input instanceof vscode.TabInputTerminal) {
      intentionalFileOpenUntil = 0;
      const term = terminals.terminalForTab(active);
      if (term) {
        lastFocusedTerminal = { group, tab: active, terminal: term };
      }
    } else if (prevTab?.input instanceof vscode.TabInputTerminal && lastFocusedTerminal && !lastFocusedTerminal.blurredAt) {
      lastFocusedTerminal.blurredAt = Date.now();
    }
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

  const pickAgentChoice = async (title: string): Promise<{ kind: AgentKind; resume: boolean } | undefined> => {
    const items: Array<vscode.QuickPickItem & { agentKind: AgentKind; resume: boolean }> = [
      {
        label: '$(hubot) Claude Code',
        description: 'claude',
        detail: 'Start a new interactive Claude Code session in this project',
        agentKind: 'claude',
        resume: false
      },
      {
        label: '$(history) Claude Code — Resume Last Session',
        description: 'claude --continue',
        detail: 'Continue the most recent Claude Code conversation in this project directory',
        agentKind: 'claude',
        resume: true
      },
      {
        label: '$(hubot) Codex',
        description: 'codex',
        detail: 'Start a new interactive OpenAI Codex session in this project',
        agentKind: 'codex',
        resume: false
      },
      {
        label: '$(history) Codex — Resume Last Session',
        description: 'codex resume --last',
        detail: 'Resume the most recent Codex session in this project directory',
        agentKind: 'codex',
        resume: true
      },
      {
        label: '$(hubot) Antigravity (agy)',
        description: 'agy',
        detail: 'Start a new interactive Antigravity CLI session in this project',
        agentKind: 'agy',
        resume: false
      },
      {
        label: '$(history) Antigravity (agy) — Resume Last Session',
        description: 'agy --continue',
        detail: 'Continue the most recent Antigravity conversation in this project directory',
        agentKind: 'agy',
        resume: true
      }
    ];
    const picked = await vscode.window.showQuickPick(items, {
      title,
      placeHolder: 'Select an AI coding agent to launch or resume'
    });
    return picked ? { kind: picked.agentKind, resume: picked.resume } : undefined;
  };

  const terminalActions = async (id: string, sessionId: string) => {
    const session = terminals.list(id).find((item) => item.id === sessionId);
    const folder = projects.find(id);
    if (!session || !folder) return;
    const savedAgent = terminals.savedAgentForSession(id, sessionId);
    const options: Array<{ label: string; description?: string; action: string }> = session.status === 'unavailable'
      ? [
          {
            label: 'Reopen Terminal',
            description: savedAgent?.wasRunning ? `Auto-resumes ${getAgentDisplayName(savedAgent.kind)}` : undefined,
            action: 'reopen'
          },
          ...(savedAgent
            ? [{
                label: `Reopen & Resume ${getAgentDisplayName(savedAgent.kind)}`,
                description: savedAgent.sessionId ? `Session ${savedAgent.sessionId}` : 'Continue last conversation',
                action: 'reopenResume'
              }]
            : []),
          { label: 'Forget Unavailable Session', action: 'forget' }
        ]
      : [
          { label: 'Rename Terminal…', action: 'rename' },
          { label: 'Change Terminal Color…', action: 'color' },
          ...(savedAgent
            ? [{
                label: `Resume ${getAgentDisplayName(savedAgent.kind)} Session`,
                description: savedAgent.sessionId ? `Session ${savedAgent.sessionId}` : 'Continue last conversation',
                action: 'resumeAgent'
              }]
            : []),
          {
            label: 'Start / Resume AI Agent (Claude, Codex, Agy)…',
            action: 'pickAgent'
          }
        ];
    const choice = await vscode.window.showQuickPick(options, { title: session.name });
    if (choice?.action === 'reopen') await layout(() => select(folder, { terminal: { sessionId, reopen: true } }));
    if (choice?.action === 'reopenResume' && savedAgent) {
      await layout(async () => {
        await select(folder, { terminal: { sessionId, reopen: true } });
        if (!savedAgent.wasRunning) {
          await terminals.resumeSessionAgent(id, sessionId, savedAgent.kind);
        }
      });
      scheduleAgentProbe();
    }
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
    if (choice?.action === 'resumeAgent' && savedAgent) {
      await layout(async () => {
        await select(folder, { terminal: { sessionId } });
        await terminals.resumeSessionAgent(id, sessionId, savedAgent.kind);
      });
      scheduleAgentProbe();
    }
    if (choice?.action === 'pickAgent') {
      const agentChoice = await pickAgentChoice(`Launch AI Agent in ${session.name}`);
      if (!agentChoice) return;
      await layout(async () => {
        await select(folder, { terminal: { sessionId } });
        if (agentChoice.resume) {
          await terminals.resumeSessionAgent(id, sessionId, agentChoice.kind);
        } else {
          const liveTerm = terminals.findLive(id, sessionId);
          if (liveTerm) {
            terminals.noteCommandStarted(liveTerm, agentChoice.kind);
            liveTerm.show(false);
            liveTerm.sendText(agentChoice.kind, true);
          }
        }
      });
      scheduleAgentProbe();
    }
  };

  const fileCommand = (id: string, action: (entry?: FileEntry) => Promise<void>) =>
    vscode.commands.registerCommand(id, (entry?: FileEntry) => run(() => action(entry)));

  const bindTrackedTerminal = (terminal: vscode.Terminal) => {
    const info = terminals.sessionInfo(terminal);
    if (info?.projectId) {
      tracker.bindTerminalSession(terminal, info.sessionId, info.projectId);
      remoteConnect.scheduleBroadcast();
    }
  };

  const emitTerminalStatus = (terminal: vscode.Terminal) => {
    const info = terminals.sessionInfo(terminal);
    if (info?.projectId) {
      const output = tracker.getOutput(info.sessionId);
      remoteConnect.notifyTerminalStatus({
        projectId: info.projectId,
        terminalId: info.sessionId,
        status: info.status,
        shell: info.shell,
        cwd: info.cwd,
        shellIntegrationActive: info.shellIntegrationActive,
        lastCommand: output?.lastCommand,
        lastExitCode: output?.lastExitCode,
      });
    } else {
      remoteConnect.scheduleBroadcast();
    }
  };

  const handleShellExecutionStart = (event: vscode.TerminalShellExecutionStartEvent) => {
    // CRITICAL: Invoke execution.read() synchronously before any await.
    const stream = event.execution.read();
    const terminal = event.terminal;
    const command = event.execution.commandLine.value || undefined;
    const cwdUri = event.execution.cwd ?? terminal.shellIntegration?.cwd;
    const cwd = cwdUri ? (cwdUri.scheme === 'file' ? cwdUri.fsPath : cwdUri.toString()) : undefined;
    const timestamp = new Date().toISOString();

    const agentChanged = command ? terminals.noteCommandStarted(terminal, command) : false;
    if (terminals.commandStarted(event, projects.activeId) || agentChanged) {
      view.refresh();
    }
    if (agentChanged) {
      remoteConnect.scheduleBroadcast();
    }

    const info = terminals.sessionInfo(terminal);
    if (info?.projectId) {
      tracker.bindTerminalSession(terminal, info.sessionId, info.projectId);
      tracker.markCommandStart(info.sessionId, info.projectId, { command, cwd, timestamp });
      remoteConnect.notifyTerminalStatus({
        projectId: info.projectId,
        terminalId: info.sessionId,
        status: info.status,
        shell: info.shell,
        cwd: cwd ?? info.cwd,
        shellIntegrationActive: info.shellIntegrationActive,
        lastCommand: command,
      });
    } else {
      tracker.bufferPendingCommandStart(terminal, { command, cwd, timestamp });
    }

    void (async () => {
      try {
        for await (const chunk of stream) {
          const currentInfo = terminals.sessionInfo(terminal);
          if (currentInfo?.projectId) {
            tracker.bindTerminalSession(terminal, currentInfo.sessionId, currentInfo.projectId);
            tracker.appendOutput(currentInfo.sessionId, currentInfo.projectId, chunk, { cwd, command });
          } else {
            tracker.bufferPendingOutput(terminal, chunk, { cwd, command });
          }
        }
      } catch {
        // Ignore stream errors when terminal or shell execution closes unexpectedly
      }
    })();
  };

  context.subscriptions.push(
    files,
    branches,
    terminals,
    remoteConnect,
    tracker.onOutput((event) => remoteConnect.notifyTerminalOutput(event)),
    remoteConnect.onDidChange(() => view.refresh()),
    terminals.onDidForgetSession((sessionId) => {
      tracker.deleteSession(sessionId);
      remoteConnect.scheduleBroadcast();
    }),
    branches.onDidChange(() => {
      view.refresh();
      remoteConnect.scheduleBroadcast();
    }),
    projectStatus,
    {
      dispose: () => {
        clearTimeout(orderTimer);
        clearTimeout(agentProbeTimer);
        clearInterval(agentPollInterval);
      }
    },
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
    vscode.commands.registerCommand('orcal.connectRemote', async () => {
      try {
        let sessionInfo = remoteConnect.getSessionInfo();
        await layout(async () => {
          const activeId = projects.activeId;
          const destination = activeId && projects.find(activeId)
            ? (await groups.show(activeId)).group
            : vscode.window.tabGroups.activeTabGroup;
          const destColumn = destination.viewColumn;
          sessionInfo = await remoteConnect.startOrReveal(destColumn);

          // If VS Code auto-locked the terminal group (🔒) and still opened the
          // WebviewPanel in a new split group below/beside, merge it right back
          // into the active Orcal project group and keep that group maximized.
          const findConnectGroup = () =>
            vscode.window.tabGroups.all.find((g) =>
              g.tabs.some(
                (t) =>
                  t.input instanceof vscode.TabInputWebview &&
                  t.input.viewType.includes('orcal.remoteConnect')
              )
            );
          const panelGroup = findConnectGroup();
          const liveDest = vscode.window.tabGroups.all.find((g) => g.viewColumn === destColumn);
          if (panelGroup && liveDest && panelGroup.viewColumn !== liveDest.viewColumn) {
            await groups.focus(panelGroup);
            const connectIdx = panelGroup.tabs.findIndex(
              (t) =>
                t.input instanceof vscode.TabInputWebview &&
                t.input.viewType.includes('orcal.remoteConnect')
            );
            if (connectIdx >= 0 && panelGroup.activeTab !== panelGroup.tabs[connectIdx]) {
              await vscode.commands.executeCommand('workbench.action.openEditorAtIndex', connectIdx);
            }
            await groups.moveActiveTo(liveDest);
          }
          observeTabs();
        });
        return sessionInfo;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        void vscode.window.showErrorMessage(`Orcal Web Remote Connect: ${message}`);
        throw error;
      }
    }),
    vscode.commands.registerCommand('orcal.disconnectRemote', () => run(() => remoteConnect.stop())),
    vscode.commands.registerCommand('orcal.sendPathToTerminal', (first?: unknown, rest?: unknown[]) => run(async () => {
      const filePaths = collectLocalPaths(first, rest);
      if (!filePaths.length) {
        void vscode.window.showInformationMessage('Select a file or folder to send its path to the terminal.');
        return;
      }
      await layout(async () => {
        const target = await resolveOrOpenTargetTerminal();
        if (!target) {
          void vscode.window.showWarningMessage('Open a project terminal first.');
          return;
        }
        if (terminals.sendPaths(target, filePaths, { focus: true })) {
          const count = filePaths.length;
          vscode.window.setStatusBarMessage(
            `$(terminal) Inserted ${count === 1 ? 'path' : `${count} paths`} into ${target.name}`,
            3000
          );
        }
      }, false);
    })),
    vscode.commands.registerCommand('orcal.pasteImageToTerminal', () => run(async () => {
      const imagePath = await readClipboardImageToFile();
      if (!imagePath) {
        void vscode.window.showInformationMessage('No image found in the clipboard.');
        return;
      }
      await layout(async () => {
        const activeTerm = vscode.window.activeTerminal;
        const target = activeTerm ?? await resolveOrOpenTargetTerminal();
        if (!target) {
          void vscode.window.showWarningMessage('Open a project terminal first.');
          return;
        }
        if (terminals.sendPaths(target, [imagePath], { focus: true })) {
          vscode.window.setStatusBarMessage(
            `$(file-media) Inserted clipboard image path into ${target.name}`,
            3000
          );
        }
      }, false);
    })),
    vscode.commands.registerCommand('orcal.configureDropBehavior', () => run(async () => {
      const current = readDropBehavior();
      const preventSplit = readPreventEditorSplit();
      const mark = (mode: TerminalDropBehavior) => (current === mode ? '$(check) ' : '');
      const choice = await vscode.window.showQuickPick([
        {
          label: `${mark('allFiles')}Drop Link into Terminal (All Files & Images)`,
          description: current === 'allFiles' ? 'Active' : 'allFiles',
          detail: 'Block VS Code editor when dropping/opening any file onto an active Orcal terminal and insert its path (Project Files clicks still open in Orcal).',
          action: 'mode' as const,
          mode: 'allFiles' as TerminalDropBehavior
        },
        {
          label: `${mark('imagesAndExternal')}Drop Link for Images & External Files`,
          description: current === 'imagesAndExternal' ? 'Active' : 'imagesAndExternal (Default)',
          detail: 'Block VS Code editor for images and outside-workspace files dropped onto an Orcal terminal; workspace code files open as tabs.',
          action: 'mode' as const,
          mode: 'imagesAndExternal' as TerminalDropBehavior
        },
        {
          label: `${mark('openInOrcalTab')}Open File as Tab inside Orcal Group`,
          description: current === 'openInOrcalTab' ? 'Active' : 'openInOrcalTab',
          detail: 'Prevent VS Code from splitting editors when dropping/opening files; keep tabs cleanly inside the Orcal project group.',
          action: 'mode' as const,
          mode: 'openInOrcalTab' as TerminalDropBehavior
        },
        {
          label: `${mark('off')}VS Code Default (Hold Shift to Drop Path)`,
          description: current === 'off' ? 'Active' : 'off',
          detail: 'Disable Orcal drop interception and use VS Code default editor drop behavior.',
          action: 'mode' as const,
          mode: 'off' as TerminalDropBehavior
        },
        {
          label: `${preventSplit ? '$(check) ' : ''}Prevent Editor Split on Terminal Drop`,
          description: preventSplit ? 'Enabled' : 'Disabled',
          detail: 'Keep dropped/opened files from creating split editor panes beside an Orcal terminal.',
          action: 'toggleSplit' as const
        }
      ], {
        title: 'Orcal Terminal File Drop Mode',
        placeHolder: 'Choose how Orcal handles files/images dropped or opened on an active terminal'
      });
      if (!choice) return;
      const cfg = vscode.workspace.getConfiguration('orcal.terminal');
      if (choice.action === 'mode') {
        await cfg.update('dropBehavior', choice.mode, vscode.ConfigurationTarget.Global);
      } else {
        await cfg.update('preventEditorSplit', !preventSplit, vscode.ConfigurationTarget.Global);
      }
      view.refresh();
    })),
    vscode.commands.registerCommand('orcal.openFileInOrcalTab', (first?: unknown) => run(async () => {
      const uri = first instanceof vscode.Uri
        ? first
        : (first && typeof first === 'object' && 'uri' in first && first.uri instanceof vscode.Uri ? first.uri : undefined);
      if (!uri) return;
      const folder = vscode.workspace.getWorkspaceFolder(uri) ?? projects.find(projects.activeId);
      markIntentionalFileOpen();
      await layout(async () => {
        markIntentionalFileOpen();
        if (folder && projects.find(folder.uri.toString())) {
          const id = folder.uri.toString();
          const { group } = await groups.show(id);
          await projects.setActive(id);
          await vscode.commands.executeCommand('vscode.open', uri, { viewColumn: group.viewColumn, preview: false });
        } else {
          await vscode.commands.executeCommand('vscode.open', uri, {
            viewColumn: vscode.window.tabGroups.activeTabGroup.viewColumn,
            preview: false
          });
        }
      });
    })),
    vscode.commands.registerCommand('orcal.dropToTerminal', (payload?: unknown) => run(async () => {
      if (!payload || typeof payload !== 'object') return;
      const msg = payload as {
        id?: unknown;
        sessionId?: unknown;
        uriList?: unknown;
        plain?: unknown;
        paths?: unknown;
        images?: unknown;
      };
      const projectId = typeof msg.id === 'string' ? msg.id : projects.activeId;
      const sessionId = typeof msg.sessionId === 'string' ? msg.sessionId : undefined;

      const resolvedPaths: string[] = [];
      const seen = new Set<string>();
      const pushPath = (p: string) => {
        if (p && !seen.has(p)) {
          seen.add(p);
          resolvedPaths.push(p);
        }
      };

      if (typeof msg.uriList === 'string' && msg.uriList.trim()) {
        for (const p of parseUriList(msg.uriList)) pushPath(p);
      }
      if (Array.isArray(msg.paths)) {
        for (const p of msg.paths) {
          if (typeof p === 'string' && p.trim()) pushPath(p.trim());
        }
      }
      if (!resolvedPaths.length && typeof msg.plain === 'string' && msg.plain.trim()) {
        for (const p of parseUriList(msg.plain)) pushPath(p);
      }
      if (Array.isArray(msg.images)) {
        for (const img of msg.images) {
          if (!img || typeof img !== 'object') continue;
          const record = img as { name?: unknown; mimeType?: unknown; base64?: unknown };
          if (typeof record.base64 !== 'string' || !record.base64) continue;
          const buffer = Buffer.from(record.base64, 'base64');
          if (buffer.byteLength > 0 && buffer.byteLength <= 20 * 1024 * 1024) {
            const saved = await saveDroppedImageBuffer(buffer, {
              fileName: typeof record.name === 'string' ? record.name : undefined,
              mimeType: typeof record.mimeType === 'string' ? record.mimeType : undefined
            });
            pushPath(saved);
          }
        }
      }

      if (!resolvedPaths.length) return;
      await layout(async () => {
        const target = await resolveOrOpenTargetTerminal(projectId, sessionId);
        if (!target) {
          void vscode.window.showWarningMessage('Open a project terminal first.');
          return;
        }
        if (terminals.sendPaths(target, resolvedPaths, { focus: true })) {
          const count = resolvedPaths.length;
          vscode.window.setStatusBarMessage(
            `$(terminal) Inserted ${count === 1 ? 'path' : `${count} paths`} into ${target.name}`,
            3000
          );
        }
      }, false);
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
    vscode.commands.registerCommand('orcal.newAgentTerminal', (id?: string, kindArg?: AgentKind, resumeArg?: boolean) => run(async () => {
      const folder = typeof id === 'string'
        ? projects.find(id)
        : (projects.find(projects.activeId) ?? await projects.pick('Choose a project for the AI Agent terminal'));
      if (!folder) return;
      const validKind = kindArg === 'agy' || kindArg === 'claude' || kindArg === 'codex' ? kindArg : undefined;
      const agent = validKind
        ? { kind: validKind, resume: Boolean(resumeArg) }
        : await pickAgentChoice(`New AI Agent Terminal · ${folder.name}`);
      if (!agent) return;
      await layout(() => select(folder, { terminal: { create: true, agent } }));
      scheduleAgentProbe();
    })),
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
      remoteConnect.scheduleBroadcast();
    })),
    vscode.workspace.onDidGrantWorkspaceTrust(() => remoteConnect.scheduleBroadcast()),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('orcal.terminal')) {
        view.refresh();
      }
    }),
    vscode.window.onDidOpenTerminal((terminal) => void run(async () => {
      await terminals.track(terminal);
      bindTrackedTerminal(terminal);
      remoteConnect.scheduleBroadcast();
      scheduleAgentProbe();
    })),
    vscode.window.onDidCloseTerminal((terminal) => void run(async () => {
      await terminals.forget(terminal);
      tracker.clearPendingTerminal(terminal);
      remoteConnect.scheduleBroadcast();
    })),
    vscode.window.onDidChangeTerminalState((terminal) => {
      emitTerminalStatus(terminal);
      scheduleAgentProbe();
    }),
    vscode.window.onDidChangeTerminalShellIntegration(({ terminal }) => {
      if (terminal === vscode.window.activeTerminal) void layout(() => terminals.refreshTitle(terminal), false);
      emitTerminalStatus(terminal);
    }),
    vscode.window.onDidStartTerminalShellExecution(handleShellExecutionStart),
    vscode.window.onDidEndTerminalShellExecution((event) => {
      if (terminals.commandEnded(event, projects.activeId)) view.refresh();
      const terminal = event.terminal;
      terminals.noteCommandEnded(terminal);
      const timestamp = new Date().toISOString();
      const info = terminals.sessionInfo(terminal);
      if (info?.projectId) {
        tracker.bindTerminalSession(terminal, info.sessionId, info.projectId);
        tracker.markCommandEnd(info.sessionId, info.projectId, event.exitCode, timestamp);
        const output = tracker.getOutput(info.sessionId);
        remoteConnect.notifyTerminalStatus({
          projectId: info.projectId,
          terminalId: info.sessionId,
          status: info.status,
          shell: info.shell,
          cwd: info.cwd,
          shellIntegrationActive: info.shellIntegrationActive,
          lastCommand: output?.lastCommand,
          lastExitCode: event.exitCode,
        });
      } else {
        tracker.bufferPendingCommandEnd(terminal, event.exitCode, timestamp);
      }
    }),
    vscode.window.onDidChangeActiveTerminal((terminal) => {
      if (!changingLayout) {
        terminals.rememberFocus(terminal);
        syncFocusedProject();
        if (terminal) void layout(() => terminals.refreshTitle(terminal), false);
      }
      remoteConnect.scheduleBroadcast();
      if (terminal) scheduleAgentProbe();
    }),
    vscode.window.onDidChangeActiveTextEditor(() => {
      if (changingLayout) textFocusChangedDuringLayout = true;
      else syncFocusedProject();
    }),
    vscode.window.tabGroups.onDidChangeTabGroups(observeTabs),
    vscode.window.tabGroups.onDidChangeTabs(({ opened, closed, changed }) => {
      const resolvePrevTerminalContext = (): { group: vscode.TabGroup; terminal: vscode.Terminal } | undefined => {
        if (observedGroup && observedTab?.input instanceof vscode.TabInputTerminal) {
          const term = terminals.terminalForTab(observedTab);
          if (term) return { group: observedGroup, terminal: term };
        }
        if (
          lastFocusedTerminal &&
          vscode.window.terminals.includes(lastFocusedTerminal.terminal) &&
          (lastFocusedTerminal.blurredAt === undefined || Date.now() - lastFocusedTerminal.blurredAt < 500)
        ) {
          return { group: lastFocusedTerminal.group, terminal: lastFocusedTerminal.terminal };
        }
        return undefined;
      };

      const prevCtx =
        !changingLayout && opened.length > 0 && Date.now() > intentionalFileOpenUntil
          ? resolvePrevTerminalContext()
          : undefined;

      if (prevCtx) {
        const prevGroup = prevCtx.group;
        const prevTerminal = prevCtx.terminal;
        const openedInSameGroup = opened.every((tab) => tab.group === prevGroup);
        const openedInNewSplitGroup = opened.every((tab) => tab.group !== prevGroup);
        const behavior = readDropBehavior();
        const preventEditorSplit = readPreventEditorSplit();

        if ((openedInSameGroup || openedInNewSplitGroup) && behavior !== 'off') {
          const extracted = opened.map(extractTabFile);
          const workspaceRoots = (vscode.workspace.workspaceFolders ?? [])
            .filter(({ uri }) => uri.scheme === 'file')
            .map(({ uri }) => uri.fsPath);

          if (
            extracted.every((info): info is { uri: vscode.Uri; filePath: string; isImagePreviewTab: boolean } =>
              Boolean(info) &&
              shouldRedirectDroppedTab({
                behavior,
                filePath: info!.filePath,
                isImagePreviewTab: info!.isImagePreviewTab,
                workspaceRoots
              })
            )
          ) {
            const filePaths = extracted.map((info) => info.filePath);
            const tabsToClose = [...opened];
            const prevGroupColumn = prevGroup.viewColumn;
            ++switchRequest;
            void layout(async () => {
              const liveTabs = tabsToClose.filter((tab) =>
                vscode.window.tabGroups.all.some((group) => group.tabs.includes(tab))
              );
              if (liveTabs.length) {
                await vscode.window.tabGroups.close(liveTabs, true);
              }
              const livePrevGroup = vscode.window.tabGroups.all.find((g) => g.viewColumn === prevGroupColumn);
              if (openedInNewSplitGroup && vscode.window.tabGroups.all.length > 1 && livePrevGroup) {
                await groups.finishTerminalRestore(livePrevGroup);
              }
              if (vscode.window.terminals.includes(prevTerminal)) {
                terminals.sendPaths(prevTerminal, filePaths, { focus: true });
                const count = filePaths.length;
                vscode.window.setStatusBarMessage(
                  `$(terminal) Inserted ${count === 1 ? 'path' : `${count} paths`} into ${prevTerminal.name}`,
                  3000
                );
              }
              observeTabs();
            }, false);
            return;
          }

          if (
            extracted.every((info): info is { uri: vscode.Uri; filePath: string; isImagePreviewTab: boolean } => Boolean(info)) &&
            shouldRouteSplitTabIntoOrcal({ behavior, preventEditorSplit, openedInNewSplitGroup })
          ) {
            const firstTab = opened[0];
            const firstUri = extracted[0].uri;
            const prevGroupColumn = prevGroup.viewColumn;
            const splitColumn = firstTab.group.viewColumn;
            ++switchRequest;
            void layout(async () => {
              const liveSplit =
                vscode.window.tabGroups.all.find((g) => g.tabs.includes(firstTab)) ??
                vscode.window.tabGroups.all.find((g) => g.viewColumn === splitColumn);
              if (!liveSplit) {
                observeTabs();
                return;
              }
              const ownerFolder = vscode.workspace.getWorkspaceFolder(firstUri);
              let destination = vscode.window.tabGroups.all.find((g) => g.viewColumn === prevGroupColumn);
              if (ownerFolder && projects.find(ownerFolder.uri.toString())) {
                const ownerId = ownerFolder.uri.toString();
                if (ownerId !== projects.activeId) {
                  await projects.setActive(ownerId);
                  destination = (await groups.show(ownerId)).group;
                }
              }
              if (destination && destination.viewColumn !== liveSplit.viewColumn) {
                await groups.focus(liveSplit);
                const tabIndex = liveSplit.tabs.indexOf(firstTab);
                if (tabIndex >= 0 && liveSplit.activeTab !== firstTab) {
                  await vscode.commands.executeCommand('workbench.action.openEditorAtIndex', tabIndex);
                }
                await groups.moveActiveTo(destination);
                scheduleTabOrdering();
              }
              observeTabs();
            }, false);
            return;
          }
        }
      }

      if ([...opened, ...closed, ...changed].some((tab) => tab.group.isActive)) observeTabs();
      if (!changingLayout && [...opened, ...closed, ...changed].some(({ input }) => input instanceof vscode.TabInputTerminal)) {
        void terminals.syncTabLayout();
      }
      if (changed.some(({ input }) => input instanceof vscode.TabInputTerminal)) {
        view.refresh();
        remoteConnect.scheduleBroadcast();
      } else if ([...opened, ...closed].some(({ input }) => input instanceof vscode.TabInputTerminal)) {
        remoteConnect.scheduleBroadcast();
      }
    })
  );

  void layout(async () => {
    await projects.assignColors();
    await branches.refresh(projects.folders);
    const folder = await projects.remember(vscode.window.activeTextEditor);
    if (folder && !context.workspaceState.get('orcal.activeProject')) {
      await projects.setActive(folder.uri.toString());
    }
    await terminals.recoverRevivedTerminals();
    for (const terminal of vscode.window.terminals) {
      bindTrackedTerminal(terminal);
    }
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
    observeTabs();
    if (vscode.workspace.workspaceFile?.scheme === 'file') {
      await vscode.commands.executeCommand('orcal.projects.focus', { preserveFocus: true });
    }
    const resumed = await terminals.resumePendingAgents();
    if (resumed > 0) {
      view.refresh();
      remoteConnect.scheduleBroadcast();
      scheduleAgentProbe();
    }
  });
}
