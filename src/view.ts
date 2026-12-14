import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import type { Projects } from './projects';
import type { ProjectBranches } from './git';
import { ProjectTerminals, projectKey } from './terminals';
import type { TerminalDropBehavior } from './terminalPath';
import type { AgentRow } from './agentBoard';
import type { ProjectHistoryItem } from './agentTitles';

export class ProjectsView implements vscode.WebviewViewProvider {
  private view?: vscode.WebviewView;
  private lastSnapshot?: string;
  private refreshTimer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly projects: Projects,
    private readonly terminals: ProjectTerminals,
    private readonly branches: ProjectBranches,
    private readonly isRemoteConnected: () => boolean = () => false,
    private readonly getDropBehavior: () => TerminalDropBehavior = () => 'imagesAndExternal',
    private readonly getProjectGitMeta: (id: string) => { changedFilesCount?: number; isWorktree?: boolean } | undefined = () => undefined,
    private readonly getAgents: (id: string) => readonly AgentRow[] = () => [],
    private readonly getHistory: (id: string) => readonly ProjectHistoryItem[] = () => [],
    private readonly loadHistory: (id: string) => Promise<void> = async () => {}
  ) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    this.lastSnapshot = undefined;
    const media = vscode.Uri.joinPath(this.extensionUri, 'media');
    const { webview } = view;
    webview.options = { enableScripts: true, localResourceRoots: [media] };

    const messages = webview.onDidReceiveMessage((message: unknown) => {
      if (!message || typeof message !== 'object' || !('type' in message)) {
        return;
      }
      if (message.type === 'ready') {
        this.lastSnapshot = undefined;
        this.refresh();
      } else if (message.type === 'add') {
        void vscode.commands.executeCommand('orcal.addProject');
      } else if (message.type === 'scan') {
        void vscode.commands.executeCommand('orcal.scanProjects');
      } else if (message.type === 'openWorkspace') {
        void vscode.commands.executeCommand('orcal.openWorkspace');
      } else if (message.type === 'showHidden') {
        void vscode.commands.executeCommand('orcal.showHiddenProjects');
      } else if (message.type === 'connect') {
        void vscode.commands.executeCommand('orcal.connectRemote');
      } else if (message.type === 'toggleIsolationMode') {
        void vscode.commands.executeCommand('orcal.toggleIsolationMode');
      } else if (message.type === 'configureDrop') {
        void vscode.commands.executeCommand('orcal.configureDropBehavior');
      } else if ('id' in message && typeof message.id === 'string') {
        switch (message.type) {
          case 'switch':
            void vscode.commands.executeCommand('orcal.switchProject', message.id, true);
            break;
          case 'reveal':
            void vscode.commands.executeCommand('orcal.revealProject', message.id);
            break;
          case 'terminal':
            void vscode.commands.executeCommand('orcal.openTerminal', message.id,
              'sessionId' in message ? message.sessionId : undefined);
            break;
          case 'terminalActions':
            if ('sessionId' in message && typeof message.sessionId === 'string') {
              void vscode.commands.executeCommand('orcal.terminalActions', message.id, message.sessionId);
            }
            break;
          case 'newTerminal':
            void vscode.commands.executeCommand('orcal.newTerminal', message.id);
            break;
          case 'newAgentTerminal':
            void vscode.commands.executeCommand(
              'orcal.newAgentTerminal',
              message.id,
              'kind' in message && typeof message.kind === 'string' ? message.kind : undefined
            );
            break;
          case 'resumeAgentHistory':
            if ('kind' in message && typeof message.kind === 'string' &&
                'sessionId' in message && typeof message.sessionId === 'string') {
              void vscode.commands.executeCommand('orcal.resumeAgentHistory', message.id, message.kind, message.sessionId);
            }
            break;
          case 'refreshHistory':
            void this.loadHistory(message.id).then(() => this.refresh());
            break;
          case 'reviewDiff':
            void vscode.commands.executeCommand('orcal.reviewProjectDiff', message.id);
            break;
          case 'gitPr':
            void vscode.commands.executeCommand('orcal.gitCommitAndPr', message.id);
            break;
          case 'newWorktree':
            void vscode.commands.executeCommand('orcal.createWorktree', message.id);
            break;
          case 'actions':
            void vscode.commands.executeCommand('orcal.projectActions', message.id);
            break;
          case 'dropFiles':
            void vscode.commands.executeCommand('orcal.dropToTerminal', message);
            break;
        }
      }
    });
    const visibility = view.onDidChangeVisibility(() => {
      if (view.visible) void this.branches.refresh(this.projects.folders);
      this.refresh();
    });
    view.onDidDispose(() => {
      messages.dispose();
      visibility.dispose();
      if (this.view === view) {
        this.view = undefined;
        clearTimeout(this.refreshTimer);
        this.refreshTimer = undefined;
      }
    });

    const script = webview.asWebviewUri(vscode.Uri.joinPath(media, 'projects.js'));
    const style = webview.asWebviewUri(vscode.Uri.joinPath(media, 'projects.css'));
    const nonce = randomBytes(16).toString('hex');
    webview.html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <link rel="stylesheet" href="${style}">
  <script nonce="${nonce}" src="${script}" defer></script>
  <title>Projects</title>
</head>
<body>
  <div class="remote-bar">
    <button id="connect-remote" class="connect-btn" type="button" data-action="connect" aria-pressed="false" title="Open Web Remote Connect (QR Code)">
      <span class="connect-dot" aria-hidden="true"></span>
      <span class="connect-label">Connect</span>
    </button>
    <button id="isolation-mode" class="mode-pill isolation-btn" type="button" title="Switch between Isolated Window, Single Folder, No Workspace, and Multi-root Workspace">Isolated</button>
  </div>
  <input id="search" type="search" placeholder="Filter projects" aria-label="Filter projects" hidden>
  <button id="agents-only" class="mode-pill" type="button" aria-pressed="false" hidden>Only projects with agents</button>
  <ul id="projects" aria-label="Workspace projects"></ul>
  <section id="empty" hidden>
    <p>Add folders to switch between projects and open their terminals.</p>
    <div class="empty-actions">
      <button id="add" type="button">Add Project Folders</button>
      <button id="scan" class="secondary" type="button">Scan Folder for Projects</button>
      <button id="open-workspace" class="secondary" type="button">Open Workspace File</button>
    </div>
  </section>
  <p id="no-results" role="status" hidden>No matching projects</p>
  <button id="show-hidden" type="button" hidden>Show hidden projects</button>
  <div id="project-detail" hidden>
    <p id="hidden-active" class="section-status" hidden></p>
    <div id="project-git-bar" class="git-quick-bar">
      <button id="btn-review-diff" class="mode-pill" type="button" title="Review changed files & send diff comments to AI agent">Diff</button>
      <button id="btn-git-pr" class="mode-pill" type="button" title="Commit, push, create PR & send CI errors to AI agent">Commit / PR</button>
      <button id="btn-new-worktree" class="mode-pill" type="button" title="Create an isolated parallel Git worktree with setup script">+ Worktree</button>
    </div>
    <section aria-labelledby="terminals-heading">
      <header class="section-header">
        <h2 id="terminals-heading">Terminals</h2>
        <div class="section-actions">
          <button id="drop-mode" class="mode-pill" type="button" title="Configure how files/images dropped onto terminals are handled">Drop: Img→Link</button>
          <button id="new-agent-terminal" class="mode-pill agent-launcher" type="button" aria-label="New AI Agent terminal" title="Open AI Agent terminal (Claude, Codex, Agy)">+ Agent</button>
          <button id="new-terminal" class="icon" type="button" aria-label="New terminal or resume session" title="New terminal or resume session" aria-haspopup="menu" aria-expanded="false">+</button>
        </div>
      </header>
      <ul id="terminals"></ul>
      <p id="no-terminals" class="section-status" hidden>No terminals open</p>
      <div id="terminal-drop-zone" class="drop-zone" hidden>Drop files or images to insert path into terminal</div>
    </section>
  </div>
  <div id="new-menu" class="plus-menu" role="menu" hidden>
    <input id="new-menu-filter" type="search" placeholder="Filter agents or sessions…" aria-label="Filter agents or sessions">
    <div id="new-menu-list" class="plus-menu-list"></div>
  </div>
</body>
</html>`;
  }

  refresh(): void {
    if (!this.view?.visible || this.refreshTimer) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined;
      this.publishSnapshot();
    }, 16);
  }

  private publishSnapshot(): void {
    if (!this.view?.visible) return;
    const active = this.projects.activeId;
    const { counts, sessions } = this.terminals.snapshot(active);
    const visibleFolders = this.projects.visibleFolders;
    const projects = visibleFolders.map((folder) => {
      const { name, uri } = folder;
      const id = uri.toString();
      const gitMeta = this.getProjectGitMeta(id);
      return {
        id, name, path: uri.fsPath, disambiguation: this.projects.disambiguation(folder, visibleFolders), color: this.projects.color(id),
        pinned: this.projects.isPinned(id),
        branch: this.branches.get(id),
        changedFilesCount: gitMeta?.changedFilesCount ?? 0,
        isWorktree: Boolean(gitMeta?.isWorktree),
        sessionCount: counts.get(projectKey(id)) ?? 0,
        agents: this.getAgents(id),
        inCurrentWindow: this.projects.isInCurrentWindow(id)
      };
    });
    const hidden = this.projects.hiddenFolders;
    const hiddenActive = hidden.find(({ uri }) => uri.toString() === active)?.name;
    const history = active ? this.getHistory(active) : [];
    const state = {
      type: 'state', active, projects, sessions, history, hiddenCount: hidden.length, hiddenActive, compact: this.projects.compact,
      activeName: this.projects.find(active)?.name, activeColor: active ? this.projects.color(active) : undefined,
      remoteConnected: this.isRemoteConnected(),
      dropBehavior: this.getDropBehavior(),
      isolationMode: this.projects.isolationMode
    };
    const snapshot = JSON.stringify(state);
    if (snapshot !== this.lastSnapshot) {
      this.lastSnapshot = snapshot;
      void this.view.webview.postMessage(state);
    }
  }
}
