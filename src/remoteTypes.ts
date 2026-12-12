/**
 * Shared types for Web Remote Connect (read-only mobile monitoring).
 *
 * Zero runtime `vscode` imports so these contracts can be shared cleanly
 * across the extension host, HTTP/SSE server, and standalone Node unit tests.
 *
 * Canonical `projectId` invariant:
 * Every `projectId`, `activeProjectId`, and `RemoteProjectView.id` MUST be the
 * canonical workspace folder URI string (`folder.uri.toString()`), matching
 * `Projects` and `ProjectsView` (never the internal SHA-256 `projectKey` hash).
 */

export type RemoteConnectMode = 'lan' | 'remote';

export type TunnelProviderKind =
  | 'publicUrl'
  | 'customCommand'
  | 'cloudflared'
  | 'vscodeExternalUri'
  | 'none';

export type RemoteTerminalStatus = 'open' | 'running' | 'unavailable';

export interface RemoteTunnelProgress {
  stage: 'downloading' | 'extracting' | 'connecting';
  percent?: number;
  message: string;
}

export interface RemoteTunnelState {
  status: 'idle' | 'downloading' | 'connecting' | 'connected' | 'unavailable' | 'error';
  provider: TunnelProviderKind;
  url?: string;
  error?: string;
  progress?: RemoteTunnelProgress;
}

export interface RemoteTerminalView {
  id: string;
  /** Canonical workspace folder URI string (`folder.uri.toString()`). */
  projectId: string;
  name: string;
  color?: string;
  active: boolean;
  status: RemoteTerminalStatus;
  shell?: string;
  cwd?: string;
  shellIntegrationActive: boolean;
  agent?: 'agy' | 'claude' | 'codex';
  agentRunning?: boolean;
  lastCommand?: string;
  lastExitCode?: number;
  outputSeq: number;
  outputLines: string[];
}

export interface RemoteProjectView {
  /** Canonical workspace folder URI string (`folder.uri.toString()`). */
  id: string;
  name: string;
  path: string;
  disambiguation?: string;
  color: string;
  pinned: boolean;
  active: boolean;
  branch?: string;
  terminals: RemoteTerminalView[];
}

export interface RemoteStateSnapshot {
  version: 1;
  generatedAt: string;
  readOnly: true;
  workspaceTrusted: boolean;
  /** Canonical workspace folder URI string (`folder.uri.toString()`). */
  activeProjectId?: string;
  hiddenActiveProject?: { id: string; name: string };
  projects: RemoteProjectView[];
}

export interface TerminalOutputEvent {
  /** Canonical workspace folder URI string (`folder.uri.toString()`). */
  projectId: string;
  terminalId: string;
  seq: number;
  lines: string[];
  replacedLastLine: boolean;
  timestamp: string;
}

export interface TerminalStatusEvent {
  /** Canonical workspace folder URI string (`folder.uri.toString()`). */
  projectId: string;
  terminalId: string;
  status: RemoteTerminalStatus;
  shell?: string;
  cwd?: string;
  shellIntegrationActive: boolean;
  agent?: 'agy' | 'claude' | 'codex';
  agentRunning?: boolean;
  lastCommand?: string;
  lastExitCode?: number;
}

export type TerminalStatusSnapshot = TerminalStatusEvent;

export interface TerminalOutputMeta {
  cwd?: string;
  command?: string;
  timestamp?: string;
}

export interface TerminalOutputState {
  sessionId: string;
  /** Canonical workspace folder URI string (`folder.uri.toString()`). */
  projectId: string;
  seq: number;
  lines: string[];
  charCount: number;
  cwd?: string;
  lastCommand?: string;
  lastExitCode?: number;
  startedAt?: string;
  endedAt?: string;
}

export interface RemoteSessionInfo {
  running: boolean;
  mode: RemoteConnectMode;
  port?: number;
  token?: string;
  lanIps: string[];
  selectedLanIp?: string;
  lanWarning?: string;
  lanUrl?: string;
  remoteUrl?: string;
  activeUrl?: string;
  qrSvg?: string;
  qrError?: string;
  tunnel: RemoteTunnelState;
  connectedClients: number;
}
