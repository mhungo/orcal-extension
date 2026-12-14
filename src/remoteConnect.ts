import { randomBytes } from 'node:crypto';
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  ensureManagedCloudflared,
  getManagedCloudflaredPath,
} from './cloudflaredInstaller';
import { renderQrSvg } from './qr';
import { RemoteServer } from './remoteServer';
import {
  resolveCloudflaredBinary,
  resolveLanDiscovery,
  TunnelManager,
  type TunnelManagerDependencies,
} from './remoteTunnel';
import type {
  RemoteActionHandlers,
  RemoteConnectMode,
  RemoteProjectView,
  RemoteSessionInfo,
  RemoteStateSnapshot,
  RemoteTerminalView,
  TerminalOutputEvent,
  TerminalStatusEvent,
} from './remoteTypes';
import type { TerminalOutputTracker } from './terminalOutput';
import type { Projects } from './projects';
import type { ProjectTerminals } from './terminals';
import type { ProjectBranches } from './git';

const SNAPSHOT_DEBOUNCE_MS = 50;
const PERSISTED_TOKEN_KEY = 'orcal.remoteConnect.persistedToken';
const PERSISTED_PORT_KEY = 'orcal.remoteConnect.persistedPort';

interface RemoteConnectConfig {
  port: number;
  bindHost: string;
  defaultMode: RemoteConnectMode;
  publicUrl: string;
  tunnelCommand: string;
  cloudflaredPath: string;
  autoInstallCloudflared: boolean;
  autoFallbackSsh: boolean;
  allowInteraction: boolean;
  persistToken: boolean;
}

export type RemoteConnectControllerOptions = TunnelManagerDependencies & {
  storageDir?: string;
  state?: vscode.Memento;
  actionHandlers?: RemoteActionHandlers;
  getProjectMeta?: (projectId: string) => { changedFilesCount?: number; isWorktree?: boolean } | undefined;
};

export class RemoteConnectController implements vscode.Disposable {
  private readonly tunnelManager: TunnelManager;
  private readonly storageDir: string | undefined;
  private readonly state: vscode.Memento | undefined;
  private readonly actionHandlers: RemoteActionHandlers | undefined;
  private readonly getProjectMeta: ((projectId: string) => { changedFilesCount?: number; isWorktree?: boolean } | undefined) | undefined;
  private readonly changed = new vscode.EventEmitter<RemoteSessionInfo>();
  readonly onDidChange = this.changed.event;

  private server: RemoteServer | undefined;
  private serverClientCountSub: { dispose(): void } | undefined;
  private tunnelStateSub: { dispose(): void };
  private panel: vscode.WebviewPanel | undefined;
  private panelDisposables: vscode.Disposable[] = [];

  private running = false;
  private mode: RemoteConnectMode = 'lan';
  private allowInteraction = true;
  private port: number | undefined;
  private token: string | undefined;
  private lastToken: string | undefined;
  private bindHost = '0.0.0.0';
  private selectedLanIp: string | undefined;
  private broadcastTimer: ReturnType<typeof setTimeout> | undefined;
  private startInFlight: Promise<RemoteSessionInfo> | undefined;
  private prewarmAbort: AbortController | undefined;
  private autoReconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private tunnelWasConnected = false;
  private autoReconnectAttempts = 0;
  private tunnelStartInFlight = false;
  private disposed = false;

  constructor(
    private readonly projects: Projects,
    private readonly terminals: ProjectTerminals,
    private readonly branches: ProjectBranches,
    private readonly tracker: TerminalOutputTracker,
    tunnelDeps: RemoteConnectControllerOptions = {}
  ) {
    this.storageDir = tunnelDeps.storageDir;
    this.state = tunnelDeps.state;
    this.actionHandlers = tunnelDeps.actionHandlers;
    this.getProjectMeta = tunnelDeps.getProjectMeta;
    this.allowInteraction = this.readConfig().allowInteraction;
    const storageDir = this.storageDir;
    this.tunnelManager = new TunnelManager({
      ...tunnelDeps,
      ensureManagedCloudflared:
        tunnelDeps.ensureManagedCloudflared ??
        (storageDir
          ? (onProgress, signal, opts) =>
              ensureManagedCloudflared({
                storageDir,
                force: opts?.force,
                onProgress: (p) => onProgress({ stage: p.stage, percent: p.percent }),
                signal,
              })
          : undefined),
      resolveExternalUri:
        tunnelDeps.resolveExternalUri ??
        (async (localUrl: string) => {
          const resolved = await vscode.env.asExternalUri(vscode.Uri.parse(localUrl));
          return resolved.toString(true);
        }),
    });

    this.tunnelStateSub = this.tunnelManager.onDidChangeState((tunnelState) => {
      if (this.disposed) {
        return;
      }
      if (tunnelState.status === 'connected') {
        this.tunnelWasConnected = true;
        this.autoReconnectAttempts = 0;
        this.clearAutoReconnect(false);
      } else if (
        this.running &&
        this.mode === 'remote' &&
        !this.tunnelStartInFlight &&
        tunnelState.status === 'error' &&
        this.tunnelWasConnected &&
        this.autoReconnectAttempts < 3 &&
        !this.autoReconnectTimer
      ) {
        const delayMs = [1500, 4000, 9000][this.autoReconnectAttempts++] ?? 9000;
        this.autoReconnectTimer = setTimeout(() => {
          this.autoReconnectTimer = undefined;
          if (!this.disposed && this.running && this.mode === 'remote') {
            void this.startTunnelInternal(false);
          }
        }, delayMs);
        this.autoReconnectTimer.unref?.();
      }
      if (this.running) {
        this.updatePanel();
        this.emitChange();
      }
    });
  }

  isRunning(): boolean {
    return this.running;
  }

  async startOrReveal(targetColumn?: vscode.ViewColumn): Promise<RemoteSessionInfo> {
    if (this.disposed) {
      return this.getSessionInfo();
    }

    if (this.startInFlight) {
      const info = await this.startInFlight;
      if (!this.disposed) {
        this.revealOrCreatePanel(targetColumn);
      }
      return info;
    }

    if (this.running && this.server) {
      this.revealOrCreatePanel(targetColumn);
      this.updatePanel();
      return this.getSessionInfo();
    }

    this.startInFlight = this.startSessionInternal(targetColumn);
    try {
      return await this.startInFlight;
    } finally {
      this.startInFlight = undefined;
    }
  }

  async stop(): Promise<void> {
    clearTimeout(this.broadcastTimer);
    this.broadcastTimer = undefined;
    this.abortPrewarm();
    this.clearAutoReconnect(true);

    this.running = false;
    this.port = undefined;
    this.token = undefined;

    this.serverClientCountSub?.dispose();
    this.serverClientCountSub = undefined;

    const server = this.server;
    this.server = undefined;

    await Promise.all([
      this.tunnelManager.stop(),
      server ? server.stop() : Promise.resolve(),
    ]);

    this.updatePanel();
    this.emitChange();
  }

  async startBackground(): Promise<RemoteSessionInfo> {
    if (this.disposed || this.running || this.startInFlight) {
      return this.getSessionInfo();
    }
    this.startInFlight = this.startSessionInternal(undefined, false);
    try {
      return await this.startInFlight;
    } finally {
      this.startInFlight = undefined;
    }
  }

  async regenerateToken(): Promise<RemoteSessionInfo> {
    if (this.disposed || !this.running || !this.server) {
      return this.getSessionInfo();
    }

    const nextToken = this.generateUniqueToken();
    this.token = nextToken;
    this.lastToken = nextToken;
    if (this.readConfig().persistToken) {
      await this.state?.update(PERSISTED_TOKEN_KEY, nextToken);
    }
    this.server.setToken(nextToken);
    this.tunnelManager.setToken(nextToken);

    this.updatePanel();
    this.emitChange();
    return this.getSessionInfo();
  }

  async setMode(mode: RemoteConnectMode): Promise<RemoteSessionInfo> {
    if (this.disposed || (mode !== 'lan' && mode !== 'remote')) {
      return this.getSessionInfo();
    }
    this.mode = mode;
    if (mode === 'lan') {
      this.clearAutoReconnect(true);
    }

    if (this.running && mode === 'remote') {
      const tunnel = this.tunnelManager.getState();
      if (
        tunnel.status !== 'connected' &&
        tunnel.status !== 'connecting' &&
        tunnel.status !== 'downloading'
      ) {
        this.updatePanel();
        await this.startTunnelInternal();
        if (this.disposed) {
          return this.getSessionInfo();
        }
      }
    }

    this.updatePanel();
    this.emitChange();
    return this.getSessionInfo();
  }

  async setSelectedLanIp(ip: string): Promise<RemoteSessionInfo> {
    if (this.disposed) {
      return this.getSessionInfo();
    }
    const trimmed = ip.trim();
    if (trimmed) {
      this.selectedLanIp = trimmed;
    }
    this.updatePanel();
    this.emitChange();
    return this.getSessionInfo();
  }

  async restartTunnel(): Promise<RemoteSessionInfo> {
    if (this.disposed || !this.running || this.port === undefined || !this.token) {
      return this.getSessionInfo();
    }
    this.mode = 'remote';
    this.updatePanel();
    await this.startTunnelInternal();
    if (this.disposed) {
      return this.getSessionInfo();
    }
    this.updatePanel();
    this.emitChange();
    return this.getSessionInfo();
  }

  async setAllowInteraction(enabled: boolean, persist = true): Promise<RemoteSessionInfo> {
    if (this.disposed) {
      return this.getSessionInfo();
    }
    this.allowInteraction = Boolean(enabled);
    this.server?.setAllowInteraction(this.allowInteraction);
    if (persist) {
      const cfg = vscode.workspace.getConfiguration('orcal.remoteConnect');
      await cfg.update('allowInteraction', this.allowInteraction, vscode.ConfigurationTarget.Global);
    }
    this.updatePanel();
    this.scheduleBroadcast();
    this.emitChange();
    return this.getSessionInfo();
  }

  syncConfigFromSettings(): void {
    if (this.disposed) return;
    const next = this.readConfig().allowInteraction;
    if (next !== this.allowInteraction) {
      this.allowInteraction = next;
      this.server?.setAllowInteraction(next);
      this.updatePanel();
      this.scheduleBroadcast();
      this.emitChange();
    }
  }

  getSessionInfo(): RemoteSessionInfo {
    const tunnel = this.tunnelManager.getState();
    if (!this.running || this.port === undefined || !this.token) {
      return {
        running: false,
        mode: this.mode,
        allowInteraction: this.allowInteraction,
        lanIps: [],
        tunnel,
        connectedClients: 0,
      };
    }

    const lan = resolveLanDiscovery({
      bindHost: this.bindHost,
      port: this.port,
      token: this.token,
      selectedIp: this.selectedLanIp,
    });
    this.selectedLanIp = lan.selectedLanIp;

    const remoteUrl = tunnel.status === 'connected' ? tunnel.url : undefined;
    const activeUrl = this.mode === 'lan' ? lan.lanUrl : remoteUrl;

    let qrSvg: string | undefined;
    let qrError: string | undefined;
    if (activeUrl) {
      try {
        qrSvg = renderQrSvg(activeUrl);
      } catch (err) {
        qrError = err instanceof Error ? err.message : 'Unable to generate QR code for this URL.';
      }
    }

    const cfg = this.readConfig();
    const cloudflaredInstalled = Boolean(
      resolveCloudflaredBinary(cfg.cloudflaredPath, {
        managedPath: this.storageDir ? getManagedCloudflaredPath(this.storageDir) : undefined,
      })
    );

    return {
      running: true,
      mode: this.mode,
      allowInteraction: this.allowInteraction,
      tokenPersisted: cfg.persistToken && Boolean(this.state),
      port: this.port,
      token: this.token,
      lanIps: lan.lanIps,
      selectedLanIp: lan.selectedLanIp,
      lanWarning: lan.lanWarning,
      lanUrl: lan.lanUrl,
      remoteUrl,
      activeUrl,
      qrSvg,
      qrError,
      tunnel,
      connectedClients: this.server?.getConnectedClientCount() ?? 0,
      cloudflaredInstalled,
      installHint: this.getPlatformInstallHint(),
      autoReconnecting: Boolean(this.autoReconnectTimer),
    };
  }

  buildSnapshot(): RemoteStateSnapshot {
    const activeProjectId = this.projects.activeId;
    const visibleFolders = this.projects.visibleFolders;
    const hiddenFolders = this.projects.hiddenFolders;
    const hiddenActiveFolder = activeProjectId
      ? hiddenFolders.find(({ uri }) => uri.toString() === activeProjectId)
      : undefined;

    const projects: RemoteProjectView[] = visibleFolders.map((folder) => {
      const id = folder.uri.toString();
      const details = this.terminals.sessionDetails(id);
      const terminals: RemoteTerminalView[] = details.map((detail) => {
        const output = this.tracker.getOutput(detail.id);
        return {
          id: detail.id,
          projectId: id,
          name: detail.name,
          color: detail.color,
          active: detail.active,
          status: detail.status,
          shell: detail.shell,
          cwd: detail.cwd ?? output?.cwd,
          shellIntegrationActive: detail.shellIntegrationActive,
          agent: detail.agent,
          agentRunning: detail.agentRunning,
          agentState: detail.agentState,
          agentStateReason: detail.agentStateReason,
          lastCommand: output?.lastCommand,
          lastExitCode: output?.lastExitCode,
          outputSeq: output?.seq ?? 0,
          outputLines: output?.lines ?? [],
        };
      });

      const meta = this.getProjectMeta?.(id);
      return {
        id,
        name: folder.name,
        path: folder.uri.fsPath,
        disambiguation: this.projects.disambiguation(folder, visibleFolders),
        color: this.projects.color(id),
        pinned: this.projects.isPinned(id),
        active: id === activeProjectId,
        branch: this.branches.get(id),
        changedFilesCount: meta?.changedFilesCount,
        isWorktree: meta?.isWorktree,
        terminals,
      };
    });

    return {
      version: 1,
      generatedAt: new Date().toISOString(),
      readOnly: !this.allowInteraction || !vscode.workspace.isTrusted,
      workspaceTrusted: vscode.workspace.isTrusted,
      activeProjectId,
      hiddenActiveProject: hiddenActiveFolder
        ? { id: hiddenActiveFolder.uri.toString(), name: hiddenActiveFolder.name }
        : undefined,
      projects,
    };
  }

  scheduleBroadcast(): void {
    if (this.disposed || !this.running || !this.server) {
      return;
    }
    if (this.broadcastTimer) {
      clearTimeout(this.broadcastTimer);
    }
    this.broadcastTimer = setTimeout(() => {
      this.broadcastTimer = undefined;
      if (!this.disposed && this.running && this.server) {
        this.server.broadcastSnapshot(this.buildSnapshot());
      }
    }, SNAPSHOT_DEBOUNCE_MS);
  }

  notifyTerminalOutput(event: TerminalOutputEvent): void {
    if (this.disposed || !this.running || !this.server) {
      return;
    }
    this.server.broadcastOutput(event);
  }

  notifyTerminalStatus(event: TerminalStatusEvent): void {
    if (this.disposed || !this.running || !this.server) {
      return;
    }
    this.server.broadcastStatus(event);
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.abortPrewarm();
    this.clearAutoReconnect(true);
    this.disposePanelOnly();
    void this.stop().finally(() => {
      this.tunnelStateSub.dispose();
      this.changed.dispose();
    });
  }

  private async startSessionInternal(targetColumn?: vscode.ViewColumn, revealPanel = true): Promise<RemoteSessionInfo> {
    const config = this.readConfig();
    const savedToken = config.persistToken ? this.state?.get<string>(PERSISTED_TOKEN_KEY) : undefined;
    const token =
      typeof savedToken === 'string' && savedToken.trim().length >= 16
        ? savedToken.trim()
        : this.generateUniqueToken();
    if (config.persistToken && token !== savedToken) {
      await this.state?.update(PERSISTED_TOKEN_KEY, token);
    }
    this.allowInteraction = config.allowInteraction;

    const savedPort = config.port === 0 && config.persistToken
      ? this.state?.get<number>(PERSISTED_PORT_KEY)
      : undefined;
    const preferredPort =
      config.port > 0
        ? config.port
        : (typeof savedPort === 'number' && Number.isInteger(savedPort) && savedPort >= 1024 && savedPort <= 65535
            ? savedPort
            : 0);

    const createServer = (portToBind: number) => new RemoteServer({
      host: config.bindHost,
      port: portToBind,
      token,
      allowInteraction: this.allowInteraction,
      handlers: this.actionHandlers,
      initialSnapshot: this.buildSnapshot(),
      getSnapshot: () => this.buildSnapshot(),
    });

    let server = createServer(preferredPort);
    let boundPort: number;
    try {
      boundPort = await server.start();
    } catch (err) {
      // If the previously persisted port is busy, fall back cleanly to an ephemeral port.
      if (config.port === 0 && preferredPort !== 0) {
        server = createServer(0);
        boundPort = await server.start();
      } else {
        throw err;
      }
    }

    if (config.port === 0 && config.persistToken && boundPort !== savedPort) {
      await this.state?.update(PERSISTED_PORT_KEY, boundPort);
    }

    if (this.disposed) {
      await server.stop();
      return this.getSessionInfo();
    }

    this.server = server;
    this.running = true;
    this.mode = config.defaultMode;
    this.port = boundPort;
    this.token = token;
    this.lastToken = token;
    this.bindHost = config.bindHost;

    this.serverClientCountSub = server.onDidChangeClientCount(() => {
      if (!this.disposed && this.running) {
        this.updatePanel();
        this.emitChange();
      }
    });

    if (revealPanel) {
      this.revealOrCreatePanel(targetColumn);
    }
    this.updatePanel();
    this.emitChange();

    if (this.mode === 'remote') {
      await this.startTunnelInternal();
      if (this.disposed) {
        return this.getSessionInfo();
      }
      this.updatePanel();
      this.emitChange();
    } else {
      this.prewarmManagedTunnelInBackground(config);
    }

    return this.getSessionInfo();
  }

  private abortPrewarm(): void {
    const ac = this.prewarmAbort;
    this.prewarmAbort = undefined;
    if (ac && !ac.signal.aborted) {
      ac.abort();
    }
  }

  private clearAutoReconnect(resetHistory: boolean): void {
    if (this.autoReconnectTimer) {
      clearTimeout(this.autoReconnectTimer);
      this.autoReconnectTimer = undefined;
    }
    if (resetHistory) {
      this.tunnelWasConnected = false;
      this.autoReconnectAttempts = 0;
    }
  }

  private prewarmManagedTunnelInBackground(config: RemoteConnectConfig): void {
    if (
      this.disposed ||
      !this.storageDir ||
      !config.autoInstallCloudflared ||
      config.publicUrl.trim() ||
      config.tunnelCommand.trim()
    ) {
      return;
    }
    const existing = resolveCloudflaredBinary(config.cloudflaredPath, {
      managedPath: getManagedCloudflaredPath(this.storageDir),
    });
    if (existing) {
      return;
    }
    this.abortPrewarm();
    const ac = new AbortController();
    this.prewarmAbort = ac;
    void ensureManagedCloudflared({
      storageDir: this.storageDir,
      signal: ac.signal,
    })
      .catch(() => {
        // Pre-warm is best-effort; errors are surfaced if the user activates Remote mode.
      })
      .finally(() => {
        if (this.prewarmAbort === ac) {
          this.prewarmAbort = undefined;
        }
      });
  }

  private async startTunnelInternal(forceInstall = false): Promise<void> {
    if (!this.running || this.port === undefined || !this.token) {
      return;
    }
    this.clearAutoReconnect(false);
    if (forceInstall) {
      this.tunnelWasConnected = false;
      this.autoReconnectAttempts = 0;
    }
    const config = this.readConfig();
    this.tunnelStartInFlight = true;
    try {
      await this.tunnelManager.start({
        port: this.port,
        token: this.token,
        publicUrl: config.publicUrl,
        tunnelCommand: config.tunnelCommand,
        cloudflaredPath: config.cloudflaredPath,
        managedCloudflaredPath: this.storageDir
          ? getManagedCloudflaredPath(this.storageDir)
          : undefined,
        autoInstallCloudflared: forceInstall ? true : config.autoInstallCloudflared,
        forceInstallCloudflared: forceInstall,
        autoSshFallback: config.autoFallbackSsh,
        sshKnownHostsPath: this.storageDir ? path.join(this.storageDir, 'ssh_known_hosts') : undefined,
      });
    } finally {
      this.tunnelStartInFlight = false;
    }
    if (!this.disposed && this.running) {
      this.updatePanel();
      this.emitChange();
    }
  }

  private getPlatformInstallHint(
    platform: NodeJS.Platform = process.platform
  ): { label: string; command: string } {
    if (platform === 'darwin') {
      return {
        label: 'Install Cloudflare Tunnel (macOS Homebrew):',
        command: 'brew install cloudflared',
      };
    }
    if (platform === 'win32') {
      return {
        label: 'Install Cloudflare Tunnel (Windows Winget):',
        command: 'winget install --id Cloudflare.cloudflared',
      };
    }
    return {
      label: 'Install Cloudflare Tunnel (Linux):',
      command:
        'curl -fsSL https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 -o ~/.local/bin/cloudflared && chmod +x ~/.local/bin/cloudflared',
    };
  }

  private readConfig(): RemoteConnectConfig {
    const cfg = vscode.workspace.getConfiguration('orcal.remoteConnect');
    const rawPort = cfg.get<number>('port', 0);
    const port =
      typeof rawPort === 'number' && Number.isInteger(rawPort) && rawPort >= 0 && rawPort <= 65535
        ? rawPort
        : 0;
    const rawHost = cfg.get<string>('bindHost', '0.0.0.0');
    const bindHost = typeof rawHost === 'string' && rawHost.trim() ? rawHost.trim() : '0.0.0.0';
    const rawMode = cfg.get<string>('defaultMode', 'lan');
    const defaultMode: RemoteConnectMode = rawMode === 'remote' ? 'remote' : 'lan';
    const publicUrl = cfg.get<string>('publicUrl', '') ?? '';
    const tunnelCommand = cfg.get<string>('tunnelCommand', '') ?? '';
    const cloudflaredPath = cfg.get<string>('cloudflaredPath', 'cloudflared') ?? 'cloudflared';
    const autoInstallCloudflared = cfg.get<boolean>('autoInstallCloudflared', true) !== false;
    const autoFallbackSsh = cfg.get<boolean>('autoFallbackSsh', true) !== false;
    const allowInteraction = cfg.get<boolean>('allowInteraction', true) !== false;
    const persistToken = cfg.get<boolean>('persistToken', true) !== false;

    return {
      port,
      bindHost,
      defaultMode,
      publicUrl,
      tunnelCommand,
      cloudflaredPath,
      autoInstallCloudflared,
      autoFallbackSsh,
      allowInteraction,
      persistToken,
    };
  }

  private generateUniqueToken(): string {
    let candidate = randomBytes(24).toString('base64url');
    while (candidate === this.lastToken || candidate === this.token) {
      candidate = randomBytes(24).toString('base64url');
    }
    return candidate;
  }

  private revealOrCreatePanel(targetColumn?: vscode.ViewColumn): void {
    if (this.disposed) {
      return;
    }
    const column =
      targetColumn ??
      vscode.window.tabGroups.activeTabGroup.viewColumn ??
      vscode.ViewColumn.One;

    if (this.panel) {
      if (this.panel.viewColumn !== undefined && this.panel.viewColumn !== column) {
        // Recreate inside the active project's group instead of focusing a
        // background project's group (which would un-maximize stacked groups).
        this.disposePanelOnly();
      } else {
        this.panel.reveal(column);
        return;
      }
    }

    const panel = vscode.window.createWebviewPanel(
      'orcal.remoteConnect',
      'Orcal Remote Connect',
      column,
      { enableScripts: true, retainContextWhenHidden: true }
    );
    this.panel = panel;

    const msgSub = panel.webview.onDidReceiveMessage((message: unknown) => {
      void this.handlePanelMessage(message);
    });

    const disposeSub = panel.onDidDispose(() => {
      if (this.panel === panel) {
        this.panel = undefined;
      }
      for (const sub of this.panelDisposables) {
        sub.dispose();
      }
      this.panelDisposables = [];
    });

    this.panelDisposables.push(msgSub, disposeSub);
    panel.webview.html = this.renderConnectPanelHtml(panel.webview);
    this.updatePanel();
  }

  private disposePanelOnly(): void {
    const panel = this.panel;
    this.panel = undefined;
    for (const sub of this.panelDisposables) {
      sub.dispose();
    }
    this.panelDisposables = [];
    panel?.dispose();
  }

  private async handlePanelMessage(message: unknown): Promise<void> {
    if (!message || typeof message !== 'object' || !('type' in message)) {
      return;
    }
    const msg = message as Record<string, unknown>;
    switch (msg.type) {
      case 'ready':
        this.updatePanel();
        break;
      case 'start':
        await this.startOrReveal();
        break;
      case 'stop':
        await this.stop();
        break;
      case 'setMode':
        if (msg.mode === 'lan' || msg.mode === 'remote') {
          await this.setMode(msg.mode);
        }
        break;
      case 'toggleInteraction':
        await this.setAllowInteraction(!this.allowInteraction);
        break;
      case 'selectLanIp':
        if (typeof msg.ip === 'string') {
          await this.setSelectedLanIp(msg.ip);
        }
        break;
      case 'regenerateToken':
        await this.regenerateToken();
        break;
      case 'restartTunnel':
        await this.restartTunnel();
        break;
      case 'installCloudflared':
        if (!this.disposed && this.running && this.port !== undefined && this.token) {
          this.mode = 'remote';
          this.updatePanel();
          await this.startTunnelInternal(true);
          if (!this.disposed) {
            this.updatePanel();
            this.emitChange();
          }
        }
        break;
      case 'copyUrl': {
        const activeUrl = this.getSessionInfo().activeUrl;
        if (activeUrl) {
          await vscode.env.clipboard.writeText(activeUrl);
          void this.panel?.webview.postMessage({ type: 'copied', target: 'url' });
        }
        break;
      }
      case 'copyInstallCommand':
      case 'copyBrewCommand':
        await vscode.env.clipboard.writeText(this.getPlatformInstallHint().command);
        void this.panel?.webview.postMessage({ type: 'copied', target: 'brew' });
        break;
      case 'openSettings':
        await vscode.commands.executeCommand(
          'workbench.action.openSettings',
          '@ext:mhungo.orcal-projects remoteConnect'
        );
        break;
      case 'configureSshTunnel':
        await this.configureSshTunnel();
        break;
    }
  }

  private async configureSshTunnel(): Promise<void> {
    const confirm = await vscode.window.showWarningMessage(
      'Configure an SSH reverse tunnel for Web Remote Connect? Your read-only project and terminal monitor will be forwarded through the SSH target you specify.',
      { modal: true },
      'Continue'
    );
    if (this.disposed || confirm !== 'Continue') {
      return;
    }

    const defaultCommand =
      'ssh -T -n -o PubkeyAuthentication=no -o StrictHostKeyChecking=accept-new -o NumberOfPasswordPrompts=0 -o ServerAliveInterval=20 -o ExitOnForwardFailure=yes -R 80:127.0.0.1:{port} nokey@localhost.run';
    const command = await vscode.window.showInputBox({
      title: 'Configure SSH Tunnel Command',
      prompt:
        'Enter the SSH command to expose port {port} (saved to orcal.remoteConnect.tunnelCommand).',
      value: defaultCommand,
      ignoreFocusOut: true,
      validateInput: (value) => {
        const trimmed = value.trim();
        if (!trimmed) {
          return 'Enter an SSH command.';
        }
        if (!trimmed.includes('{port}') && !trimmed.includes('{localUrl}')) {
          return 'Include {port} or {localUrl} in the command.';
        }
        return undefined;
      },
    });
    if (this.disposed || !command?.trim()) {
      return;
    }

    const cfg = vscode.workspace.getConfiguration('orcal.remoteConnect');
    await cfg.update('tunnelCommand', command.trim(), vscode.ConfigurationTarget.Global);
    if (!this.disposed && this.running) {
      await this.restartTunnel();
    }
  }

  private updatePanel(): void {
    if (this.disposed || !this.panel) {
      return;
    }
    void this.panel.webview.postMessage({
      type: 'session',
      info: this.getSessionInfo(),
    });
  }

  private emitChange(): void {
    if (this.disposed) {
      return;
    }
    this.changed.fire(this.getSessionInfo());
  }

  private renderConnectPanelHtml(webview: vscode.Webview): string {
    const nonce = randomBytes(16).toString('hex');
    const csp = [
      "default-src 'none'",
      `img-src ${webview.cspSource} data:`,
      `style-src 'nonce-${nonce}'`,
      `script-src 'nonce-${nonce}'`,
    ].join('; ');

    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="${csp}">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Orcal Remote Connect</title>
  <style nonce="${nonce}">
    * { box-sizing: border-box; }
    [hidden] { display: none !important; }
    body {
      margin: 0;
      padding: 16px 20px 24px;
      color: var(--vscode-foreground);
      background: var(--vscode-editor-background);
      font-family: var(--vscode-font-family);
      font-size: var(--vscode-font-size);
      line-height: 1.45;
    }
    .container {
      max-width: 760px;
      margin: 0 auto;
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    #active-area {
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    .header {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding-bottom: 10px;
      border-bottom: 1px solid var(--vscode-panel-border, var(--vscode-widget-border, rgba(128,128,128,0.25)));
    }
    .title-group {
      display: flex;
      flex-direction: column;
      gap: 1px;
    }
    h1 {
      margin: 0;
      font-size: 1.2em;
      font-weight: 600;
    }
    .subtitle {
      margin: 0;
      color: var(--vscode-descriptionForeground);
      font-size: 0.88em;
    }
    .header-meta {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 3px 10px;
      border-radius: 999px;
      font-size: 0.85em;
      font-weight: 600;
      border: 1px solid var(--vscode-widget-border, rgba(128,128,128,0.3));
      background: var(--vscode-badge-background);
      color: var(--vscode-badge-foreground);
    }
    .badge.ok {
      border-color: var(--vscode-terminal-ansiGreen, #16a34a);
      color: var(--vscode-terminal-ansiGreen, #16a34a);
      background: color-mix(in srgb, var(--vscode-terminal-ansiGreen, #16a34a) 12%, transparent);
    }
    .badge.warn {
      border-color: var(--vscode-editorWarning-foreground, #d97706);
      color: var(--vscode-editorWarning-foreground, #d97706);
      background: color-mix(in srgb, var(--vscode-editorWarning-foreground, #d97706) 12%, transparent);
    }
    .badge.err {
      border-color: var(--vscode-errorForeground, #dc2626);
      color: var(--vscode-errorForeground, #dc2626);
      background: color-mix(in srgb, var(--vscode-errorForeground, #dc2626) 12%, transparent);
    }
    .badge.muted {
      color: var(--vscode-descriptionForeground);
      background: transparent;
    }
    .badge-btn {
      cursor: pointer;
      transition: background-color 120ms ease, border-color 120ms ease;
    }
    .badge-btn:hover {
      filter: brightness(1.08);
    }
    .mode-bar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
    }
    .mode-tabs {
      display: inline-flex;
      border: 1px solid var(--vscode-widget-border, rgba(128,128,128,0.35));
      border-radius: 4px;
      overflow: hidden;
    }
    .mode-btn {
      padding: 6px 14px;
      border: 0;
      background: transparent;
      color: var(--vscode-foreground);
      cursor: pointer;
      font: inherit;
      font-weight: 500;
    }
    .mode-btn:hover {
      background: var(--vscode-list-hoverBackground);
    }
    .mode-btn.active {
      background: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
    }
    .lan-picker {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    select {
      padding: 4px 8px;
      background: var(--vscode-dropdown-background);
      color: var(--vscode-dropdown-foreground);
      border: 1px solid var(--vscode-dropdown-border, rgba(128,128,128,0.35));
      border-radius: 3px;
      font: inherit;
    }
    .banner {
      padding: 10px 12px;
      border-radius: 4px;
      border: 1px solid var(--vscode-widget-border, rgba(128,128,128,0.3));
      background: var(--vscode-editorWidget-background);
    }
    .banner.warn {
      border-color: var(--vscode-editorWarning-foreground, #d97706);
    }
    .banner.err {
      border-color: var(--vscode-errorForeground, #dc2626);
    }
    .card {
      padding: 14px 16px;
      border-radius: 8px;
      border: 1px solid var(--vscode-widget-border, rgba(128,128,128,0.28));
      background: var(--vscode-editorWidget-background, var(--vscode-sideBar-background));
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    .qr-card-grid {
      display: grid;
      grid-template-columns: auto minmax(0, 1fr);
      gap: 18px;
      align-items: center;
    }
    @media (max-width: 540px) {
      .qr-card-grid {
        grid-template-columns: minmax(0, 1fr);
        justify-items: center;
      }
    }
    .qr-section {
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 6px;
    }
    .qr-frame {
      background: #ffffff;
      padding: 8px;
      border-radius: 8px;
      border: 1px solid rgba(0, 0, 0, 0.12);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      max-width: 100%;
      box-shadow: 0 2px 8px rgba(0, 0, 0, 0.14);
    }
    .qr-frame svg {
      display: block;
      width: 176px;
      height: 176px;
      max-width: 100%;
      max-height: 176px;
    }
    .qr-details {
      display: flex;
      flex-direction: column;
      gap: 10px;
      min-width: 0;
      width: 100%;
    }
    .qr-caption {
      color: var(--vscode-descriptionForeground);
      font-size: 0.88em;
      line-height: 1.4;
    }
    .url-row {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      align-items: center;
    }
    .url-box {
      flex: 1 1 220px;
      min-width: 0;
      padding: 6px 9px;
      border-radius: 4px;
      border: 1px solid var(--vscode-input-border, rgba(128,128,128,0.35));
      background: var(--vscode-input-background);
      color: var(--vscode-input-foreground);
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 0.88em;
    }
    button {
      font: inherit;
      cursor: pointer;
    }
    button:focus-visible, select:focus-visible, input:focus-visible {
      outline: 1px solid var(--vscode-focusBorder);
      outline-offset: 1px;
    }
    .btn {
      padding: 6px 12px;
      border-radius: 3px;
      border: 1px solid var(--vscode-button-border, transparent);
      background: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
      font-weight: 500;
    }
    .btn:hover {
      background: var(--vscode-button-hoverBackground);
    }
    .btn.secondary {
      background: var(--vscode-button-secondaryBackground);
      color: var(--vscode-button-secondaryForeground);
    }
    .btn.secondary:hover {
      background: var(--vscode-button-secondaryHoverBackground);
    }
    .btn.danger {
      background: transparent;
      color: var(--vscode-errorForeground, #dc2626);
      border-color: var(--vscode-errorForeground, #dc2626);
    }
    .actions-row {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      align-items: center;
      justify-content: space-between;
    }
    .actions-group {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
    }
    .remediation {
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .remediation h2 {
      margin: 0;
      font-size: 1.05em;
    }
    .remediation p {
      margin: 0;
      color: var(--vscode-descriptionForeground);
    }
    .code-row {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
    }
    code {
      padding: 4px 8px;
      border-radius: 3px;
      background: var(--vscode-textCodeBlock-background, rgba(128,128,128,0.16));
      font-family: var(--vscode-editor-font-family, monospace);
    }
    .progress-track {
      width: 100%;
      height: 6px;
      border-radius: 999px;
      background: color-mix(in srgb, var(--vscode-foreground) 14%, transparent);
      overflow: hidden;
    }
    .progress-fill {
      height: 100%;
      width: 0%;
      border-radius: 999px;
      background: var(--vscode-progressBar-background, var(--vscode-button-background));
      transition: width 120ms ease-out;
    }
    .progress-fill.indeterminate {
      width: 35%;
      animation: orcal-indeterminate 1.2s ease-in-out infinite;
    }
    @keyframes orcal-indeterminate {
      0% { transform: translateX(-100%); }
      100% { transform: translateX(300%); }
    }
  </style>
</head>
<body>
  <main class="container">
    <header class="header">
      <div class="title-group">
        <h1>Orcal Web Remote Connect</h1>
        <p id="panel-subtitle" class="subtitle">Monitor and interact with workspace projects and terminals from your phone</p>
      </div>
      <div class="header-meta">
        <span id="status-badge" class="badge muted">Stopped</span>
        <span id="clients-badge" class="badge muted">0 viewers</span>
        <button id="interaction-toggle-btn" class="badge ok badge-btn" type="button" title="Toggle between Interactive control and Read-Only mode">Interactive</button>
      </div>
    </header>

    <section id="stopped-card" class="card" hidden>
      <p>Web Remote Connect is currently stopped. Start a new session to generate a fresh security token and QR code.</p>
      <div class="actions-group">
        <button id="start-btn" class="btn" type="button">Start Remote Connect</button>
      </div>
    </section>

    <div id="active-area" hidden>
      <div class="mode-bar">
        <div class="mode-tabs" role="tablist" aria-label="Connectivity mode">
          <button id="mode-lan" class="mode-btn" type="button" role="tab" data-mode="lan">LAN (Same Wi-Fi)</button>
          <button id="mode-remote" class="mode-btn" type="button" role="tab" data-mode="remote">Remote (Internet)</button>
        </div>
        <div id="lan-picker" class="lan-picker" hidden>
          <label for="lan-ip-select">LAN Interface:</label>
          <select id="lan-ip-select"></select>
        </div>
      </div>

      <div id="lan-warning" class="banner warn" hidden></div>
      <div id="qr-warning" class="banner warn" hidden></div>

      <section id="connecting-card" class="card" hidden>
        <p id="connecting-text">Connecting remote Internet tunnel…</p>
        <div id="download-progress" class="progress-track" hidden>
          <div id="download-progress-fill" class="progress-fill"></div>
        </div>
      </section>

      <section id="qr-card" class="card" hidden>
        <div class="qr-card-grid">
          <div id="qr-section" class="qr-section">
            <div id="qr-frame" class="qr-frame"></div>
          </div>

          <div class="qr-details">
            <div id="qr-caption" class="qr-caption">Scan with your phone camera to open the read-only monitor</div>
            <div class="url-row">
              <input id="url-input" class="url-box" type="text" readonly aria-label="Remote connection URL">
            </div>
            <div class="actions-group">
              <button id="copy-url-btn" class="btn" type="button">Copy URL</button>
              <button id="mask-btn" class="btn secondary" type="button">Mask Token</button>
            </div>
          </div>
        </div>
      </section>

      <section id="remediation-card" class="card remediation" hidden>
        <h2 id="remediation-title">Remote Internet Tunnel Unavailable</h2>
        <p id="remediation-error"></p>
        <div id="manual-install-row" class="code-row">
          <span id="manual-install-label">Install Cloudflare Tunnel:</span>
          <code id="manual-install-code">brew install cloudflared</code>
          <button id="copy-brew-btn" class="btn secondary" type="button">Copy Command</button>
        </div>
        <div class="actions-group">
          <button id="install-cloudflared-btn" class="btn" type="button">Auto-Setup Built-in Tunnel</button>
          <button id="open-settings-btn" class="btn secondary" type="button">Open Remote Connect Settings</button>
          <button id="ssh-tunnel-btn" class="btn secondary" type="button">Configure SSH Tunnel…</button>
          <button id="retry-tunnel-btn" class="btn secondary" type="button">Retry Tunnel</button>
          <button id="switch-lan-btn" class="btn secondary" type="button">Switch to LAN</button>
        </div>
      </section>

      <div class="actions-row">
        <div class="actions-group">
          <button id="regen-token-btn" class="btn secondary" type="button">Regenerate Token</button>
          <button id="restart-tunnel-btn" class="btn secondary" type="button" hidden>Restart Tunnel</button>
        </div>
        <button id="stop-btn" class="btn danger" type="button">Stop Connect</button>
      </div>
    </div>
  </main>

  <script nonce="${nonce}">
    (() => {
      const vscode = acquireVsCodeApi();
      const statusBadge = document.getElementById('status-badge');
      const clientsBadge = document.getElementById('clients-badge');
      const panelSubtitle = document.getElementById('panel-subtitle');
      const interactionToggleBtn = document.getElementById('interaction-toggle-btn');
      const stoppedCard = document.getElementById('stopped-card');
      const activeArea = document.getElementById('active-area');
      const modeLanBtn = document.getElementById('mode-lan');
      const modeRemoteBtn = document.getElementById('mode-remote');
      const lanPicker = document.getElementById('lan-picker');
      const lanIpSelect = document.getElementById('lan-ip-select');
      const lanWarning = document.getElementById('lan-warning');
      const qrWarning = document.getElementById('qr-warning');
      const qrCard = document.getElementById('qr-card');
      const connectingCard = document.getElementById('connecting-card');
      const connectingText = document.getElementById('connecting-text');
      const downloadProgress = document.getElementById('download-progress');
      const downloadProgressFill = document.getElementById('download-progress-fill');
      const qrSection = document.getElementById('qr-section');
      const qrFrame = document.getElementById('qr-frame');
      const qrCaption = document.getElementById('qr-caption');
      const urlInput = document.getElementById('url-input');
      const maskBtn = document.getElementById('mask-btn');
      const copyUrlBtn = document.getElementById('copy-url-btn');
      const remediationCard = document.getElementById('remediation-card');
      const remediationTitle = document.getElementById('remediation-title');
      const remediationError = document.getElementById('remediation-error');
      const manualInstallRow = document.getElementById('manual-install-row');
      const manualInstallLabel = document.getElementById('manual-install-label');
      const manualInstallCode = document.getElementById('manual-install-code');
      const installCloudflaredBtn = document.getElementById('install-cloudflared-btn');
      const copyBrewBtn = document.getElementById('copy-brew-btn');
      const restartTunnelBtn = document.getElementById('restart-tunnel-btn');

      let currentInfo = null;
      let urlMasked = false;
      let copyResetTimer = null;

      function maskUrl(raw) {
        if (!raw) return '';
        try {
          const parsed = new URL(raw);
          if (parsed.searchParams.has('token')) {
            parsed.searchParams.set('token', '••••••••');
            return parsed.toString();
          }
        } catch {}
        return raw.replace(/([?&]token=)[^&]+/, '$1••••••••');
      }

      function renderQr(svgMarkup) {
        qrFrame.replaceChildren();
        if (!svgMarkup) return;
        const parser = new DOMParser();
        const doc = parser.parseFromString(svgMarkup, 'image/svg+xml');
        const svg = doc.documentElement;
        if (svg && svg.tagName.toLowerCase() === 'svg' && !doc.querySelector('parsererror')) {
          qrFrame.appendChild(document.importNode(svg, true));
        }
      }

      function computeStatus(info) {
        if (!info.running) return { text: 'Stopped', cls: 'muted' };
        if (info.mode === 'lan') return { text: 'Listening', cls: 'ok' };
        if (info.tunnel.status === 'connected') return { text: 'Listening', cls: 'ok' };
        if (info.tunnel.status === 'downloading') return { text: 'Installing Tunnel…', cls: 'warn' };
        if (info.tunnel.status === 'connecting') return { text: 'Tunnel Connecting…', cls: 'warn' };
        if (info.autoReconnecting) return { text: 'Reconnecting…', cls: 'warn' };
        if (info.tunnel.status === 'error') return { text: 'Tunnel Error', cls: 'err' };
        return { text: 'Tunnel Unavailable', cls: 'warn' };
      }

      function render(info) {
        currentInfo = info;
        const status = computeStatus(info);
        statusBadge.textContent = status.text;
        statusBadge.className = 'badge ' + status.cls;

        const count = info.connectedClients || 0;
        clientsBadge.textContent = count === 1 ? '1 viewer' : count + ' viewers';

        const interactive = info.allowInteraction !== false;
        interactionToggleBtn.textContent = interactive ? 'Interactive' : 'Read-Only';
        interactionToggleBtn.className = 'badge badge-btn ' + (interactive ? 'ok' : 'muted');
        panelSubtitle.textContent = interactive
          ? 'Monitor and control workspace projects and terminals from your phone'
          : 'Read-only mobile monitor for workspace projects and terminals';

        stoppedCard.hidden = info.running;
        activeArea.hidden = !info.running;
        if (!info.running) return;

        modeLanBtn.classList.toggle('active', info.mode === 'lan');
        modeLanBtn.setAttribute('aria-selected', String(info.mode === 'lan'));
        modeRemoteBtn.classList.toggle('active', info.mode === 'remote');
        modeRemoteBtn.setAttribute('aria-selected', String(info.mode === 'remote'));

        const showLanPicker = info.mode === 'lan' && Array.isArray(info.lanIps) && info.lanIps.length > 0;
        lanPicker.hidden = !showLanPicker;
        if (showLanPicker) {
          lanIpSelect.replaceChildren();
          for (const ip of info.lanIps) {
            const option = document.createElement('option');
            option.value = ip;
            option.textContent = ip;
            option.selected = ip === info.selectedLanIp;
            lanIpSelect.appendChild(option);
          }
        }

        const showLanWarning = info.mode === 'lan' && Boolean(info.lanWarning);
        lanWarning.hidden = !showLanWarning;
        lanWarning.textContent = showLanWarning ? info.lanWarning : '';

        restartTunnelBtn.hidden = info.mode !== 'remote';

        const isDownloading = info.mode === 'remote' && info.tunnel.status === 'downloading';
        const showConnecting =
          info.mode === 'remote' &&
          (info.tunnel.status === 'connecting' || isDownloading);
        connectingCard.hidden = !showConnecting;
        if (showConnecting) {
          connectingText.textContent =
            info.tunnel.progress?.message ||
            (isDownloading
              ? 'Downloading built-in cloudflared…'
              : 'Connecting remote Internet tunnel…');
          downloadProgress.hidden = !isDownloading;
          if (isDownloading) {
            const pct = info.tunnel.progress?.percent;
            if (typeof pct === 'number') {
              downloadProgressFill.classList.remove('indeterminate');
              downloadProgressFill.style.width = Math.max(0, Math.min(100, pct)) + '%';
            } else {
              downloadProgressFill.style.width = '';
              downloadProgressFill.classList.add('indeterminate');
            }
          }
        }

        const showRemediation =
          info.mode === 'remote' &&
          (info.tunnel.status === 'unavailable' || info.tunnel.status === 'error' || info.tunnel.status === 'idle');
        remediationCard.hidden = !showRemediation;
        if (showRemediation) {
          remediationTitle.textContent =
            info.tunnel.status === 'error'
              ? 'Remote Internet Tunnel Error'
              : 'Remote Internet Tunnel Unavailable';
          remediationError.textContent =
            (info.tunnel.error ||
              'No Internet tunnel provider is active. Configure publicUrl, tunnelCommand, or install cloudflared.') +
            (info.autoReconnecting ? ' (Auto-reconnecting…)' : '');
          const showManualInstall = info.cloudflaredInstalled !== true && Boolean(info.installHint);
          manualInstallRow.hidden = !showManualInstall;
          if (showManualInstall && info.installHint) {
            manualInstallLabel.textContent = info.installHint.label;
            manualInstallCode.textContent = info.installHint.command;
          }
          installCloudflaredBtn.textContent = info.cloudflaredInstalled
            ? 'Auto-Setup & Repair Tunnel'
            : 'Auto-Setup Built-in Tunnel';
        }

        const hasUrl = Boolean(info.activeUrl);
        qrCard.hidden = !hasUrl;
        if (hasUrl) {
          urlInput.value = urlMasked ? maskUrl(info.activeUrl) : info.activeUrl;
          maskBtn.textContent = urlMasked ? 'Reveal Token' : 'Mask Token';
          if (info.qrSvg) {
            qrSection.hidden = false;
            qrWarning.hidden = true;
            renderQr(info.qrSvg);
            const modeNote = info.allowInteraction !== false ? 'interactive' : 'read-only';
            const tokenNote = info.tokenPersisted ? ' · Token & LAN port saved across restarts' : '';
            qrCaption.textContent =
              info.mode === 'lan'
                ? 'Scan on the same Wi-Fi / LAN (' + modeNote + tokenNote + ')'
                : 'Scan from anywhere over Internet (' + info.tunnel.provider + ', ' + modeNote + tokenNote + ')';
          } else {
            qrSection.hidden = true;
            qrWarning.hidden = !info.qrError;
            qrWarning.textContent = info.qrError || 'QR code unavailable for this URL.';
          }
        } else {
          qrWarning.hidden = true;
        }
      }

      document.getElementById('start-btn').addEventListener('click', () => vscode.postMessage({ type: 'start' }));
      document.getElementById('stop-btn').addEventListener('click', () => vscode.postMessage({ type: 'stop' }));
      interactionToggleBtn.addEventListener('click', () => vscode.postMessage({ type: 'toggleInteraction' }));
      modeLanBtn.addEventListener('click', () => vscode.postMessage({ type: 'setMode', mode: 'lan' }));
      modeRemoteBtn.addEventListener('click', () => vscode.postMessage({ type: 'setMode', mode: 'remote' }));
      lanIpSelect.addEventListener('change', () => vscode.postMessage({ type: 'selectLanIp', ip: lanIpSelect.value }));
      maskBtn.addEventListener('click', () => {
        urlMasked = !urlMasked;
        if (currentInfo) render(currentInfo);
      });
      copyUrlBtn.addEventListener('click', () => vscode.postMessage({ type: 'copyUrl' }));
      copyBrewBtn.addEventListener('click', () => vscode.postMessage({ type: 'copyInstallCommand' }));
      installCloudflaredBtn.addEventListener('click', () => vscode.postMessage({ type: 'installCloudflared' }));
      document.getElementById('open-settings-btn').addEventListener('click', () => vscode.postMessage({ type: 'openSettings' }));
      document.getElementById('ssh-tunnel-btn').addEventListener('click', () => vscode.postMessage({ type: 'configureSshTunnel' }));
      document.getElementById('retry-tunnel-btn').addEventListener('click', () => vscode.postMessage({ type: 'restartTunnel' }));
      document.getElementById('switch-lan-btn').addEventListener('click', () => vscode.postMessage({ type: 'setMode', mode: 'lan' }));
      document.getElementById('regen-token-btn').addEventListener('click', () => vscode.postMessage({ type: 'regenerateToken' }));
      restartTunnelBtn.addEventListener('click', () => vscode.postMessage({ type: 'restartTunnel' }));

      window.addEventListener('message', ({ data }) => {
        if (data?.type === 'session' && data.info) {
          render(data.info);
        } else if (data?.type === 'copied') {
          const btn = data.target === 'brew' ? copyBrewBtn : copyUrlBtn;
          const orig = data.target === 'brew' ? 'Copy Command' : 'Copy URL';
          btn.textContent = 'Copied!';
          clearTimeout(copyResetTimer);
          copyResetTimer = setTimeout(() => {
            btn.textContent = orig;
          }, 1500);
        }
      });

      vscode.postMessage({ type: 'ready' });
    })();
  </script>
</body>
</html>`;
  }
}
