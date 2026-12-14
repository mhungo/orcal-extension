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
  | 'ssh'
  | 'vscodeExternalUri'
  | 'none';

export type RemoteTerminalStatus = 'open' | 'running' | 'unavailable';

export type RemoteAgentState = 'idle' | 'working' | 'needs_input' | 'done';

export interface RemoteTunnelProgress {
  stage: 'downloading' | 'extracting' | 'verifying' | 'connecting';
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
  agent?: 'agy' | 'claude' | 'codex' | 'omp';
  agentRunning?: boolean;
  agentState?: RemoteAgentState;
  agentStateReason?: string;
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
  changedFilesCount?: number;
  isWorktree?: boolean;
  terminals: RemoteTerminalView[];
}

export interface RemoteStateSnapshot {
  version: 1;
  generatedAt: string;
  readOnly: boolean;
  workspaceTrusted: boolean;
  /** Canonical workspace folder URI string (`folder.uri.toString()`). */
  activeProjectId?: string;
  hiddenActiveProject?: { id: string; name: string };
  projects: RemoteProjectView[];
}

export type RemoteTerminalKey =
  | 'ctrl+c'
  | 'ctrl+d'
  | 'ctrl+l'
  | 'enter'
  | 'esc'
  | 'tab'
  | 'up'
  | 'down'
  | 'y'
  | 'n';

export interface RemoteTerminalInputRequest {
  projectId: string;
  terminalId: string;
  text: string;
  submit?: boolean;
}

export interface RemoteTerminalKeyRequest {
  projectId: string;
  terminalId: string;
  key: RemoteTerminalKey;
}

export interface RemoteTerminalNewRequest {
  projectId: string;
  agent?: 'agy' | 'claude' | 'codex' | 'omp';
  resume?: boolean;
}

export interface RemoteTerminalTargetRequest {
  projectId: string;
  terminalId: string;
}

export interface RemoteProjectSwitchRequest {
  projectId: string;
}

export interface RemoteTerminalUploadRequest {
  projectId: string;
  terminalId: string;
  fileName: string;
  mimeType?: string;
  base64: string;
  prompt?: string;
  submit?: boolean;
}

export interface RemoteTerminalCommentRequest {
  projectId: string;
  terminalId: string;
  filePath: string;
  lineRange?: string;
  comment: string;
  snippet?: string;
}

export interface RemoteGitCommitRequest {
  projectId: string;
  message: string;
  push?: boolean;
}

export interface RemoteGitPrCreateRequest {
  projectId: string;
  title: string;
  body?: string;
  draft?: boolean;
  base?: string;
}

export interface RemoteGitPrFixRequest {
  projectId: string;
  terminalId: string;
}

export interface RemoteWorktreeCreateRequest {
  projectId: string;
  branchName: string;
  agent?: 'agy' | 'claude' | 'codex' | 'omp';
}

export interface RemoteActionResult {
  ok: boolean;
  message?: string;
  terminalId?: string;
  savedPath?: string;
  url?: string;
  worktreePath?: string;
}

export interface RemoteActionHandlers {
  sendTerminalInput?: (req: RemoteTerminalInputRequest) => Promise<RemoteActionResult>;
  sendTerminalKey?: (req: RemoteTerminalKeyRequest) => Promise<RemoteActionResult>;
  createTerminal?: (req: RemoteTerminalNewRequest) => Promise<RemoteActionResult>;
  focusTerminal?: (req: RemoteTerminalTargetRequest) => Promise<RemoteActionResult>;
  resumeTerminalAgent?: (req: RemoteTerminalTargetRequest) => Promise<RemoteActionResult>;
  switchProject?: (req: RemoteProjectSwitchRequest) => Promise<RemoteActionResult>;
  uploadToTerminal?: (req: RemoteTerminalUploadRequest) => Promise<RemoteActionResult>;
  sendDiffComment?: (req: RemoteTerminalCommentRequest) => Promise<RemoteActionResult>;
  getProjectDiff?: (projectId: string) => Promise<unknown>;
  getFileDiff?: (projectId: string, filePath: string) => Promise<unknown>;
  getProjectPr?: (projectId: string) => Promise<unknown>;
  commitChanges?: (req: RemoteGitCommitRequest) => Promise<RemoteActionResult>;
  createPr?: (req: RemoteGitPrCreateRequest) => Promise<RemoteActionResult>;
  sendPrFeedbackToTerminal?: (req: RemoteGitPrFixRequest) => Promise<RemoteActionResult>;
  createWorktree?: (req: RemoteWorktreeCreateRequest) => Promise<RemoteActionResult>;
}

export interface TerminalOutputEvent {
  /** Canonical workspace folder URI string (`folder.uri.toString()`). */
  projectId: string;
  terminalId: string;
  seq: number;
  lines: string[];
  replacedLastLine: boolean;
  replaceAll?: boolean;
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
  agent?: 'agy' | 'claude' | 'codex' | 'omp';
  agentRunning?: boolean;
  agentState?: RemoteAgentState;
  agentStateReason?: string;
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
  lastOutputAt?: number;
}

export interface RemoteSessionInfo {
  running: boolean;
  mode: RemoteConnectMode;
  allowInteraction: boolean;
  tokenPersisted?: boolean;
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
  cloudflaredInstalled?: boolean;
  installHint?: { label: string; command: string };
  autoReconnecting?: boolean;
}
