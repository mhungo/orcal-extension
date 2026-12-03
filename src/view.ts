import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import type { Projects } from './projects';
import type { ProjectTerminals } from './terminals';

export class ProjectsView implements vscode.WebviewViewProvider {
  private view?: vscode.WebviewView;
  private lastSnapshot?: string;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly projects: Projects,
    private readonly terminals: ProjectTerminals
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
          case 'newTerminal':
            void vscode.commands.executeCommand('orcal.newTerminal', undefined, undefined, true);
            break;
          case 'remove':
            void vscode.commands.executeCommand('orcal.removeProject', message.id);
            break;
        }
      }
    });
    view.onDidDispose(() => {
      messages.dispose();
      if (this.view === view) {
        this.view = undefined;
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
    <button id="add" type="button">Add Project Folders</button>
  </section>
  <p id="no-results" role="status" hidden>No matching projects</p>
  <div id="project-detail" hidden>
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
    if (!this.view) {
      return;
    }
    const active = this.projects.activeId;
    const projects = this.projects.folders.map(({ name, uri }) => ({
      id: uri.toString(),
      name,
      path: uri.fsPath,
      hasTerminal: this.terminals.list(uri.toString()).length > 0
    }));
    const sessions = active ? this.terminals.list(active) : [];
    const state = { type: 'state', active, projects, sessions };
    const snapshot = JSON.stringify(state);
    if (snapshot !== this.lastSnapshot) {
      this.lastSnapshot = snapshot;
      void this.view.webview.postMessage(state);
    }
  }
}
