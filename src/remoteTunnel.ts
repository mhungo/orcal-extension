import * as dns from 'node:dns';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn, type SpawnOptions } from 'node:child_process';
import type { RemoteTunnelState } from './remoteTypes.js';

const DEFAULT_STARTUP_TIMEOUT_MS = 25_000;
const DEFAULT_STOP_GRACE_MS = 2_000;
const DEFAULT_READINESS_RETRY_MS = 600;
const STANDARD_CLOUDFLARED_PATHS = [
  '/opt/homebrew/bin/cloudflared',
  '/usr/local/bin/cloudflared',
  '/usr/bin/cloudflared',
] as const;

const CLOUDFLARED_URL_REGEX = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;
const GENERIC_URL_REGEX = /https?:\/\/[^\s"'<>]+/gi;

export interface TunnelSpawnedProcess {
  stdout: NodeJS.ReadableStream | null;
  stderr: NodeJS.ReadableStream | null;
  killed?: boolean;
  exitCode?: number | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  on(event: 'error', listener: (err: Error) => void): this;
  on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  on(event: 'close', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  once(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  once(event: 'close', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
}

export type SpawnTunnelProcess = (
  command: string,
  args: readonly string[],
  options: SpawnOptions
) => TunnelSpawnedProcess;

export interface TunnelManagerDependencies {
  spawnProcess?: SpawnTunnelProcess;
  resolveExternalUri?: (localUrl: string) => Promise<string | undefined>;
  ensureManagedCloudflared?: (
    onProgress: (p: { stage: 'downloading' | 'extracting'; percent?: number }) => void,
    signal: AbortSignal
  ) => Promise<string | undefined>;
  waitForTunnelReady?: (baseUrl: string, signal: AbortSignal) => Promise<void>;
  existsSync?: (filePath: string) => boolean;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  startupTimeoutMs?: number;
  stopGraceMs?: number;
}

export interface TunnelStartOptions {
  port: number;
  token: string;
  publicUrl?: string;
  tunnelCommand?: string;
  cloudflaredPath?: string;
  managedCloudflaredPath?: string;
  autoInstallCloudflared?: boolean;
}

export interface LanDiscoveryOptions {
  bindHost: string;
  port: number;
  token: string;
  selectedIp?: string;
  interfaces?: NodeJS.Dict<os.NetworkInterfaceInfo[]>;
}

export interface LanDiscoveryResult {
  lanIps: string[];
  selectedLanIp: string;
  lanUrl: string;
  lanWarning?: string;
}

/**
 * Strips ANSI/VT escape sequences so tunnel stdout/stderr URL matching is not
 * corrupted by terminal color codes or cursor escapes.
 */
export function stripAnsiCodes(text: string): string {
  if (!text) return '';
  return text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[@-~]/g, '')
    .replace(/\x1b/g, '')
    .replace(/\r/g, '');
}

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!normalized) return false;
  if (normalized === 'localhost' || normalized === '::1' || normalized === '::ffff:127.0.0.1') {
    return true;
  }
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(normalized);
}

export function isPrivateLanIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function isLinkLocalIpv4(ip: string): boolean {
  return /^169\.254\.\d{1,3}\.\d{1,3}$/.test(ip);
}

function rankLanIpv4(ip: string): number {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4) return 5;
  const [a, b] = parts;
  if (a === 192 && b === 168) return 0;
  if (a === 10) return 1;
  if (a === 172 && b >= 16 && b <= 31) return 2;
  if (isLinkLocalIpv4(ip)) return 4;
  return 3;
}

/**
 * Discovers non-internal IPv4 addresses, prioritizing RFC 1918 LAN ranges
 * (`192.168.*`, `10.*`, `172.16-31.*`) and deprioritizing link-local `169.254.*`.
 */
export function discoverLanIps(
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces()
): string[] {
  const candidates: string[] = [];
  const seen = new Set<string>();

  for (const entries of Object.values(interfaces)) {
    if (!entries) continue;
    for (const info of entries) {
      const family = info.family as string | number;
      if ((family === 'IPv4' || family === 4) && !info.internal && info.address) {
        if (!isLoopbackHost(info.address) && !seen.has(info.address)) {
          seen.add(info.address);
          candidates.push(info.address);
        }
      }
    }
  }

  return candidates.sort((left, right) => rankLanIpv4(left) - rankLanIpv4(right));
}

export function buildLanUrl(ip: string, port: number, token: string): string {
  const formattedHost = ip.includes(':') && !ip.startsWith('[') ? `[${ip}]` : ip;
  return `http://${formattedHost}:${port}/?token=${encodeURIComponent(token)}`;
}

export function getLanBindingWarning(
  bindHost: string,
  lanIps: readonly string[]
): string | undefined {
  if (isLoopbackHost(bindHost)) {
    return `Server is bound to loopback (${bindHost}); Wi-Fi devices cannot reach it. Set orcal.remoteConnect.bindHost to "0.0.0.0" for LAN access.`;
  }
  if (lanIps.length === 0) {
    return 'No active LAN IPv4 network interface detected. Using 127.0.0.1 (this machine only).';
  }
  return undefined;
}

export function resolveLanDiscovery(options: LanDiscoveryOptions): LanDiscoveryResult {
  const lanIps = discoverLanIps(options.interfaces);
  const lanWarning = getLanBindingWarning(options.bindHost, lanIps);

  let selectedLanIp: string;
  if (isLoopbackHost(options.bindHost)) {
    selectedLanIp =
      options.bindHost.trim().toLowerCase() === 'localhost' ||
      options.bindHost.trim() === '::1' ||
      options.bindHost.trim() === '[::1]'
        ? '127.0.0.1'
        : options.bindHost.trim();
  } else if (options.selectedIp && lanIps.includes(options.selectedIp)) {
    selectedLanIp = options.selectedIp;
  } else if (lanIps.length > 0) {
    selectedLanIp = lanIps[0];
  } else {
    selectedLanIp = '127.0.0.1';
  }

  return {
    lanIps,
    selectedLanIp,
    lanUrl: buildLanUrl(selectedLanIp, options.port, options.token),
    lanWarning,
  };
}

/**
 * Validates an HTTP(S) base URL, preserves any subpath while stripping trailing
 * slashes, and appends `/?token=<token>`.
 */
export function appendTokenToUrl(baseUrl: string, token: string): string {
  const trimmed = baseUrl.trim();
  const parsed = new URL(trimmed);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported tunnel URL protocol: ${parsed.protocol}`);
  }
  if (!parsed.hostname) {
    throw new Error('Tunnel URL is missing a hostname.');
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  parsed.pathname = `${cleanPath}/`;
  parsed.searchParams.set('token', token);
  return parsed.toString();
}

export function extractExternalUrlFromOutput(
  rawText: string,
  specificPattern?: RegExp,
  options: { requireTerminated?: boolean } = {}
): string | undefined {
  const requireTerminated = options.requireTerminated === true;
  const cleaned = requireTerminated
    ? rawText
        .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, ' ')
        .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g, ' ')
        .replace(/\x1b[@-~]/g, ' ')
        .replace(/\x1b/g, ' ')
        .replace(/\r/g, '\n')
    : stripAnsiCodes(rawText);
  if (!cleaned) return undefined;

  const isTerminatedAt = (endIdx: number): boolean => {
    if (!requireTerminated) return true;
    if (endIdx >= cleaned.length) return false;
    return /[\s"'<>()[\]{}|,;\n]/.test(cleaned[endIdx]);
  };

  if (specificPattern) {
    const flags = specificPattern.flags.includes('g')
      ? specificPattern.flags
      : `${specificPattern.flags}g`;
    const re = new RegExp(specificPattern.source, flags);
    let match: RegExpExecArray | null;
    while ((match = re.exec(cleaned)) !== null) {
      const candidate = match[0];
      const endIdx = match.index + candidate.length;
      if (isTerminatedAt(endIdx)) {
        return candidate;
      }
    }
    return undefined;
  }

  const re = new RegExp(GENERIC_URL_REGEX.source, 'gi');
  let match: RegExpExecArray | null;
  while ((match = re.exec(cleaned)) !== null) {
    const rawMatch = match[0];
    const endIdx = match.index + rawMatch.length;
    if (!isTerminatedAt(endIdx)) {
      continue;
    }
    const trimmed = rawMatch.replace(/[.,;:!?)\]}]+$/g, '');
    try {
      const parsed = new URL(trimmed);
      if (
        (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
        !isLoopbackHost(parsed.hostname)
      ) {
        return trimmed;
      }
    } catch {
      // Skip invalid URL candidates
    }
  }
  return undefined;
}

export function resolveCloudflaredBinary(
  configuredPath: string | undefined,
  deps: Pick<TunnelManagerDependencies, 'existsSync' | 'env' | 'platform'> & {
    managedPath?: string;
  } = {}
): string | undefined {
  const existsSync = deps.existsSync ?? fs.existsSync;
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const exeSuffix = platform === 'win32' ? '.exe' : '';
  const requested = (configuredPath ?? '').trim();

  if (requested && requested !== 'cloudflared' && requested !== 'cloudflared.exe') {
    if (requested.includes('/') || requested.includes('\\') || path.isAbsolute(requested)) {
      return existsSync(requested) ? requested : undefined;
    }
  }

  const binaryName =
    requested && !requested.includes('/') && !requested.includes('\\')
      ? requested
      : `cloudflared${exeSuffix}`;

  const pathVar = env.PATH ?? '';
  if (pathVar) {
    for (const dir of pathVar.split(path.delimiter)) {
      if (!dir) continue;
      const full = path.join(dir, binaryName);
      if (existsSync(full)) {
        return full;
      }
    }
  }

  for (const fallback of STANDARD_CLOUDFLARED_PATHS) {
    if (existsSync(fallback)) {
      return fallback;
    }
  }

  if (deps.managedPath && existsSync(deps.managedPath)) {
    return deps.managedPath;
  }

  return undefined;
}

function createAbortError(message = 'Operation aborted.'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(createAbortError());
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Waits for DNS via c-ares (`dns.promises.Resolver`) so polling a newly minted
 * quick-tunnel subdomain does not poison the OS (`mDNSResponder`) negative DNS cache,
 * then polls `${baseUrl}/api/state` through Cloudflare's edge until the request
 * reaches the local RemoteServer (returns 401/2xx/3xx/403/405 rather than
 * Cloudflare 530 / Error 1033 or transient DNS/network errors).
 */
export async function waitForCloudflaredReachable(
  baseUrl: string,
  signal: AbortSignal,
  fetchFn: typeof fetch = globalThis.fetch,
  retryIntervalMs: number = DEFAULT_READINESS_RETRY_MS
): Promise<void> {
  if (typeof fetchFn !== 'function') {
    return;
  }

  if (fetchFn === globalThis.fetch) {
    const hostname = new URL(baseUrl).hostname;
    const resolver = new dns.promises.Resolver();
    const dnsDeadline = Date.now() + 12_000;

    while (Date.now() < dnsDeadline) {
      if (signal.aborted) {
        throw createAbortError();
      }
      try {
        const ipv4 = await resolver.resolve4(hostname);
        if (ipv4.length > 0) {
          break;
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code === 'ENODATA' || code === 'ENOTFOUND' || code === 'NODATA') {
          try {
            const ipv6 = await resolver.resolve6(hostname);
            if (ipv6.length > 0) {
              break;
            }
          } catch (err6) {
            const code6 = (err6 as NodeJS.ErrnoException | undefined)?.code;
            if (
              code6 !== 'ENODATA' &&
              code6 !== 'ENOTFOUND' &&
              code6 !== 'NODATA' &&
              code6 !== 'ESERVFAIL'
            ) {
              await sleepWithAbort(1500, signal);
              break;
            }
          }
        } else if (code !== 'ESERVFAIL') {
          await sleepWithAbort(1500, signal);
          break;
        }
      }
      await sleepWithAbort(retryIntervalMs, signal);
    }
  }

  const probeUrl = `${baseUrl.replace(/\/+$/, '')}/api/state`;

  while (true) {
    if (signal.aborted) {
      throw createAbortError();
    }
    const probeSignal =
      typeof AbortSignal.any === 'function' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.any([signal, AbortSignal.timeout(4000)])
        : signal;
    try {
      const res = await fetchFn(probeUrl, {
        method: 'GET',
        redirect: 'manual',
        signal: probeSignal,
      });
      await res.body?.cancel().catch(() => {});
      if (res.status === 401 || (res.status >= 200 && res.status < 500)) {
        return;
      }
    } catch {
      if (signal.aborted) {
        throw createAbortError();
      }
    }
    await sleepWithAbort(retryIntervalMs, signal);
  }
}

/**
 * Manages remote Internet tunnel resolution and child-process lifecycle.
 *
 * Priority order:
 * 1. Configured `publicUrl`
 * 2. Custom `tunnelCommand`
 * 3. `cloudflared` quick tunnel
 * 4. Injected `resolveExternalUri` (non-loopback only)
 * 5. `unavailable` (`provider: 'none'`)
 *
 * Zero runtime `vscode` imports.
 */
export class TunnelManager {
  private readonly spawnProcess: SpawnTunnelProcess;
  private readonly hasCustomSpawn: boolean;
  private readonly resolveExternalUri?: (localUrl: string) => Promise<string | undefined>;
  private readonly ensureManagedCloudflared?: (
    onProgress: (p: { stage: 'downloading' | 'extracting'; percent?: number }) => void,
    signal: AbortSignal
  ) => Promise<string | undefined>;
  private readonly waitForTunnelReady?: (baseUrl: string, signal: AbortSignal) => Promise<void>;
  private readonly existsSync: (filePath: string) => boolean;
  private readonly env: NodeJS.ProcessEnv;
  private readonly platform: NodeJS.Platform;
  private readonly startupTimeoutMs: number;
  private readonly stopGraceMs: number;

  private state: RemoteTunnelState = { status: 'idle', provider: 'none' };
  private activeProcess: TunnelSpawnedProcess | undefined;
  private downloadAbort: AbortController | undefined;
  private readinessAbort: AbortController | undefined;
  private connectedBaseUrl: string | undefined;
  private currentToken = '';
  private generation = 0;
  private readonly listeners = new Set<(state: RemoteTunnelState) => void>();

  constructor(deps: TunnelManagerDependencies = {}) {
    this.hasCustomSpawn = Boolean(deps.spawnProcess);
    this.spawnProcess =
      deps.spawnProcess ??
      ((command, args, options) => spawn(command, args as string[], options));
    this.resolveExternalUri = deps.resolveExternalUri;
    this.ensureManagedCloudflared = deps.ensureManagedCloudflared;
    this.waitForTunnelReady = deps.waitForTunnelReady;
    this.existsSync = deps.existsSync ?? fs.existsSync;
    this.env = deps.env ?? process.env;
    this.platform = deps.platform ?? process.platform;
    this.startupTimeoutMs = deps.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    this.stopGraceMs = deps.stopGraceMs ?? DEFAULT_STOP_GRACE_MS;
  }

  getState(): RemoteTunnelState {
    return { ...this.state };
  }

  onDidChangeState(listener: (state: RemoteTunnelState) => void): { dispose(): void } {
    this.listeners.add(listener);
    return {
      dispose: () => {
        this.listeners.delete(listener);
      },
    };
  }

  setToken(token: string): void {
    this.currentToken = token;
    if (this.state.status === 'connected' && this.connectedBaseUrl) {
      this.setState({
        ...this.state,
        url: appendTokenToUrl(this.connectedBaseUrl, token),
      });
    }
  }

  async start(options: TunnelStartOptions): Promise<RemoteTunnelState> {
    const gen = ++this.generation;
    this.connectedBaseUrl = undefined;
    this.abortDownload();
    this.abortReadiness();
    const prevProc = this.activeProcess;
    this.activeProcess = undefined;
    if (prevProc) {
      await this.terminateProcess(prevProc);
    }
    if (gen !== this.generation) {
      return this.getState();
    }

    this.currentToken = options.token;

    const localUrl = `http://127.0.0.1:${options.port}`;
    this.setState({ status: 'connecting', provider: 'none' });

    // 1. Explicit publicUrl
    const publicUrl = options.publicUrl?.trim();
    if (publicUrl) {
      try {
        const tokenized = appendTokenToUrl(publicUrl, options.token);
        this.connectedBaseUrl = publicUrl;
        return this.setState({
          status: 'connected',
          provider: 'publicUrl',
          url: tokenized,
        });
      } catch (err) {
        return this.setState({
          status: 'error',
          provider: 'publicUrl',
          error: err instanceof Error ? err.message : 'Invalid publicUrl configuration.',
        });
      }
    }

    // 2. Custom tunnelCommand
    const tunnelCommand = options.tunnelCommand?.trim();
    if (tunnelCommand) {
      const substituted = tunnelCommand
        .replaceAll('{port}', String(options.port))
        .replaceAll('{localUrl}', localUrl);
      return this.startSpawnedTunnel({
        gen,
        provider: 'customCommand',
        command: substituted,
        args: [],
        spawnOptions: { shell: true, stdio: ['ignore', 'pipe', 'pipe'], env: this.env },
        token: options.token,
      });
    }

    // 3. Auto-detected or managed cloudflared quick tunnel
    let cloudflaredBin = resolveCloudflaredBinary(options.cloudflaredPath, {
      existsSync: this.existsSync,
      env: this.env,
      platform: this.platform,
      managedPath: options.managedCloudflaredPath,
    });
    const trimmedCloudflared = options.cloudflaredPath?.trim() ?? '';
    const isDefaultCloudflared =
      !trimmedCloudflared ||
      trimmedCloudflared === 'cloudflared' ||
      trimmedCloudflared === 'cloudflared.exe';
    let downloadError: string | undefined;

    if (
      !cloudflaredBin &&
      isDefaultCloudflared &&
      options.autoInstallCloudflared !== false &&
      this.ensureManagedCloudflared
    ) {
      const ac = new AbortController();
      this.downloadAbort = ac;
      this.setState({
        status: 'downloading',
        provider: 'cloudflared',
        progress: {
          stage: 'downloading',
          message: 'Downloading built-in cloudflared…',
        },
      });
      try {
        const installedPath = await this.ensureManagedCloudflared((p) => {
          if (gen !== this.generation) return;
          const message =
            p.stage === 'extracting'
              ? 'Extracting built-in cloudflared…'
              : p.percent !== undefined
                ? `Downloading built-in cloudflared (${p.percent}%)…`
                : 'Downloading built-in cloudflared…';
          this.setState({
            status: 'downloading',
            provider: 'cloudflared',
            progress: {
              stage: p.stage,
              percent: p.percent,
              message,
            },
          });
        }, ac.signal);
        if (gen !== this.generation) {
          return this.getState();
        }
        if (installedPath) {
          cloudflaredBin = installedPath;
        }
      } catch (err) {
        if (gen !== this.generation) {
          return this.getState();
        }
        downloadError = err instanceof Error ? err.message : String(err);
      } finally {
        if (this.downloadAbort === ac) {
          this.downloadAbort = undefined;
        }
      }
    }

    if (cloudflaredBin) {
      return this.startSpawnedTunnel({
        gen,
        provider: 'cloudflared',
        command: cloudflaredBin,
        args: ['tunnel', '--url', localUrl, '--protocol', 'http2', '--no-autoupdate'],
        spawnOptions: { shell: false, stdio: ['ignore', 'pipe', 'pipe'], env: this.env },
        urlPattern: CLOUDFLARED_URL_REGEX,
        token: options.token,
      });
    }

    // 4. Injected VS Code remote external URI (accepted ONLY if non-loopback)
    if (this.resolveExternalUri) {
      try {
        const resolved = await this.resolveExternalUri(localUrl);
        if (gen !== this.generation) {
          return this.getState();
        }
        if (resolved) {
          const parsed = new URL(resolved);
          if (
            (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
            !isLoopbackHost(parsed.hostname)
          ) {
            const tokenized = appendTokenToUrl(resolved, options.token);
            this.connectedBaseUrl = resolved;
            return this.setState({
              status: 'connected',
              provider: 'vscodeExternalUri',
              url: tokenized,
            });
          }
        }
      } catch {
        // Fall through to unavailable
      }
    }

    if (gen !== this.generation) {
      return this.getState();
    }

    // 5. Unavailable
    return this.setState({
      status: 'unavailable',
      provider: 'none',
      error:
        downloadError
          ? `Automatic cloudflared setup failed: ${downloadError}`
          : 'No remote Internet tunnel is active. Configure publicUrl, tunnelCommand, or install cloudflared.',
    });
  }

  async stop(): Promise<void> {
    const stopGen = ++this.generation;
    this.connectedBaseUrl = undefined;
    this.abortDownload();
    this.abortReadiness();
    const proc = this.activeProcess;
    this.activeProcess = undefined;

    if (
      this.state.status !== 'idle' ||
      this.state.provider !== 'none' ||
      this.state.url ||
      this.state.error ||
      this.state.progress
    ) {
      this.setState({ status: 'idle', provider: 'none' });
    }

    if (proc) {
      await this.terminateProcess(proc);
    }

    if (stopGen !== this.generation) {
      return;
    }
  }

  private abortDownload(): void {
    const ac = this.downloadAbort;
    this.downloadAbort = undefined;
    if (ac && !ac.signal.aborted) {
      ac.abort();
    }
  }

  private abortReadiness(): void {
    const ac = this.readinessAbort;
    this.readinessAbort = undefined;
    if (ac && !ac.signal.aborted) {
      ac.abort();
    }
  }

  private async startSpawnedTunnel(params: {
    gen: number;
    provider: 'customCommand' | 'cloudflared';
    command: string;
    args: readonly string[];
    spawnOptions: SpawnOptions;
    urlPattern?: RegExp;
    token: string;
  }): Promise<RemoteTunnelState> {
    const { gen, provider, command, args, spawnOptions, urlPattern, token } = params;
    this.setState({ status: 'connecting', provider });

    let proc: TunnelSpawnedProcess;
    try {
      proc = this.spawnProcess(command, args, spawnOptions);
    } catch (err) {
      if (gen !== this.generation) return this.getState();
      return this.setState({
        status: 'error',
        provider,
        error: err instanceof Error ? err.message : `Failed to start ${provider} tunnel.`,
      });
    }

    this.activeProcess = proc;

    let settled = false;
    let urlMatched = false;
    let connected = false;
    let stdoutBuffer = '';
    let stderrBuffer = '';

    return new Promise<RemoteTunnelState>((resolve) => {
      let exitCloseTimer: NodeJS.Timeout | undefined;
      let readinessAc: AbortController | undefined;

      const cleanupStartupListeners = () => {
        clearTimeout(timeoutId);
        if (exitCloseTimer !== undefined) {
          clearTimeout(exitCloseTimer);
          exitCloseTimer = undefined;
        }
        if (readinessAc) {
          if (this.readinessAbort === readinessAc) {
            this.readinessAbort = undefined;
          }
          if (!readinessAc.signal.aborted) {
            readinessAc.abort();
          }
          readinessAc = undefined;
        }
      };

      const failStartup = (message: string) => {
        if (settled) return;
        settled = true;
        cleanupStartupListeners();
        if (this.activeProcess === proc) {
          this.activeProcess = undefined;
        }
        this.connectedBaseUrl = undefined;
        void this.terminateProcess(proc);
        if (gen !== this.generation) {
          resolve(this.getState());
          return;
        }
        resolve(
          this.setState({
            status: 'error',
            provider,
            error: message,
          })
        );
      };

      const markConnected = (foundUrl: string) => {
        if (settled || gen !== this.generation) return;
        const tokenized = appendTokenToUrl(foundUrl, this.currentToken || token);
        settled = true;
        connected = true;
        cleanupStartupListeners();
        this.connectedBaseUrl = foundUrl;
        resolve(
          this.setState({
            status: 'connected',
            provider,
            url: tokenized,
          })
        );
      };

      const tryResolveUrl = (text: string, requireTerminated: boolean): boolean => {
        if (settled || urlMatched || gen !== this.generation) return false;
        const foundUrl = extractExternalUrlFromOutput(text, urlPattern, { requireTerminated });
        if (!foundUrl) return false;
        try {
          appendTokenToUrl(foundUrl, this.currentToken || token);
        } catch {
          return false;
        }

        urlMatched = true;
        const readinessFn =
          provider === 'cloudflared'
            ? (this.waitForTunnelReady ??
              (!this.hasCustomSpawn
                ? (url: string, sig: AbortSignal) => waitForCloudflaredReachable(url, sig)
                : undefined))
            : undefined;

        if (!readinessFn) {
          markConnected(foundUrl);
          return true;
        }

        const ac = new AbortController();
        readinessAc = ac;
        this.readinessAbort = ac;
        this.setState({
          status: 'connecting',
          provider,
          progress: {
            stage: 'connecting',
            message: 'Waiting for Cloudflare tunnel to become reachable…',
          },
        });

        void readinessFn(foundUrl, ac.signal).then(
          () => {
            if (settled) {
              return;
            }
            if (gen !== this.generation) {
              settled = true;
              cleanupStartupListeners();
              resolve(this.getState());
              return;
            }
            if (ac.signal.aborted) {
              return;
            }
            markConnected(foundUrl);
          },
          (err) => {
            if (settled) {
              return;
            }
            if (gen !== this.generation) {
              settled = true;
              cleanupStartupListeners();
              resolve(this.getState());
              return;
            }
            if (ac.signal.aborted) {
              return;
            }
            failStartup(
              err instanceof Error ? err.message : `${provider} tunnel failed reachability check.`
            );
          }
        );

        return true;
      };

      const timeoutId = setTimeout(() => {
        failStartup(`${provider} tunnel timed out after ${Math.round(this.startupTimeoutMs / 1000)}s.`);
      }, this.startupTimeoutMs);
      timeoutId.unref?.();

      const processStreamChunk = (stream: 'stdout' | 'stderr', chunk: Buffer | string) => {
        if (gen !== this.generation || settled || urlMatched) return;
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        let buf = (stream === 'stdout' ? stdoutBuffer : stderrBuffer) + text;
        if (buf.length > 32_768) {
          buf = buf.slice(-16_384);
        }

        // First check complete lines (up to last \n or \r)
        const lastBreak = Math.max(buf.lastIndexOf('\n'), buf.lastIndexOf('\r'));
        if (lastBreak >= 0) {
          const completeLines = buf.slice(0, lastBreak + 1);
          if (tryResolveUrl(completeLines, false)) {
            if (stream === 'stdout') stdoutBuffer = '';
            else stderrBuffer = '';
            return;
          }
          // Keep only the trailing partial line (plus any matchable context)
          buf = buf.slice(lastBreak + 1);
        }

        // Also match a URL on a partial line if explicitly terminated by delimiter/ANSI reset
        if (buf && tryResolveUrl(buf, true)) {
          buf = '';
        }

        if (stream === 'stdout') stdoutBuffer = buf;
        else stderrBuffer = buf;
      };

      const flushRemainingBuffers = () => {
        if (settled || urlMatched || gen !== this.generation) return;
        if (stdoutBuffer && tryResolveUrl(stdoutBuffer, false)) {
          stdoutBuffer = '';
          return;
        }
        if (stderrBuffer && tryResolveUrl(stderrBuffer, false)) {
          stderrBuffer = '';
        }
      };

      proc.stdout?.on('data', (chunk) => processStreamChunk('stdout', chunk));
      proc.stderr?.on('data', (chunk) => processStreamChunk('stderr', chunk));
      proc.stdout?.on('end', flushRemainingBuffers);
      proc.stderr?.on('end', flushRemainingBuffers);

      proc.on('error', (err) => {
        if (!settled) {
          failStartup(err.message || `${provider} tunnel failed to start.`);
          return;
        }
        if (connected && gen === this.generation) {
          this.activeProcess = undefined;
          this.connectedBaseUrl = undefined;
          this.setState({
            status: 'error',
            provider,
            error: err.message || `${provider} tunnel crashed.`,
          });
        }
      });

      let exitReason: string | undefined;

      const handleClose = () => {
        flushRemainingBuffers();
        if (!settled && exitReason) {
          failStartup(`${provider} tunnel ${exitReason} before connecting.`);
        }
      };

      const handleExit = (code: number | null, signal: NodeJS.Signals | null) => {
        const reason =
          signal !== null
            ? `terminated by signal ${signal}`
            : `exited with code ${code ?? 'unknown'}`;
        exitReason = reason;

        if (!settled) {
          flushRemainingBuffers();
          if (settled) return;

          if (!proc.stdout && !proc.stderr) {
            failStartup(`${provider} tunnel ${reason} before connecting.`);
            return;
          }

          // Allow pending stream 'data'/'end'/'close' events to flush before failing
          exitCloseTimer = setTimeout(() => {
            flushRemainingBuffers();
            if (!settled) {
              failStartup(`${provider} tunnel ${reason} before connecting.`);
            }
          }, 25);
          exitCloseTimer.unref?.();
          return;
        }
        if (connected && gen === this.generation) {
          this.activeProcess = undefined;
          this.connectedBaseUrl = undefined;
          this.setState({
            status: 'error',
            provider,
            error: `${provider} tunnel ${reason}.`,
          });
        }
      };

      proc.once('close', handleClose);
      proc.once('exit', handleExit);
    });
  }

  private terminateProcess(proc: TunnelSpawnedProcess): Promise<void> {
    if (proc.killed || proc.exitCode !== null && proc.exitCode !== undefined) {
      return Promise.resolve();
    }

    return new Promise<void>((resolve) => {
      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        clearTimeout(killTimer);
        clearTimeout(forceResolveTimer);
        resolve();
      };

      let forceResolveTimer: NodeJS.Timeout | undefined;
      const killTimer = setTimeout(() => {
        try {
          proc.kill('SIGKILL');
        } catch {
          // Ignore kill errors
        }
        forceResolveTimer = setTimeout(done, 150);
        forceResolveTimer.unref?.();
      }, this.stopGraceMs);
      killTimer.unref?.();

      proc.once('exit', done);
      proc.once('close', done);

      try {
        proc.kill('SIGTERM');
      } catch {
        done();
      }
    });
  }

  private setState(next: RemoteTunnelState): RemoteTunnelState {
    this.state = { ...next };
    const copy = this.getState();
    for (const listener of this.listeners) {
      try {
        listener(copy);
      } catch {
        // Ignore listener errors
      }
    }
    return copy;
  }
}
