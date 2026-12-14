import * as path from 'node:path';
import * as vscode from 'vscode';
import { Projects, projectColorToken } from './projects';
import { shouldOpenIsolatedWindow, shouldSwitchWindowFolder } from './projectRegistry';
import { ProjectsView } from './view';
import { followTerminalBottom } from './terminalScroll';
import { ProjectTerminals, projectKey, type TerminalOpenOptions } from './terminals';
import { getAgentDisplayName, listSystemProcesses, type AgentKind } from './agentSessions';
import { captureTmuxPane, readLiveAgentTranscript } from './agentTranscript';
import {
  classifyAgentActivity,
  shouldNotifyAgentTransition,
  type AgentAlertMode
} from './agentState';
import { drainEvents, hooksInstalled, installHooks, removeHooks } from './sessionHooks';
import { createQuotaStatus } from './quotaStatus';
import { buildAgentRows, tabTitle, type AgentRow } from './agentBoard';
import { ConversationReader, ProjectHistoryReader, type ConversationInfo } from './agentTitles';
import {
  createGitWorktree,
  getGitTopLevel,
  listGitWorktrees,
  removeGitWorktree
} from './gitWorktrees';
import {
  formatDiffCommentForAgent,
  getFileDiffDetail,
  getProjectDiffSummary
} from './gitDiff';
import {
  buildPrFeedbackPrompt,
  commitProjectChanges,
  createProjectPr,
  getProjectPrStatus,
  pushProjectBranch
} from './gitPr';
import { ProjectEditorGroups } from './editorGroups';
import { ProjectFiles, type FileEntry } from './projectFiles';
import { chooseDestination } from './navigation';
import { ProjectBranches } from './git';
import { TerminalOutputTracker } from './terminalOutput';
import { RemoteConnectController } from './remoteConnect';
import type { RemoteActionHandlers, RemoteTerminalKey } from './remoteTypes';
import {
  parseUriList,
  quotePathForShell,
  readClipboardImageToFile,
  saveDroppedImageBuffer,
  saveUploadedFileBuffer,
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
  const projects = new Projects(context.workspaceState, context.globalState);
  const terminals = new ProjectTerminals(context.workspaceState, () => projects.folders);
  const groups = new ProjectEditorGroups(() => terminals.tabProjects(), (uri) => projects.ownerOf(uri));
  const branches = new ProjectBranches();
  const tracker = new TerminalOutputTracker();
  const REMOTE_KEY_SEQUENCES: Record<RemoteTerminalKey, string> = {
    'ctrl+c': '\x03',
    'ctrl+d': '\x04',
    'ctrl+l': '\x0c',
    enter: '\r',
    esc: '\x1b',
    tab: '\t',
    up: '\x1b[A',
    down: '\x1b[B',
    y: 'y\r',
    n: 'n\r',
  };

  const projectGitMeta = new Map<string, { changedFilesCount: number; isWorktree: boolean }>();
  const lastAgentNotified = new Map<string, number>();

  const readAgentAlertMode = (): AgentAlertMode => {
    const raw = vscode.workspace.getConfiguration('orcal.notifications').get<string>('agentAlerts', 'needsInput');
    if (raw === 'all' || raw === 'off') return raw;
    return 'needsInput';
  };

  const refreshProjectGitMeta = async (folder?: vscode.WorkspaceFolder) => {
    const targets = folder ? [folder] : projects.folders;
    let changed = false;
    await Promise.all(targets.map(async (f) => {
      if (f.uri.scheme !== 'file') return;
      const id = f.uri.toString();
      try {
        const [diff, worktrees] = await Promise.all([
          getProjectDiffSummary(f.uri.fsPath),
          listGitWorktrees(f.uri.fsPath),
        ]);
        const normalizedFolder = path.resolve(f.uri.fsPath);
        const matchingWt = worktrees.find((w) => path.resolve(w.path) === normalizedFolder);
        const next = {
          changedFilesCount: diff.isGitRepo ? diff.files.length : 0,
          isWorktree: Boolean(matchingWt && !matchingWt.isMain),
        };
        const prev = projectGitMeta.get(id);
        if (!prev || prev.changedFilesCount !== next.changedFilesCount || prev.isWorktree !== next.isWorktree) {
          projectGitMeta.set(id, next);
          changed = true;
        }
      } catch {
        // Ignore git meta lookup failures for non-git folders
      }
    }));
    if (changed) {
      view.refresh();
      remoteConnect.scheduleBroadcast();
    }
  };

  const createWorktreeForFolder = async (
    folder: vscode.WorkspaceFolder,
    branchName: string,
    agentKind?: AgentKind
  ): Promise<{ worktreePath: string; branch: string; copiedFiles: string[]; setupScript?: string }> => {
    const gitCfg = vscode.workspace.getConfiguration('orcal.git');
    const worktreeRoot = gitCfg.get<string>('worktreeRoot', '') ?? '';
    const setupScript = gitCfg.get<string>('worktreeSetupScript', '') ?? '';
    const copyFiles = gitCfg.get<string[]>('worktreeCopyFiles', ['.env', '.env.local']) ?? ['.env', '.env.local'];

    const created = await createGitWorktree(
      {
        repoPath: folder.uri.fsPath,
        branchName,
        worktreeRoot,
        copyFiles,
      },
      setupScript
    );

    const wtUri = vscode.Uri.file(created.worktreePath);
    const wtName = `${folder.name} (${created.branch})`;
    if (projects.isDetachedMode) {
      await projects.registerExternalProject(wtUri, wtName);
      await projects.assignColors();
      await branches.refresh(projects.folders);
      refreshViews();
      const wtFolder = projects.find(wtUri.toString());
      if (wtFolder) {
        await layout(() =>
          select(wtFolder, {
            terminal: {
              create: true,
              ...(agentKind ? { agent: { kind: agentKind, resume: false } } : {}),
              ...(created.setupScript ? { initialCommand: created.setupScript } : {}),
            },
          })
        );
        void refreshProjectGitMeta(wtFolder);
      }
      return created;
    }
    if (projects.isSingleFolderMode) {
      await projects.registerExternalProject(wtUri, wtName);
      await projects.assignColors();
      await branches.refresh(projects.folders);
      refreshViews();
      await projects.openInSameWindow({ uri: wtUri, name: wtName, index: 0 });
      return created;
    }
    if (projects.isIsolatedMode) {
      await projects.registerExternalProject(wtUri, wtName);
      await projects.assignColors();
      await branches.refresh(projects.folders);
      refreshViews();
      await projects.openInIsolatedWindow({ uri: wtUri, name: wtName, index: 0 });
      return created;
    }

    const existingFolders = vscode.workspace.workspaceFolders ?? [];
    const alreadyInWs = existingFolders.some((f) => path.resolve(f.uri.fsPath) === path.resolve(created.worktreePath));
    if (!alreadyInWs) {
      vscode.workspace.updateWorkspaceFolders(existingFolders.length, 0, {
        uri: wtUri,
        name: wtName,
      });
    }

    // Wait briefly for VS Code to register the newly added workspace folder
    let wtFolder = projects.find(wtUri.toString());
    for (let i = 0; i < 20 && !wtFolder; i++) {
      await new Promise((r) => setTimeout(r, 50));
      wtFolder = (vscode.workspace.workspaceFolders ?? []).find(
        (f) => path.resolve(f.uri.fsPath) === path.resolve(created.worktreePath)
      );
    }

    if (wtFolder) {
      await projects.assignColors();
      await branches.refresh(projects.folders);
      await layout(() =>
        select(wtFolder!, {
          terminal: {
            create: true,
            ...(agentKind ? { agent: { kind: agentKind, resume: false } } : {}),
            ...(created.setupScript ? { initialCommand: created.setupScript } : {}),
          },
        })
      );
      void refreshProjectGitMeta(wtFolder);
    }
    return created;
  };

  const readFocusOnRemoteInput = (): boolean =>
    vscode.workspace.getConfiguration('orcal.remoteConnect').get<boolean>('focusTerminalOnInput', true) !== false;

  const remoteLockStatus = vscode.window.createStatusBarItem('orcal.remoteControlStatus', vscode.StatusBarAlignment.Left, 24);
  remoteLockStatus.name = 'Orcal Remote Control';
  remoteLockStatus.command = 'orcal.connectRemote';
  let lastRemoteControlledName: string | undefined;

  const updateRemoteStatusBar = () => {
    const info = remoteConnect.getSessionInfo();
    if (!info.running) {
      lastRemoteControlledName = undefined;
      remoteLockStatus.hide();
      return;
    }
    if (lastRemoteControlledName && info.allowInteraction) {
      remoteLockStatus.text = `$(lock) Remote → ${lastRemoteControlledName}`;
      remoteLockStatus.tooltip = `Web Remote Connect (${info.connectedClients} viewer(s)) — locked to ${lastRemoteControlledName}. Click to open Remote Connect.`;
    } else {
      remoteLockStatus.text = `$(radio-tower) Remote ${info.connectedClients > 0 ? `(${info.connectedClients})` : 'Live'}`;
      remoteLockStatus.tooltip = 'Orcal Web Remote Connect is running. Click to view QR code or toggle Read-Only.';
    }
    remoteLockStatus.show();
  };

  const focusTerminalForRemote = async (projectId: string, terminalId: string, target: vscode.Terminal) => {
    lastRemoteControlledName = target.name;
    updateRemoteStatusBar();
    if (!readFocusOnRemoteInput()) return;
    const folder = projects.find(projectId);
    if (folder) {
      await layout(() => select(folder, { terminal: { sessionId: terminalId } }), false);
    }
    if (vscode.window.terminals.includes(target)) {
      target.show(false);
    }
  };

  const sendRemoteTextToTerminal = async (
    target: vscode.Terminal,
    projectId: string,
    terminalId: string,
    text: string,
    submit: boolean
  ) => {
    const savedAgent = terminals.savedAgentForSession(projectId, terminalId);
    const isAgentTui = Boolean(savedAgent?.wasRunning);
    if (submit && text.length > 0 && isAgentTui) {
      // Ink / ratatui TUIs (agy, claude, codex) use bracketed paste mode;
      // sending text then CR after a short pause ensures reliable submission.
      target.sendText(text, false);
      await new Promise((r) => setTimeout(r, 70));
      if (vscode.window.terminals.includes(target)) {
        target.sendText('\r', false);
      }
    } else if (submit && text.length === 0) {
      target.sendText('\r', false);
    } else {
      target.sendText(text, submit);
    }
  };

  let transcriptSyncInFlight = false;
  const lastTranscriptMtime = new Map<string, number>();

  const syncAgentFallbackOutputs = async () => {
    if (transcriptSyncInFlight || !remoteConnect.isRunning()) return;
    const liveDetails = terminals.allLiveSessionDetails();
    if (!liveDetails.length) return;
    transcriptSyncInFlight = true;
    try {
      const useTmux = vscode.workspace.getConfiguration('orcal.terminal').get<boolean>('useTmuxPersistence', false) === true;
      const now = Date.now();
      for (const detail of liveDetails) {
        if (useTmux) {
          const captured = await captureTmuxPane(detail.id);
          if (captured && captured.lines.length > 0) {
            tracker.replaceLines(detail.id, detail.projectId, captured.lines, { cwd: detail.cwd });
            continue;
          }
        }
        if (!detail.agent) continue;
        const folder = projects.find(detail.projectId);
        const cwd = detail.cwd || (folder?.uri.scheme === 'file' ? folder.uri.fsPath : undefined);
        if (!cwd) continue;

        const existing = tracker.getOutput(detail.id);
        const hasFreshPtyOutput =
          existing &&
          existing.lines.length > 0 &&
          existing.lastOutputAt !== undefined &&
          now - existing.lastOutputAt < 3000;
        if (hasFreshPtyOutput && !lastTranscriptMtime.has(detail.id)) {
          continue;
        }

        const savedAgent = terminals.savedAgentForSession(detail.projectId, detail.id);
        const transcript = readLiveAgentTranscript({
          kind: detail.agent,
          cwd,
          sessionId: savedAgent?.sessionId,
        });
        if (!transcript || transcript.lines.length === 0) continue;

        const prevMtime = lastTranscriptMtime.get(detail.id) ?? 0;
        const shouldApply =
          !existing ||
          existing.lines.length === 0 ||
          transcript.updatedAtMs > prevMtime ||
          (existing.lastOutputAt !== undefined && transcript.updatedAtMs > existing.lastOutputAt);

        if (shouldApply) {
          lastTranscriptMtime.set(detail.id, transcript.updatedAtMs);
          tracker.replaceLines(detail.id, detail.projectId, transcript.lines, { cwd });
        }
      }
    } finally {
      transcriptSyncInFlight = false;
    }
  };

  const remoteActionHandlers: RemoteActionHandlers = {
    sendTerminalInput: async ({ projectId, terminalId, text, submit }) => {
      const target = terminals.findLive(projectId, terminalId);
      if (!target) {
        return { ok: false, message: 'Terminal is closed or unavailable. Tap Reopen first.' };
      }
      await focusTerminalForRemote(projectId, terminalId, target);
      const addNewLine = submit !== false;
      if (addNewLine && text.trim()) {
        if (terminals.noteCommandStarted(target, text)) {
          view.refresh();
        }
      }
      await sendRemoteTextToTerminal(target, projectId, terminalId, text, addNewLine);
      scheduleAgentProbe();
      setTimeout(() => { void syncAgentFallbackOutputs(); }, 800);
      setTimeout(() => { void syncAgentFallbackOutputs(); }, 2500);
      remoteConnect.scheduleBroadcast();
      return { ok: true, terminalId };
    },
    sendTerminalKey: async ({ projectId, terminalId, key }) => {
      const target = terminals.findLive(projectId, terminalId);
      if (!target) {
        return { ok: false, message: 'Terminal is closed or unavailable.' };
      }
      await focusTerminalForRemote(projectId, terminalId, target);
      const seq = REMOTE_KEY_SEQUENCES[key];
      target.sendText(seq, false);
      scheduleAgentProbe();
      setTimeout(() => { void syncAgentFallbackOutputs(); }, 700);
      remoteConnect.scheduleBroadcast();
      return { ok: true, terminalId };
    },
    createTerminal: async ({ projectId, agent, resume }) => {
      const folder = projects.find(projectId);
      if (!folder) {
        return { ok: false, message: 'Project folder not found in workspace.' };
      }
      await layout(() => select(folder, {
        terminal: agent
          ? { create: true, agent: { kind: agent, resume: Boolean(resume) } }
          : { create: true }
      }));
      const live = terminals.findLive(projectId);
      const info = live ? terminals.sessionInfo(live) : undefined;
      scheduleAgentProbe();
      remoteConnect.scheduleBroadcast();
      return { ok: true, terminalId: info?.sessionId };
    },
    focusTerminal: async ({ projectId, terminalId }) => {
      const folder = projects.find(projectId);
      if (!folder) {
        return { ok: false, message: 'Project folder not found in workspace.' };
      }
      const session = terminals.list(projectId).find((s) => s.id === terminalId);
      if (!session) {
        return { ok: false, message: 'Terminal session not found.' };
      }
      await layout(() => select(folder, {
        terminal: session.status === 'unavailable'
          ? { sessionId: terminalId, reopen: true }
          : { sessionId: terminalId }
      }));
      scheduleAgentProbe();
      remoteConnect.scheduleBroadcast();
      return { ok: true, terminalId };
    },
    resumeTerminalAgent: async ({ projectId, terminalId }) => {
      const folder = projects.find(projectId);
      if (!folder) {
        return { ok: false, message: 'Project folder not found in workspace.' };
      }
      const session = terminals.list(projectId).find((s) => s.id === terminalId);
      if (!session) {
        return { ok: false, message: 'Terminal session not found.' };
      }
      let resumed = false;
      await layout(async () => {
        await select(folder, {
          terminal: session.status === 'unavailable'
            ? { sessionId: terminalId, reopen: true }
            : { sessionId: terminalId }
        });
        resumed = await terminals.resumeSessionAgent(projectId, terminalId);
      });
      if (!resumed) {
        return { ok: false, message: 'No saved AI agent session found for this terminal.' };
      }
      scheduleAgentProbe();
      remoteConnect.scheduleBroadcast();
      return { ok: true, terminalId };
    },
    switchProject: async ({ projectId }) => {
      const folder = projects.find(projectId);
      if (!folder) {
        return { ok: false, message: 'Project folder not found in workspace.' };
      }
      await switchTo(folder, true);
      remoteConnect.scheduleBroadcast();
      return { ok: true };
    },
    uploadToTerminal: async ({ projectId, terminalId, fileName, mimeType, base64, prompt, submit }) => {
      const target = terminals.findLive(projectId, terminalId);
      if (!target) {
        return { ok: false, message: 'Terminal is closed or unavailable.' };
      }
      const buf = Buffer.from(base64, 'base64');
      if (buf.byteLength === 0 || buf.byteLength > 8 * 1024 * 1024) {
        return { ok: false, message: 'Uploaded file must be between 1 byte and 8 MB.' };
      }
      await focusTerminalForRemote(projectId, terminalId, target);
      const savedPath = await saveUploadedFileBuffer(buf, { fileName, mimeType });
      const quoted = quotePathForShell(savedPath, target.state.shell);
      const cleanPrompt = prompt?.trim();
      const textToSend = cleanPrompt ? `${quoted} ${cleanPrompt}` : `${quoted} `;
      await sendRemoteTextToTerminal(target, projectId, terminalId, textToSend, submit !== false && Boolean(cleanPrompt));
      scheduleAgentProbe();
      setTimeout(() => { void syncAgentFallbackOutputs(); }, 900);
      remoteConnect.scheduleBroadcast();
      return { ok: true, terminalId, savedPath };
    },
    sendDiffComment: async ({ projectId, terminalId, filePath, lineRange, comment, snippet }) => {
      const target = terminals.findLive(projectId, terminalId);
      if (!target) {
        return { ok: false, message: 'Select an open terminal for this project first.' };
      }
      await focusTerminalForRemote(projectId, terminalId, target);
      const formatted = formatDiffCommentForAgent({ filePath, lineRange, comment, snippet });
      await sendRemoteTextToTerminal(target, projectId, terminalId, formatted, true);
      scheduleAgentProbe();
      setTimeout(() => { void syncAgentFallbackOutputs(); }, 900);
      remoteConnect.scheduleBroadcast();
      return { ok: true, terminalId };
    },
    getProjectDiff: async (projectId) => {
      const folder = projects.find(projectId);
      if (!folder || folder.uri.scheme !== 'file') {
        throw new Error('Project folder not found.');
      }
      const summary = await getProjectDiffSummary(folder.uri.fsPath);
      const prev = projectGitMeta.get(projectId);
      projectGitMeta.set(projectId, {
        changedFilesCount: summary.isGitRepo ? summary.files.length : 0,
        isWorktree: prev?.isWorktree ?? false,
      });
      return summary;
    },
    getFileDiff: async (projectId, filePath) => {
      const folder = projects.find(projectId);
      if (!folder || folder.uri.scheme !== 'file') {
        throw new Error('Project folder not found.');
      }
      return getFileDiffDetail(folder.uri.fsPath, filePath);
    },
    getProjectPr: async (projectId) => {
      const folder = projects.find(projectId);
      if (!folder || folder.uri.scheme !== 'file') {
        throw new Error('Project folder not found.');
      }
      return getProjectPrStatus(folder.uri.fsPath);
    },
    commitChanges: async ({ projectId, message, push }) => {
      const folder = projects.find(projectId);
      if (!folder || folder.uri.scheme !== 'file') {
        return { ok: false, message: 'Project folder not found.' };
      }
      try {
        const res = await commitProjectChanges(folder.uri.fsPath, message, { stageAll: true, push });
        void refreshProjectGitMeta(folder);
        return { ok: true, message: res.pushed ? `${res.commitSummary} (pushed)` : res.commitSummary };
      } catch (err) {
        return { ok: false, message: err instanceof Error ? err.message : String(err) };
      }
    },
    createPr: async ({ projectId, title, body, draft, base }) => {
      const folder = projects.find(projectId);
      if (!folder || folder.uri.scheme !== 'file') {
        return { ok: false, message: 'Project folder not found.' };
      }
      try {
        const res = await createProjectPr(folder.uri.fsPath, { title, body, draft, base });
        return { ok: true, url: res.url, message: `Created PR: ${res.url}` };
      } catch (err) {
        return { ok: false, message: err instanceof Error ? err.message : String(err) };
      }
    },
    sendPrFeedbackToTerminal: async ({ projectId, terminalId }) => {
      const folder = projects.find(projectId);
      if (!folder || folder.uri.scheme !== 'file') {
        return { ok: false, message: 'Project folder not found.' };
      }
      const target = terminals.findLive(projectId, terminalId);
      if (!target) {
        return { ok: false, message: 'Terminal is closed or unavailable.' };
      }
      const pr = await getProjectPrStatus(folder.uri.fsPath);
      const prompt = buildPrFeedbackPrompt(pr);
      if (!prompt) {
        return { ok: false, message: 'No failing CI checks or PR review comments found.' };
      }
      target.sendText(prompt, true);
      scheduleAgentProbe();
      remoteConnect.scheduleBroadcast();
      return { ok: true, terminalId, message: 'Sent PR/CI feedback to terminal' };
    },
    createWorktree: async ({ projectId, branchName, agent }) => {
      const folder = projects.find(projectId);
      if (!folder || folder.uri.scheme !== 'file') {
        return { ok: false, message: 'Project folder not found.' };
      }
      try {
        const created = await createWorktreeForFolder(folder, branchName, agent);
        return { ok: true, worktreePath: created.worktreePath, message: `Created worktree (${created.branch})` };
      } catch (err) {
        return { ok: false, message: err instanceof Error ? err.message : String(err) };
      }
    },
  };

  const remoteConnect = new RemoteConnectController(projects, terminals, branches, tracker, {
    storageDir: context.globalStorageUri.fsPath,
    state: context.globalState,
    actionHandlers: remoteActionHandlers,
    getProjectMeta: (projectId) => projectGitMeta.get(projectId),
  });
  const readDropBehavior = (): TerminalDropBehavior => {
    const raw = vscode.workspace.getConfiguration('orcal.terminal').get<string>('dropBehavior', 'imagesAndExternal');
    if (raw === 'allFiles' || raw === 'openInOrcalTab' || raw === 'off') return raw;
    return 'imagesAndExternal';
  };

  const readPreventEditorSplit = (): boolean =>
    vscode.workspace.getConfiguration('orcal.terminal').get<boolean>('preventEditorSplit', true) !== false;

  const conversationReader = new ConversationReader();
  const historyReader = new ProjectHistoryReader();
  let conversations = new Map<string, ConversationInfo>();
  let agentRows = new Map<string, AgentRow[]>();
  const view = new ProjectsView(
    context.extensionUri,
    projects,
    terminals,
    branches,
    () => remoteConnect.isRunning(),
    readDropBehavior,
    (id) => projectGitMeta.get(id),
    (id) => agentRows.get(id) ?? [],
    (id) => {
      const folder = projects.find(id);
      return folder ? historyReader.cached(folder.uri.fsPath) : [];
    },
    async (id) => {
      const folder = projects.find(id);
      if (folder) await historyReader.list(folder.uri.fsPath, folder.uri.toString());
    }
  );
  const files = new ProjectFiles(
    context.workspaceState,
    (root, uri, preview) => openProjectFile(root, uri, preview),
    () => projects.folders,
    (uri) => projects.ownerOf(uri)
  );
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

  const evaluateAgentStates = () => {
    const details = terminals.allLiveSessionDetails();
    if (!details.length) return;
    const alertMode = readAgentAlertMode();
    const now = Date.now();
    let anyChanged = false;

    for (const detail of details) {
      const output = tracker.getOutput(detail.id);
      const prevState = terminals.getActivityState(detail.id)?.state;
      const next = classifyAgentActivity({
        hasAgent: Boolean(detail.agent),
        agentRunning: Boolean(detail.agentRunning),
        commandRunning: detail.status === 'running',
        outputLines: output?.lines ?? [],
        lastOutputAt: output?.lastOutputAt,
        lastExitCode: output?.lastExitCode,
        now,
      });

      if (terminals.setActivityState(detail.id, next)) {
        anyChanged = true;
        remoteConnect.notifyTerminalStatus({
          projectId: detail.projectId,
          terminalId: detail.id,
          status: detail.status,
          shell: detail.shell,
          cwd: detail.cwd,
          shellIntegrationActive: detail.shellIntegrationActive,
          agent: detail.agent,
          agentRunning: detail.agentRunning,
          agentState: next.state,
          agentStateReason: next.reason,
          lastCommand: output?.lastCommand,
          lastExitCode: output?.lastExitCode,
        });

        if (
          detail.agent &&
          shouldNotifyAgentTransition(prevState, next.state, alertMode, lastAgentNotified.get(detail.id), now)
        ) {
          lastAgentNotified.set(detail.id, now);
          const agentLabel = getAgentDisplayName(detail.agent);
          const msg = next.state === 'needs_input'
            ? `${agentLabel} in "${detail.name}" needs your input${next.reason ? ` (${next.reason})` : ''}.`
            : `${agentLabel} in "${detail.name}" finished its task.`;
          void vscode.window.showInformationMessage(msg, 'Focus Terminal').then((choice) => {
            if (choice === 'Focus Terminal') {
              void vscode.commands.executeCommand('orcal.openTerminal', detail.projectId, detail.id);
            }
          });
        }
      }
    }

    if (anyChanged) {
      view.refresh();
    }
  };

  let updatingAgentBoard = false;
  const updateAgentBoard = async () => {
    if (updatingAgentBoard) return;
    updatingAgentBoard = true;
    try {
      const sources = terminals.agentSources();
      conversations = await conversationReader.read(sources.flatMap(({ kind, sessionId }) =>
        sessionId ? [{ kind, sessionId }] : []));
      const next = buildAgentRows(sources, conversations, Date.now());
      if (JSON.stringify([...next]) !== JSON.stringify([...agentRows])) {
        agentRows = next;
        view.refresh();
      }
      if (!changingLayout &&
        vscode.workspace.getConfiguration('orcal.terminal').get<boolean>('agentTabTitles', true) !== false) {
        await terminals.applyAgentTitle((kind, sessionId) => {
          const title = conversations.get(sessionId)?.title;
          return title ? tabTitle(kind, title) : undefined;
        });
      }
    } catch (error) {
      console.warn('Orcal: could not update the agent list.', error);
    } finally {
      updatingAgentBoard = false;
    }
  };

  const agentPollInterval = setInterval(() => {
    void pollAgentProcesses();
    evaluateAgentStates();
    void syncAgentFallbackOutputs();
    void updateAgentBoard();
  }, 2000);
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
        projects.ownerOf(uri)?.uri.toString() !== id) return;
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
    const currentWindowUris = projects.currentWindowFolders.map(({ uri }) => uri.toString());
    if (projects.isSingleFolderMode && shouldSwitchWindowFolder('singleFolder', id, currentWindowUris)) {
      await projects.openInSameWindow(folder);
      return;
    }
    if (
      projects.isIsolatedMode &&
      shouldOpenIsolatedWindow(
        projects.isolationMode,
        id,
        currentWindowUris
      )
    ) {
      await projects.openInIsolatedWindow(folder);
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
        projects.ownerOf(input.uri)?.uri.toString() !== id) {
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
    const usesOrcalList = projects.usesGlobalRegistry;
    const count = terminals.list(id).filter(({ status }) => status !== 'unavailable').length;
    const actionLabel = usesOrcalList ? 'Remove from Orcal List' : 'Remove from Workspace';
    const confirm = await vscode.window.showQuickPick([
      { label: 'Cancel', remove: false },
      {
        label: actionLabel,
        description: 'Files stay on disk',
        detail: count ? `${count} Orcal terminal(s) will keep running. You can undo the removal.`
          : 'You can undo the removal from the Command Palette.',
        remove: true
      }
    ], {
      title: `Remove “${folder.name}”?`,
      placeHolder: usesOrcalList ? 'Confirm removing project from Orcal list' : 'Confirm the workspace change'
    });
    if (!confirm?.remove) return;
    const wasActive = id === projects.activeId;
    await projects.remove(folder);
    const next = projects.find(projects.activeId);
    const switchesWindow = projects.isSingleFolderMode || projects.isIsolatedMode;
    if (
      wasActive &&
      next &&
      (!switchesWindow ||
        (projects.currentWindowFolders.length === 1 &&
          projects.currentWindowFolders[0].uri.toString() === next.uri.toString()))
    ) {
      await select(next);
    }
    void vscode.window.showInformationMessage(
      usesOrcalList
        ? `Removed “${folder.name}” from Orcal Projects.`
        : `Removed “${folder.name}” from this workspace.`,
      'Undo'
    ).then((choice) => {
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
        label: '$(hubot) Oh My Pi',
        description: 'omp',
        detail: 'Start a new interactive omp session in this project',
        agentKind: 'omp',
        resume: false
      },
      {
        label: '$(history) Oh My Pi — Resume Last Session',
        description: 'omp --continue',
        detail: 'Continue the most recent omp session in this project directory',
        agentKind: 'omp',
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

  let readingHookSessions = false;
  const readHookSessions = async () => {
    if (readingHookSessions) return;
    readingHookSessions = true;
    try {
      await drainEvents((session) => terminals.noteHookSession(session));
    } catch (error) {
      console.warn('Orcal: could not read agent session events.', error);
    } finally {
      readingHookSessions = false;
    }
  };

  if (context.extensionMode === vscode.ExtensionMode.Production) {
    context.subscriptions.push(createQuotaStatus());
    void run(async () => {
      if (await hooksInstalled()) {
        await installHooks();
      } else if (!context.globalState.get('orcal.sessionHooksAsked')) {
        const choice = await vscode.window.showInformationMessage(
          'Let Claude Code and Antigravity report their conversation id so Orcal resumes the right one? This adds hooks to your user settings.',
          'Enable', 'Not Now');
        if (choice) await context.globalState.update('orcal.sessionHooksAsked', true);
        if (choice === 'Enable') await vscode.commands.executeCommand('orcal.enableSessionHooks');
      }
    });
  }

  context.subscriptions.push(followTerminalBottom());

  context.subscriptions.push(
    files,
    branches,
    terminals,
    remoteConnect,
    tracker.onOutput((event) => {
      remoteConnect.notifyTerminalOutput(event);
      evaluateAgentStates();
    }),
    remoteConnect.onDidChange(() => {
      view.refresh();
      updateRemoteStatusBar();
      if (remoteConnect.isRunning()) {
        void syncAgentFallbackOutputs();
      }
    }),
    terminals.onDidForgetSession((sessionId) => {
      tracker.deleteSession(sessionId);
      lastAgentNotified.delete(sessionId);
      lastTranscriptMtime.delete(sessionId);
      remoteConnect.scheduleBroadcast();
    }),
    vscode.workspace.onDidSaveTextDocument((doc) => {
      const folder = projects.ownerOf(doc.uri);
      if (folder) void refreshProjectGitMeta(folder);
    }),
    branches.onDidChange(() => {
      view.refresh();
      remoteConnect.scheduleBroadcast();
    }),
    projectStatus,
    remoteLockStatus,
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
    fileCommand('orcal.copyProjectPath', async (entry) => { if (entry) await files.copyPath(entry); }),
    fileCommand('orcal.revealProjectFileInOS', async (entry) => { if (entry) await files.revealInFileManager(entry); }),
    fileCommand('orcal.deleteProjectFile', async (entry) => { if (entry) await files.delete(entry); }),
    fileCommand('orcal.openProjectFolderInTerminal', async (entry) => {
      if (!entry) return;
      const directory = files.folderOf(entry).fsPath;
      const folder = projects.find(entry.root.toString());
      if (!folder) return;
      // An Orcal terminal, so that agents started there show up in the sidebar.
      const initialCommand = `cd ${quotePathForShell(directory, vscode.env.shell)}`;
      await layout(() => select(folder, { terminal: { create: true, initialCommand } }));
    }),
    vscode.commands.registerCommand('orcal.addProject', () => run(() => projects.add())),
    vscode.commands.registerCommand('orcal.enableSessionHooks', () => run(async () => {
      const installed = await installHooks();
      void vscode.window.showInformationMessage(installed.length
        ? `Orcal records ${installed.join(' and ')} conversation ids. Restart agents that are already running.`
        : 'Neither Claude Code nor Antigravity is set up for this user.');
    })),
    vscode.commands.registerCommand('orcal.disableSessionHooks', () => run(async () => {
      await removeHooks();
      await context.globalState.update('orcal.sessionHooksAsked', true);
      void vscode.window.showInformationMessage('Removed the Orcal agent hooks.');
    })),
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
      const folder = projects.ownerOf(uri) ?? projects.find(projects.activeId);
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
      const validKind = kindArg === 'agy' || kindArg === 'claude' || kindArg === 'codex' || kindArg === 'omp' ? kindArg : undefined;
      const agent = validKind
        ? { kind: validKind, resume: Boolean(resumeArg) }
        : await pickAgentChoice(`New AI Agent Terminal · ${folder.name}`);
      if (!agent) return;
      await layout(() => select(folder, { terminal: { create: true, agent } }));
      scheduleAgentProbe();
    })),
    vscode.commands.registerCommand('orcal.resumeAgentHistory', (id?: string, kindArg?: AgentKind, sessionId?: string) => run(async () => {
      const folder = typeof id === 'string' ? projects.find(id) : projects.find(projects.activeId);
      if (!folder || !sessionId) return;
      const validKind = kindArg === 'agy' || kindArg === 'claude' || kindArg === 'codex' || kindArg === 'omp' ? kindArg : undefined;
      if (!validKind) return;
      // Nếu session này đang chạy trong 1 terminal của project, focus ngay vào terminal đó
      const liveSource = terminals.agentSources().find(
        (src) => src.projectId === folder.uri.toString() && src.kind === validKind && src.sessionId === sessionId && src.running
      );
      if (liveSource) {
        await layout(() => select(folder, { terminal: { sessionId: liveSource.terminalId } }));
        return;
      }
      await layout(() => select(folder, { terminal: { create: true, agent: { kind: validKind, resume: true, sessionId } } }));
      scheduleAgentProbe();
    })),
    vscode.commands.registerCommand('orcal.createWorktree', (id?: string) => run(async () => {
      const folder = typeof id === 'string'
        ? projects.find(id)
        : (projects.find(projects.activeId) ?? await projects.pick('Choose a Git project for the new parallel worktree'));
      if (!folder || folder.uri.scheme !== 'file') return;
      const top = await getGitTopLevel(folder.uri.fsPath);
      if (!top) {
        void vscode.window.showWarningMessage(`${folder.name} is not a Git repository.`);
        return;
      }
      const branchName = (await vscode.window.showInputBox({
        title: `New Parallel Git Worktree · ${folder.name}`,
        prompt: 'Enter a new or existing branch name (e.g. feat/auth-fix)',
        placeHolder: 'feat/my-task',
        validateInput: (val) => {
          const t = val.trim();
          if (!t) return 'Enter a branch name.';
          if (/[\s~^:?*\[\\]/.test(t) || t.startsWith('-')) return 'Invalid Git branch name.';
          return undefined;
        }
      }))?.trim();
      if (!branchName) return;

      const launchChoice = await vscode.window.showQuickPick([
        { label: '$(terminal) Open Terminal Only', description: 'Run setup script if configured', agentKind: undefined as AgentKind | undefined },
        { label: '$(hubot) Launch Claude Code in Worktree', description: 'claude', agentKind: 'claude' as AgentKind },
        { label: '$(hubot) Launch Codex in Worktree', description: 'codex', agentKind: 'codex' as AgentKind },
        { label: '$(hubot) Launch Oh My Pi (omp) in Worktree', description: 'omp', agentKind: 'omp' as AgentKind },
        { label: '$(hubot) Launch Antigravity (agy) in Worktree', description: 'agy', agentKind: 'agy' as AgentKind },
      ], { title: `Worktree “${branchName}” — Launch Option` });
      if (!launchChoice) return;

      const created = await createWorktreeForFolder(folder, branchName, launchChoice.agentKind);
      const copiedNote = created.copiedFiles.length ? ` (copied ${created.copiedFiles.join(', ')})` : '';
      void vscode.window.showInformationMessage(`Created worktree "${created.branch}" at ${created.worktreePath}${copiedNote}.`);
    })),
    vscode.commands.registerCommand('orcal.removeWorktree', (id?: string) => run(async () => {
      const folder = typeof id === 'string'
        ? projects.find(id)
        : (projects.find(projects.activeId) ?? await projects.pick('Choose a Git project to manage worktrees'));
      if (!folder || folder.uri.scheme !== 'file') return;
      const worktrees = (await listGitWorktrees(folder.uri.fsPath)).filter((w) => !w.isMain && !w.bare);
      if (!worktrees.length) {
        void vscode.window.showInformationMessage(`No secondary Git worktrees found for ${folder.name}.`);
        return;
      }
      const picked = await vscode.window.showQuickPick(
        worktrees.map((w) => ({
          label: w.branch ?? path.basename(w.path),
          description: w.path,
          worktree: w,
        })),
        { title: 'Remove Git Worktree', placeHolder: 'Select a worktree to remove from disk and workspace' }
      );
      if (!picked) return;
      const confirm = await vscode.window.showWarningMessage(
        `Remove Git worktree "${picked.label}" at ${picked.worktree.path}?`,
        { modal: true },
        'Remove',
        'Force Remove'
      );
      if (confirm !== 'Remove' && confirm !== 'Force Remove') return;

      // Remove from VS Code workspace folders if present, or global registry if detached/isolated
      const wsFolders = vscode.workspace.workspaceFolders ?? [];
      const idx = wsFolders.findIndex((f) => path.resolve(f.uri.fsPath) === path.resolve(picked.worktree.path));
      if (idx >= 0) {
        vscode.workspace.updateWorkspaceFolders(idx, 1);
      }
      const wtProj = projects.folders.find((f) => path.resolve(f.uri.fsPath) === path.resolve(picked.worktree.path));
      if (wtProj && projects.usesGlobalRegistry) {
        await projects.remove(wtProj);
      }
      const mainRepo = (await listGitWorktrees(folder.uri.fsPath)).find((w) => w.isMain)?.path ?? folder.uri.fsPath;
      await removeGitWorktree(mainRepo, picked.worktree.path, confirm === 'Force Remove');
      void vscode.window.showInformationMessage(`Removed Git worktree "${picked.label}".`);
    })),
    vscode.commands.registerCommand('orcal.reviewProjectDiff', (id?: string) => run(async () => {
      const folder = typeof id === 'string'
        ? projects.find(id)
        : (projects.find(projects.activeId) ?? await projects.pick('Choose a project to review changes'));
      if (!folder || folder.uri.scheme !== 'file') return;
      const summary = await getProjectDiffSummary(folder.uri.fsPath);
      if (!summary.isGitRepo) {
        void vscode.window.showInformationMessage(`${folder.name} is not a Git repository.`);
        return;
      }
      if (!summary.files.length) {
        void vscode.window.showInformationMessage(`No uncommitted changes in ${folder.name}.`);
        return;
      }
      const picked = await vscode.window.showQuickPick(
        summary.files.map((f) => ({
          label: `${f.status}  ${f.path}`,
          description: `+${f.insertions} -${f.deletions}${f.staged ? ' · staged' : ''}`,
          file: f,
        })),
        {
          title: `Changes in ${folder.name} (${summary.files.length} files, +${summary.totalInsertions} -${summary.totalDeletions})`,
          placeHolder: 'Pick a changed file to inspect or send a review comment to your AI agent'
        }
      );
      if (!picked) return;
      const action = await vscode.window.showQuickPick([
        { label: '$(diff) Open Diff in Editor', action: 'open' },
        { label: '$(comment-discussion) Send Review Comment to AI Agent Terminal…', action: 'comment' },
      ], { title: picked.file.path });
      if (!action) return;

      const fileUri = vscode.Uri.file(path.join(folder.uri.fsPath, picked.file.path));
      if (action.action === 'open') {
        markIntentionalFileOpen();
        await vscode.commands.executeCommand('git.openChange', fileUri).then(undefined, () =>
          vscode.commands.executeCommand('orcal.openFileInOrcalTab', fileUri)
        );
      } else {
        const comment = (await vscode.window.showInputBox({
          title: `Review Comment for ${picked.file.path}`,
          prompt: 'Describe what the AI agent should fix or change in this file',
          placeHolder: 'e.g. Handle empty array case and add unit test'
        }))?.trim();
        if (!comment) return;
        const target = await resolveOrOpenTargetTerminal(folder.uri.toString());
        if (!target) {
          void vscode.window.showWarningMessage('Open a project terminal first.');
          return;
        }
        const prompt = formatDiffCommentForAgent({ filePath: picked.file.path, comment });
        target.show(false);
        target.sendText(prompt, true);
      }
    })),
    vscode.commands.registerCommand('orcal.sendDiffCommentToTerminal', () => run(async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.document.uri.scheme !== 'file') {
        void vscode.window.showInformationMessage('Open a file or diff in the editor to send a review comment.');
        return;
      }
      const folder = projects.ownerOf(editor.document.uri) ?? projects.find(projects.activeId);
      const relPath = folder ? path.relative(folder.uri.fsPath, editor.document.uri.fsPath) : editor.document.uri.fsPath;
      const sel = editor.selection;
      const startLine = sel.start.line + 1;
      const endLine = sel.end.line + 1;
      const lineRange = sel.isEmpty ? `${startLine}` : (startLine === endLine ? `${startLine}` : `${startLine}-${endLine}`);
      const snippet = sel.isEmpty
        ? editor.document.lineAt(sel.start.line).text
        : editor.document.getText(sel);

      const comment = (await vscode.window.showInputBox({
        title: `Send Review Comment · ${relPath}:${lineRange}`,
        prompt: 'What should your AI agent change here?',
        placeHolder: 'e.g. Refactor this branch to avoid race condition'
      }))?.trim();
      if (!comment) return;

      const target = await resolveOrOpenTargetTerminal(folder?.uri.toString());
      if (!target) {
        void vscode.window.showWarningMessage('Open a project terminal first.');
        return;
      }
      const prompt = formatDiffCommentForAgent({ filePath: relPath, lineRange, comment, snippet });
      target.show(false);
      target.sendText(prompt, true);
      vscode.window.setStatusBarMessage(`$(comment-discussion) Sent review comment (${relPath}:${lineRange}) to ${target.name}`, 3000);
    })),
    vscode.commands.registerCommand('orcal.gitCommitAndPr', (id?: string) => run(async () => {
      const folder = typeof id === 'string'
        ? projects.find(id)
        : (projects.find(projects.activeId) ?? await projects.pick('Choose a project for Git Commit / PR'));
      if (!folder || folder.uri.scheme !== 'file') return;

      const [diff, pr] = await Promise.all([
        getProjectDiffSummary(folder.uri.fsPath),
        getProjectPrStatus(folder.uri.fsPath),
      ]);
      if (!diff.isGitRepo) {
        void vscode.window.showWarningMessage(`${folder.name} is not a Git repository.`);
        return;
      }

      const failingCount = pr.checks.filter((c) => c.status === 'fail').length;
      const items: Array<vscode.QuickPickItem & { action: string }> = [
        {
          label: '$(git-commit) Commit All Changes…',
          description: `${diff.files.length} changed file(s)`,
          action: 'commit',
        },
        {
          label: '$(cloud-upload) Commit & Push Branch…',
          description: diff.branch ?? 'HEAD',
          action: 'commitPush',
        },
        {
          label: '$(repo-push) Push Current Branch',
          description: diff.ahead > 0 ? `${diff.ahead} commit(s) ahead` : (diff.branch ?? ''),
          action: 'push',
        },
      ];
      if (pr.hasPr && pr.url) {
        items.push({
          label: `$(git-pull-request) Open PR #${pr.number ?? ''}: ${pr.title ?? ''}`,
          description: `${pr.state ?? 'OPEN'} · ${pr.checks.length} checks (${failingCount} failing)`,
          action: 'openPr',
        });
        if (failingCount > 0 || pr.comments.length > 0) {
          items.push({
            label: '$(hubot) Send Failing CI & PR Review Comments to AI Agent',
            description: `${failingCount} failing check(s), ${pr.comments.length} comment(s)`,
            action: 'fixCi',
          });
        }
      } else {
        items.push({
          label: '$(git-pull-request-create) Create Pull Request (gh)…',
          description: pr.ghAvailable ? (diff.branch ?? '') : 'Requires gh CLI',
          action: 'createPr',
        });
      }

      const choice = await vscode.window.showQuickPick(items, {
        title: `Git & PR · ${folder.name}${diff.branch ? ` (${diff.branch})` : ''}`,
      });
      if (!choice) return;

      if (choice.action === 'commit' || choice.action === 'commitPush') {
        const message = (await vscode.window.showInputBox({
          title: choice.action === 'commitPush' ? 'Commit & Push' : 'Commit All Changes',
          prompt: 'Enter commit message',
          placeHolder: 'feat: ...',
          validateInput: (v) => (!v.trim() ? 'Enter a commit message.' : undefined),
        }))?.trim();
        if (!message) return;
        const res = await commitProjectChanges(folder.uri.fsPath, message, {
          stageAll: true,
          push: choice.action === 'commitPush',
        });
        void refreshProjectGitMeta(folder);
        void vscode.window.showInformationMessage(res.pushed ? `${res.commitSummary} — pushed!` : res.commitSummary);
      } else if (choice.action === 'push') {
        const out = await pushProjectBranch(folder.uri.fsPath);
        void refreshProjectGitMeta(folder);
        void vscode.window.showInformationMessage(out || 'Branch pushed.');
      } else if (choice.action === 'openPr' && pr.url) {
        await vscode.env.openExternal(vscode.Uri.parse(pr.url));
      } else if (choice.action === 'createPr') {
        if (!pr.ghAvailable) {
          void vscode.window.showWarningMessage(pr.error || 'GitHub CLI (gh) is required. Install with: brew install gh');
          return;
        }
        const title = (await vscode.window.showInputBox({
          title: `Create Pull Request · ${folder.name}`,
          prompt: 'Pull Request title',
          value: diff.branch ?? '',
          validateInput: (v) => (!v.trim() ? 'Enter a PR title.' : undefined),
        }))?.trim();
        if (!title) return;
        const body = await vscode.window.showInputBox({
          title: 'Pull Request Description (Optional)',
          prompt: 'Summary of changes (leave empty to skip)',
        });
        const res = await createProjectPr(folder.uri.fsPath, { title, body: body ?? '' });
        void vscode.window.showInformationMessage(`Created Pull Request: ${res.url}`, 'Open PR').then((btn) => {
          if (btn === 'Open PR' && res.url.startsWith('http')) {
            void vscode.env.openExternal(vscode.Uri.parse(res.url));
          }
        });
      } else if (choice.action === 'fixCi') {
        const prompt = buildPrFeedbackPrompt(pr);
        if (!prompt) {
          void vscode.window.showInformationMessage('No failing CI checks or PR review comments found.');
          return;
        }
        const target = await resolveOrOpenTargetTerminal(folder.uri.toString());
        if (!target) {
          void vscode.window.showWarningMessage('Open a project terminal first.');
          return;
        }
        target.show(false);
        target.sendText(prompt, true);
        vscode.window.setStatusBarMessage(`$(hubot) Sent PR/CI feedback to ${target.name}`, 3000);
      }
    })),
    projectCommand('orcal.revealProject', 'Reveal a project in Explorer', (folder) => projects.revealInExplorer(folder)),
    projectCommand('orcal.openProjectInIsolatedWindow', 'Open a project in its own isolated VS Code window', (folder) => projects.openInIsolatedWindow(folder)),
    vscode.commands.registerCommand('orcal.toggleIsolationMode', () => run(async () => {
      const currentMode = projects.isolationMode;
      const choice = await vscode.window.showQuickPick([
        {
          label: 'Isolated Window (1 project per window)',
          description: currentMode === 'isolatedWindow' ? 'Current' : undefined,
          detail: 'Open each project in its own single-folder window so AI extensions (Claude Code, Codex, Antigravity) and terminals keep running uninterrupted when switching',
          mode: 'isolatedWindow' as const
        },
        {
          label: 'Single Folder (Same Window)',
          description: currentMode === 'singleFolder' ? 'Current' : undefined,
          detail: 'Switch this same VS Code window to open 1 repo at a time (reloads window & restarts agents on switch)',
          mode: 'singleFolder' as const
        },
        {
          label: 'Detached (No Workspace)',
          description: currentMode === 'detached' ? 'Current' : undefined,
          detail: 'Load all projects in Orcal without creating Untitled (Workspace); each terminal/agent runs in its own repo folder',
          mode: 'detached' as const
        },
        {
          label: 'Workspace (Multi-root)',
          description: currentMode === 'workspace' ? 'Current' : undefined,
          detail: 'Group projects in one VS Code multi-root workspace (legacy behavior)',
          mode: 'workspace' as const
        }
      ], {
        title: 'Orcal Project Mode',
        placeHolder: 'Choose how Orcal manages multiple projects'
      });
      if (!choice || choice.mode === currentMode) return;
      await projects.setIsolationMode(choice.mode);
      await projects.syncWorkspaceIntoGlobalRegistry();
      await projects.assignColors();
      await branches.refresh(projects.folders);
      refreshViews();
      if (choice.mode === 'isolatedWindow' && projects.currentWindowFolders.length > 1) {
        const target = projects.find(projects.activeId) ?? projects.currentWindowFolders[0];
        void vscode.window.showInformationMessage(
          `Orcal switched to Isolated Window mode. Open “${target.name}” in its own single-folder window now to leave the multi-root workspace?`,
          'Open Active Project'
        ).then((btn) => {
          if (btn === 'Open Active Project') {
            void projects.openInIsolatedWindow(target);
          }
        });
      } else if (choice.mode === 'singleFolder' && projects.currentWindowFolders.length > 1) {
        const target = projects.find(projects.activeId) ?? projects.currentWindowFolders[0];
        void vscode.window.showInformationMessage(
          `Orcal switched to Single Folder mode. Open “${target.name}” as a single folder in this window now to leave the multi-root workspace?`,
          'Open Active Project'
        ).then((btn) => {
          if (btn === 'Open Active Project') {
            void projects.openInSameWindow(target);
          }
        });
      } else if (choice.mode === 'detached' && projects.currentWindowFolders.length > 1) {
        void vscode.window.showInformationMessage(
          'Orcal switched to No-Workspace mode. Close the current multi-root workspace to keep your projects in Orcal without Untitled (Workspace)?',
          'Close Multi-root Workspace'
        ).then((btn) => {
          if (btn === 'Close Multi-root Workspace') {
            void vscode.commands.executeCommand('workbench.action.closeFolder');
          }
        });
      }
    })),
    projectCommand('orcal.removeProject', 'Remove a project from Orcal', removeProject),
    vscode.commands.registerCommand('orcal.projectActions', (id: string) => run(async () => {
      const folder = projects.find(id);
      if (!folder) return;
      const meta = projectGitMeta.get(id);
      const usesOrcalList = projects.usesGlobalRegistry;
      const choice = await vscode.window.showQuickPick([
        { label: 'Hide from Orcal Projects', description: usesOrcalList ? 'Keep in global registry' : 'Keep the folder in the workspace', action: 'hide' },
        { label: 'Open in Isolated Window', description: 'Single-project window for AI extensions', action: 'openIsolated' },
        { label: 'Change Project Color…', action: 'color' },
        { label: projects.isPinned(id) ? 'Unpin Project' : 'Pin Project', action: 'pin' },
        { label: 'New Parallel Git Worktree…', description: 'Isolated branch + setup script + agent', action: 'worktree' },
        { label: 'Remove Git Worktree…', description: meta?.isWorktree ? 'Worktree folder' : undefined, action: 'removeWorktree' },
        { label: 'Review Changes (Diff)…', description: meta?.changedFilesCount ? `${meta.changedFilesCount} changed` : undefined, action: 'diff' },
        { label: 'Git Commit, PR & CI Status…', action: 'pr' },
        { label: 'Reveal in VS Code Explorer', action: 'reveal' },
        { label: usesOrcalList ? 'Remove from Orcal List…' : 'Remove from Workspace…', description: 'Keep the files and running terminals', action: 'remove' }
      ], { title: folder.name, placeHolder: 'Choose a project action' });
      if (choice?.action === 'openIsolated') await projects.openInIsolatedWindow(folder);
      if (choice?.action === 'remove') await layout(() => removeProject(folder));
      if (choice?.action === 'color') await projects.chooseColor(folder);
      if (choice?.action === 'pin') await layout(() => projects.togglePin(id));
      if (choice?.action === 'worktree') await vscode.commands.executeCommand('orcal.createWorktree', id);
      if (choice?.action === 'removeWorktree') await vscode.commands.executeCommand('orcal.removeWorktree', id);
      if (choice?.action === 'diff') await vscode.commands.executeCommand('orcal.reviewProjectDiff', id);
      if (choice?.action === 'pr') await vscode.commands.executeCommand('orcal.gitCommitAndPr', id);
      if (choice?.action === 'reveal') await projects.revealInExplorer(folder);
      if (choice?.action === 'hide') {
        await layout(async () => {
          if (projects.find(id)) await projects.setHidden(id, true);
          const next = projects.visibleFolders[0];
          const switchesWindow = projects.isSingleFolderMode || projects.isIsolatedMode;
          if (
            projects.activeId === id &&
            next &&
            (!switchesWindow ||
              (projects.currentWindowFolders.length === 1 &&
                projects.currentWindowFolders[0].uri.toString() === next.uri.toString()))
          ) {
            await select(next);
          }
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
      await projects.syncWorkspaceIntoGlobalRegistry();
      await projects.assignColors();
      await branches.refresh(projects.folders);
      files.refresh();
      remoteConnect.scheduleBroadcast();
    })),
    vscode.workspace.onDidGrantWorkspaceTrust(() => remoteConnect.scheduleBroadcast()),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('orcal.projects.isolationMode')) {
        void run(async () => {
          await projects.syncIsolationModeFromSettings();
          await projects.syncWorkspaceIntoGlobalRegistry();
          await projects.assignColors();
          await branches.refresh(projects.folders);
        });
      }
      if (event.affectsConfiguration('orcal.terminal')) {
        view.refresh();
      }
      if (event.affectsConfiguration('orcal.remoteConnect.allowInteraction')) {
        remoteConnect.syncConfigFromSettings();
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
        const folder = projects.find(info.projectId);
        if (folder) void refreshProjectGitMeta(folder);
      } else {
        tracker.bufferPendingCommandEnd(terminal, event.exitCode, timestamp);
      }
      evaluateAgentStates();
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
          const workspaceRoots = projects.folders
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
              const ownerFolder = projects.ownerOf(firstUri);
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
    const focusOrcalAfterSwitch = await projects.consumePendingOrcalFocus();
    if (focusOrcalAfterSwitch) {
      await vscode.commands.executeCommand('orcal.projects.focus', { preserveFocus: true });
    }
    await projects.syncWorkspaceIntoGlobalRegistry();
    await projects.assignColors();
    await branches.refresh(projects.folders);
    void refreshProjectGitMeta();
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
    const switchesWindow = projects.isSingleFolderMode || projects.isIsolatedMode;
    if (
      selected &&
      terminals.list(selected.uri.toString()).some((session) => session.status !== 'unavailable') &&
      (!switchesWindow ||
        (projects.currentWindowFolders.length === 1 &&
          projects.currentWindowFolders[0].uri.toString() === selected.uri.toString()))
    ) {
      await select(selected);
    }
    observeTabs();
    if (focusOrcalAfterSwitch || vscode.workspace.workspaceFile?.scheme === 'file') {
      await vscode.commands.executeCommand('orcal.projects.focus', { preserveFocus: true });
    }
    // Ids reported just before the window closed must be known before resuming.
    await readHookSessions();
    const poll = setInterval(() => void readHookSessions(), 1000);
    context.subscriptions.push({ dispose: () => clearInterval(poll) });
    const resumed = await terminals.resumePendingAgents();
    if (resumed > 0) {
      view.refresh();
      remoteConnect.scheduleBroadcast();
      scheduleAgentProbe();
    }
    if (vscode.workspace.getConfiguration('orcal.remoteConnect').get<boolean>('autoStart', false) === true) {
      void remoteConnect.startBackground();
    }
  });
}
