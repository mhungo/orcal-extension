import * as fs from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import * as vscode from 'vscode';

export class ProjectBranches implements vscode.Disposable {
  private readonly branches = new Map<string, string | undefined>();
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;
  private readonly watcher = vscode.workspace.createFileSystemWatcher('**/.git/HEAD');
  private readonly listeners = [
    this.watcher.onDidCreate(() => this.scheduleRefresh()),
    this.watcher.onDidChange(() => this.scheduleRefresh()),
    this.watcher.onDidDelete(() => this.scheduleRefresh())
  ];
  private folders: readonly vscode.WorkspaceFolder[] = [];
  private timer?: ReturnType<typeof setTimeout>;

  get(id: string): string | undefined {
    return this.branches.get(id);
  }

  async refresh(folders: readonly vscode.WorkspaceFolder[] = this.folders): Promise<boolean> {
    this.folders = folders;
    const entries = await Promise.all(
      folders.map(async (folder) => [folder.uri.toString(), await this.readBranch(folder.uri)] as const)
    );
    const next = new Map(entries);
    let updated = next.size !== this.branches.size;
    if (!updated) {
      for (const [id, branch] of next) {
        if (!this.branches.has(id) || this.branches.get(id) !== branch) {
          updated = true;
          break;
        }
      }
    }
    this.branches.clear();
    for (const [id, branch] of next) this.branches.set(id, branch);
    if (updated) this.changed.fire();
    return updated;
  }

  dispose(): void {
    clearTimeout(this.timer);
    for (const listener of this.listeners) listener.dispose();
    this.watcher.dispose();
    this.changed.dispose();
  }

  private scheduleRefresh(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      void this.refresh();
    }, 150);
  }

  private async readBranch(folderUri: vscode.Uri): Promise<string | undefined> {
    if (folderUri.scheme !== 'file') return undefined;
    let current = folderUri.fsPath;
    while (true) {
      const headPath = await this.findHeadPath(current);
      if (headPath) {
        const content = await fs.readFile(headPath, 'utf8').catch(() => undefined);
        return content ? this.parseHead(content) : undefined;
      }
      const parent = dirname(current);
      if (parent === current) return undefined;
      current = parent;
    }
  }

  private async findHeadPath(dir: string): Promise<string | undefined> {
    const dotGit = join(dir, '.git');
    const stat = await fs.stat(dotGit).catch(() => undefined);
    if (!stat) return undefined;
    if (stat.isDirectory()) return join(dotGit, 'HEAD');
    if (!stat.isFile()) return undefined;
    const content = await fs.readFile(dotGit, 'utf8').catch(() => undefined);
    const match = content?.match(/^gitdir:\s*(.+)$/im);
    if (!match) return undefined;
    return join(resolve(dir, match[1].trim()), 'HEAD');
  }

  private parseHead(content: string): string | undefined {
    const line = content.trim();
    if (!line) return undefined;
    if (line.startsWith('ref:')) {
      const ref = line.slice(4).trim();
      return ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
    }
    if (/^[0-9a-f]{40,64}$/i.test(line)) {
      return line.slice(0, 7);
    }
    return undefined;
  }
}
