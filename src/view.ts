import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import type { Projects } from './projects';
import type { ProjectBranches } from './git';
import { ProjectTerminals, projectKey } from './terminals';

export class ProjectsView implements vscode.WebviewViewProvider {
  private view?: vscode.WebviewView;
  private lastSnapshot?: string;
  private refreshTimer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly projects: Projects,
    private readonly terminals: ProjectTerminals,
    private readonly branches: ProjectBranches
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
          case 'actions':
            void vscode.commands.executeCommand('orcal.projectActions', message.id);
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
  <input id="search" type="search" placeholder="Filter projects" aria-label="Filter projects" hidden>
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
    <section aria-labelledby="terminals-heading">
      <header class="section-header">
        <h2 id="terminals-heading">Terminals</h2>
        <button id="new-terminal" class="icon" type="button" aria-label="New terminal tab" title="New terminal tab">+</button>
      </header>
      <ul id="terminals"></ul>
      <p id="no-terminals" class="section-status" hidden>No terminals open</p>
    </section>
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
      return {
        id, name, path: uri.fsPath, disambiguation: this.projects.disambiguation(folder, visibleFolders), color: this.projects.color(id),
        pinned: this.projects.isPinned(id),
        branch: this.branches.get(id),
        sessionCount: counts.get(projectKey(id)) ?? 0
      };
    });
    const hidden = this.projects.hiddenFolders;
    const hiddenActive = hidden.find(({ uri }) => uri.toString() === active)?.name;
    const state = {
      type: 'state', active, projects, sessions, hiddenCount: hidden.length, hiddenActive, compact: this.projects.compact,
      activeName: this.projects.find(active)?.name, activeColor: active ? this.projects.color(active) : undefined
    };
    const snapshot = JSON.stringify(state);
    if (snapshot !== this.lastSnapshot) {
      this.lastSnapshot = snapshot;
      void this.view.webview.postMessage(state);
    }
  }
}
