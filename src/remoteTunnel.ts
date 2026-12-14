import * as dns from 'node:dns';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn, type SpawnOptions } from 'node:child_process';
import type { RemoteTunnelState } from './remoteTypes.js';

const DEFAULT_STARTUP_TIMEOUT_MS = 35_000;
const DEFAULT_READINESS_TIMEOUT_MS = 18_000;
const DEFAULT_EDGE_HAIRPIN_GRACE_MS = 5_000;
const DEFAULT_STOP_GRACE_MS = 2_000;
const DEFAULT_READINESS_RETRY_MS = 600;
const STANDARD_CLOUDFLARED_PATHS = [
  '/opt/homebrew/bin/cloudflared',
  '/usr/local/bin/cloudflared',
  '/usr/bin/cloudflared',
] as const;
const PUBLIC_DNS_SERVERS = ['1.1.1.1', '1.0.0.1', '8.8.8.8', '8.8.4.4'];

const CLOUDFLARED_URL_REGEX =
  /https:\/\/(?!(?:api|www|developers|dash|community)\.trycloudflare\.com(?:\/|$|\b))[a-z0-9][a-z0-9-]*\.trycloudflare\.com/i;
const CLOUDFLARED_EDGE_REGISTERED_REGEX =
  /Registered tunnel connection\b|Connection [0-9a-f-]+ registered\b/i;
const GENERIC_URL_REGEX = /https?:\/\/[^\s"'<>]+/gi;
const SSH_BANNER_IGNORED_HOSTS = new Set([
  'localhost.run',
  'www.localhost.run',
  'admin.localhost.run',
  'docs.localhost.run',
  'status.localhost.run',
  'blog.localhost.run',
  'help.localhost.run',
  'twitter.com',
  'www.twitter.com',
  'x.com',
  'www.x.com',
  't.co',
  'github.com',
  'www.github.com',
  'pinggy.io',
  'www.pinggy.io',
  'dashboard.pinggy.io',
  'a.pinggy.io',
  'free.pinggy.io',
]);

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
    onProgress: (p: { stage: 'downloading' | 'extracting' | 'verifying'; percent?: number }) => void,
    signal: AbortSignal,
    options?: { force?: boolean }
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
  forceInstallCloudflared?: boolean;
  autoSshFallback?: boolean;
  sshKnownHostsPath?: string;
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

function cleanOutputForUrlMatching(rawText: string, requireTerminated: boolean): string {
  const cleaned = requireTerminated
    ? rawText
        .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, ' ')
        .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g, ' ')
        .replace(/\x1b[@-~]/g, ' ')
        .replace(/\x1b/g, ' ')
        .replace(/\r/g, '\n')
    : stripAnsiCodes(rawText);
  return cleaned;
}

function isUrlTerminatedAt(cleaned: string, endIdx: number, requireTerminated: boolean): boolean {
  if (!requireTerminated) return true;
  if (endIdx >= cleaned.length) return false;
  return /[\s"'<>()[\]{}|,;\n]/.test(cleaned[endIdx]);
}

function parseValidTunnelHttpsUrl(candidate: string): string | undefined {
  const trimmed = candidate.replace(/[.,;:!?)\]}]+$/g, '');
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    if (parsed.protocol !== 'https:' || !host || isLoopbackHost(host) || SSH_BANNER_IGNORED_HOSTS.has(host)) {
      return undefined;
    }
    return trimmed;
  } catch {
    return undefined;
  }
}

export function extractExternalUrlFromOutput(
  rawText: string,
  specificPattern?: RegExp,
  options: { requireTerminated?: boolean } = {}
): string | undefined {
  const requireTerminated = options.requireTerminated === true;
  const cleaned = cleanOutputForUrlMatching(rawText, requireTerminated);
  if (!cleaned) return undefined;

  if (specificPattern) {
    const flags = specificPattern.flags.includes('g')
      ? specificPattern.flags
      : `${specificPattern.flags}g`;
    const re = new RegExp(specificPattern.source, flags);
    let match: RegExpExecArray | null;
    while ((match = re.exec(cleaned)) !== null) {
      const candidate = match[0];
      const endIdx = match.index + candidate.length;
      if (isUrlTerminatedAt(cleaned, endIdx, requireTerminated)) {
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
    if (!isUrlTerminatedAt(cleaned, endIdx, requireTerminated)) {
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

/**
 * Extracts a tunnel HTTPS URL from SSH tunnel providers (`localhost.run`, `pinggy.io`,
 * etc.) while ignoring welcome-banner documentation/social links.
 */
export function extractSshTunnelUrl(
  rawText: string,
  options: { requireTerminated?: boolean } = {}
): string | undefined {
  const requireTerminated = options.requireTerminated === true;
  const cleaned = cleanOutputForUrlMatching(rawText, requireTerminated);
  if (!cleaned) return undefined;

  const tlsTerminationRe = /tunneled with tls termination[,:\s]+(https:\/\/[^\s"'<>]+)/gi;
  let match: RegExpExecArray | null;
  while ((match = tlsTerminationRe.exec(cleaned)) !== null) {
    const endIdx = match.index + match[0].length;
    if (!isUrlTerminatedAt(cleaned, endIdx, requireTerminated)) {
      continue;
    }
    const valid = parseValidTunnelHttpsUrl(match[1]);
    if (valid) return valid;
  }

  const jsonAddrRe = /"address"\s*:\s*"((?:https?:\/\/)?[a-z0-9-]+(?:\.[a-z0-9-]+)+\.[a-z]{2,})"/gi;
  while ((match = jsonAddrRe.exec(cleaned)) !== null) {
    const rawAddr = match[1].includes('://') ? match[1] : `https://${match[1]}`;
    const valid = parseValidTunnelHttpsUrl(rawAddr);
    if (valid) return valid;
  }

  const httpsRe = /https:\/\/[^\s"'<>]+/gi;
  while ((match = httpsRe.exec(cleaned)) !== null) {
    const endIdx = match.index + match[0].length;
    if (!isUrlTerminatedAt(cleaned, endIdx, requireTerminated)) {
      continue;
    }
    const valid = parseValidTunnelHttpsUrl(match[0]);
    if (valid) return valid;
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

export function resolveSshBinary(
  deps: Pick<TunnelManagerDependencies, 'existsSync' | 'env' | 'platform'> = {}
): string | undefined {
  const existsSync = deps.existsSync ?? fs.existsSync;
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const binaryName = platform === 'win32' ? 'ssh.exe' : 'ssh';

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

  const fallbacks =
    platform === 'win32'
      ? [path.join(env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe')]
      : ['/usr/bin/ssh', '/bin/ssh', '/opt/homebrew/bin/ssh', '/usr/local/bin/ssh'];
  for (const fallback of fallbacks) {
    if (existsSync(fallback)) {
      return fallback;
    }
  }

  return undefined;
}

export function formatOpenSshOptionPath(filePath: string): string {
  return /\s/.test(filePath) ? `"${filePath.replace(/"/g, '\\"')}"` : filePath;
}

export function buildNonInteractiveSshArgs(
  port: number,
  knownHostsPath?: string,
  target: 'localhost.run' | 'pinggy' = 'localhost.run'
): string[] {
  const baseArgs = [
    '-T',
    '-n',
    ...(target === 'pinggy' ? ['-p', '443'] : []),
    '-o', 'PubkeyAuthentication=no',
    '-o', 'StrictHostKeyChecking=accept-new',
    ...(knownHostsPath
      ? ['-o', `UserKnownHostsFile=${formatOpenSshOptionPath(knownHostsPath)}`]
      : []),
    '-o', 'NumberOfPasswordPrompts=0',
    '-o', 'ConnectTimeout=10',
    '-o', 'ServerAliveInterval=20',
    '-o', 'ServerAliveCountMax=3',
    '-o', 'ExitOnForwardFailure=yes',
  ];
  return target === 'pinggy'
    ? [...baseArgs, '-R', `0:127.0.0.1:${port}`, 'a.pinggy.io']
    : [...baseArgs, '-R', `80:127.0.0.1:${port}`, 'nokey@localhost.run'];
}

function summarizeTunnelFailure(
  provider: 'customCommand' | 'cloudflared' | 'ssh',
  baseMessage: string,
  diagnosticLog: string,
  edgeRegistered: boolean
): string {
  const text = diagnosticLog.trim();
  if (!text) {
    return baseMessage;
  }
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (provider === 'cloudflared') {
    if (/x509:|certificate signed by unknown authority|tls:\s*failed to verify certificate/i.test(text)) {
      return `${baseMessage} (TLS certificate verification failed — check corporate proxy/VPN root CA)`;
    }
    const quickFail = [...lines].reverse().find((l) => /failed to request quick Tunnel/i.test(l));
    if (quickFail) {
      return `${baseMessage} (${quickFail.slice(0, 180)})`;
    }
    if (
      /7844|dial tcp|i\/o timeout|connection refused|network is unreachable|no route to host/i.test(text) &&
      !edgeRegistered
    ) {
      return `${baseMessage} (Cloudflare edge unreachable — outbound port 7844 or DNS may be blocked on this network)`;
    }
    const cfErrorLine = [...lines]
      .reverse()
      .find((l) => /\b(?:ERR|FTL)\b|error/i.test(l) && !/^Use\b/i.test(l));
    if (cfErrorLine) {
      const cleanedLine = cfErrorLine.replace(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z\s+(?:ERR|FTL)\s+/i, '');
      return `${baseMessage} (${cleanedLine.slice(0, 180)})`;
    }
  }

  if (provider === 'ssh') {
    const sshReason = [...lines]
      .reverse()
      .find(
        (l) =>
          !/if you get a permission denied|check the faq|follow your favourite|welcome to localhost\.run/i.test(
            l
          ) &&
          /Permission denied|Host key verification failed|Connection timed out|Connection refused|Could not resolve hostname|port forwarding failed|remote port forwarding failed|kex_exchange_identification/i.test(
            l
          )
      );
    if (sshReason) {
      return `${baseMessage} (${sshReason.slice(0, 180)})`;
    }
  }

  return baseMessage;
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

async function resolveViaCloudflareDoh(
  hostname: string,
  signal: AbortSignal
): Promise<boolean> {
  if (typeof globalThis.fetch !== 'function' || signal.aborted) {
    return false;
  }
  const dohSignal =
    typeof AbortSignal.any === 'function' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.any([signal, AbortSignal.timeout(2500)])
      : signal;
  try {
    const res = await globalThis.fetch(
      `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(hostname)}&type=A`,
      {
        method: 'GET',
        headers: { Accept: 'application/dns-json' },
        signal: dohSignal,
      }
    );
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return false;
    }
    const data = (await res.json()) as { Answer?: unknown[] } | undefined;
    return Array.isArray(data?.Answer) && data.Answer.length > 0;
  } catch {
    return false;
  }
}

/**
 * Waits for DNS via c-ares (`dns.promises.Resolver` pointed directly at public
 * resolvers so polling a newly minted quick-tunnel subdomain never poisons the OS
 * or corporate LAN DNS negative cache), with a Cloudflare DoH fallback when UDP 53
 * is blocked, then polls `${baseUrl}/api/state` until the request reaches the
 * local RemoteServer (401/2xx/3xx/403).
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
    const resolver = new dns.promises.Resolver({ timeout: 2000, tries: 1 });
    try {
      resolver.setServers(PUBLIC_DNS_SERVERS);
    } catch {
      // Ignore if setting custom DNS servers fails on restricted platforms
    }
    const dnsDeadline = Date.now() + 6_000;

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
              if (await resolveViaCloudflareDoh(hostname, signal)) {
                break;
              }
            }
          }
        } else if (code !== 'ESERVFAIL') {
          if (await resolveViaCloudflareDoh(hostname, signal)) {
            break;
          }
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
      if (res.status === 401 || (res.status >= 200 && res.status < 400) || res.status === 403) {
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
 * 3. `cloudflared` quick tunnel (with automatic managed install, verification & retry)
 * 4. Injected `resolveExternalUri` (non-loopback only)
 * 5. Built-in non-interactive OpenSSH reverse tunnel fallback (`localhost.run`)
 * 6. `error` / `unavailable` (`provider: 'none'`)
 *
 * Zero runtime `vscode` imports.
 */
export class TunnelManager {
  private readonly spawnProcess: SpawnTunnelProcess;
  private readonly hasCustomSpawn: boolean;
  private readonly resolveExternalUri?: (localUrl: string) => Promise<string | undefined>;
  private readonly ensureManagedCloudflared?: (
    onProgress: (p: { stage: 'downloading' | 'extracting' | 'verifying'; percent?: number }) => void,
    signal: AbortSignal,
    options?: { force?: boolean }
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
      const isSshTunnelCmd = /\b(?:localhost\.run|pinggy\.io)\b/i.test(substituted);
      return this.startSpawnedTunnel({
        gen,
        provider: 'customCommand',
        command: substituted,
        args: [],
        spawnOptions: { shell: true, stdio: ['ignore', 'pipe', 'pipe'], env: this.env },
        urlExtractor: isSshTunnelCmd
          ? (t, reqTerm) => extractSshTunnelUrl(t, { requireTerminated: reqTerm })
          : undefined,
        token: options.token,
      });
    }

    // 3. Auto-detected or managed cloudflared quick tunnel
    const trimmedCloudflared = options.cloudflaredPath?.trim() ?? '';
    const isDefaultCloudflared =
      !trimmedCloudflared ||
      trimmedCloudflared === 'cloudflared' ||
      trimmedCloudflared === 'cloudflared.exe';
    let downloadError: string | undefined;
    let cloudflaredError: string | undefined;

    const runManagedInstall = async (
      force: boolean,
      emitInitialState: boolean
    ): Promise<string | undefined> => {
      if (!this.ensureManagedCloudflared) {
        return undefined;
      }
      const ac = new AbortController();
      this.downloadAbort = ac;
      if (emitInitialState) {
        this.setState({
          status: 'downloading',
          provider: 'cloudflared',
          progress: {
            stage: 'downloading',
            message: force
              ? 'Reinstalling built-in cloudflared…'
              : 'Downloading built-in cloudflared…',
          },
        });
      }
      try {
        const installedPath = await this.ensureManagedCloudflared(
          (p) => {
            if (gen !== this.generation) return;
            const message =
              p.stage === 'verifying'
                ? 'Verifying built-in cloudflared…'
                : p.stage === 'extracting'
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
          },
          ac.signal,
          force ? { force: true } : undefined
        );
        if (gen !== this.generation) {
          return undefined;
        }
        return installedPath;
      } catch (err) {
        if (gen === this.generation) {
          downloadError = err instanceof Error ? err.message : String(err);
        }
        return undefined;
      } finally {
        if (this.downloadAbort === ac) {
          this.downloadAbort = undefined;
        }
      }
    };

    let cloudflaredBin: string | undefined;
    if (options.forceInstallCloudflared && isDefaultCloudflared && this.ensureManagedCloudflared) {
      cloudflaredBin = await runManagedInstall(true, true);
      if (gen !== this.generation) {
        return this.getState();
      }
    }

    if (!cloudflaredBin) {
      cloudflaredBin = resolveCloudflaredBinary(options.cloudflaredPath, {
        existsSync: this.existsSync,
        env: this.env,
        platform: this.platform,
        managedPath: options.managedCloudflaredPath,
      });
    }

    if (
      cloudflaredBin &&
      cloudflaredBin === options.managedCloudflaredPath &&
      isDefaultCloudflared &&
      options.autoInstallCloudflared !== false &&
      this.ensureManagedCloudflared
    ) {
      const verifiedPath = await runManagedInstall(false, false);
      if (gen !== this.generation) {
        return this.getState();
      }
      cloudflaredBin = verifiedPath;
    } else if (
      !cloudflaredBin &&
      isDefaultCloudflared &&
      options.autoInstallCloudflared !== false &&
      this.ensureManagedCloudflared
    ) {
      cloudflaredBin = await runManagedInstall(false, true);
      if (gen !== this.generation) {
        return this.getState();
      }
    }

    const tryCloudflared = (
      binPath: string,
      suppressErrorState: boolean,
      opts: { ipV4Only?: boolean; autoProtocol?: boolean } = {}
    ) => {
      const args = ['tunnel', '--url', localUrl];
      if (!opts.autoProtocol) {
        args.push('--protocol', 'http2');
      }
      if (opts.ipV4Only) {
        args.push('--edge-ip-version', '4');
      }
      args.push('--no-autoupdate');
      return this.startSpawnedTunnel({
        gen,
        provider: 'cloudflared',
        command: binPath,
        args,
        spawnOptions: { shell: false, stdio: ['ignore', 'pipe', 'pipe'], env: this.env },
        urlPattern: CLOUDFLARED_URL_REGEX,
        token: options.token,
        suppressErrorState,
      });
    };

    if (cloudflaredBin) {
      const canFallbackAfterCf =
        Boolean(this.resolveExternalUri) ||
        Boolean(options.autoSshFallback) ||
        Boolean(
          options.managedCloudflaredPath &&
            cloudflaredBin !== options.managedCloudflaredPath &&
            isDefaultCloudflared &&
            options.autoInstallCloudflared !== false &&
            this.ensureManagedCloudflared
        );
      const cfStartedAt = Date.now();
      let lastTriedCloudflaredBin = cloudflaredBin;
      let cfResult = await tryCloudflared(cloudflaredBin, canFallbackAfterCf);
      if (gen !== this.generation || cfResult.status === 'connected') {
        return cfResult.status === 'connected' ? cfResult : this.getState();
      }

      // If a system/PATH cloudflared binary failed (e.g. broken or wrong-arch binary),
      // auto-install and retry with the extension's managed binary (and IPv4 fallback in production).
      if (
        cfResult.status === 'error' &&
        options.managedCloudflaredPath &&
        cloudflaredBin !== options.managedCloudflaredPath &&
        isDefaultCloudflared &&
        options.autoInstallCloudflared !== false &&
        this.ensureManagedCloudflared
      ) {
        if (!this.hasCustomSpawn) {
          await new Promise((r) => setTimeout(r, 1_200));
          if (gen !== this.generation) {
            return this.getState();
          }
        }
        const managedBin = await runManagedInstall(false, true);
        if (gen !== this.generation) {
          return this.getState();
        }
        if (managedBin) {
          lastTriedCloudflaredBin = managedBin;
          cfResult = await tryCloudflared(
            managedBin,
            true,
            this.hasCustomSpawn ? {} : { ipV4Only: true }
          );
          if (gen !== this.generation || cfResult.status === 'connected') {
            return cfResult.status === 'connected' ? cfResult : this.getState();
          }
        }
      }

      if (
        !this.hasCustomSpawn &&
        cfResult.status === 'error' &&
        Date.now() - cfStartedAt < 12_000 &&
        !/x509:|certificate|tls:/i.test(cfResult.error ?? '')
      ) {
        await new Promise((r) => setTimeout(r, 1_800));
        if (gen !== this.generation) {
          return this.getState();
        }
        cfResult = await tryCloudflared(lastTriedCloudflaredBin, canFallbackAfterCf, {
          ipV4Only: true,
          autoProtocol: true,
        });
        if (gen !== this.generation || cfResult.status === 'connected') {
          return cfResult.status === 'connected' ? cfResult : this.getState();
        }
      }

      if (cfResult.status === 'error') {
        cloudflaredError = cfResult.error;
      }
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
        // Fall through to SSH fallback / unavailable
      }
    }

    if (gen !== this.generation) {
      return this.getState();
    }

    // 5. Automatic built-in non-interactive OpenSSH reverse tunnel fallback (localhost.run -> port-443 pinggy.io)
    let sshError: string | undefined;
    if (options.autoSshFallback === true) {
      const sshBin = resolveSshBinary({
        existsSync: this.existsSync,
        env: this.env,
        platform: this.platform,
      });
      if (sshBin) {
        this.setState({
          status: 'connecting',
          provider: 'ssh',
          progress: {
            stage: 'connecting',
            message: cloudflaredError
              ? 'Cloudflare tunnel unreachable — auto-connecting built-in SSH tunnel…'
              : 'Connecting built-in SSH tunnel…',
          },
        });
        if (options.sshKnownHostsPath && !this.hasCustomSpawn) {
          try {
            fs.mkdirSync(path.dirname(options.sshKnownHostsPath), { recursive: true });
          } catch {
            // Ignore directory creation errors
          }
        }
        const sshTimeoutMs = Math.min(this.startupTimeoutMs, 18_000);
        const sshSpawnEnv = {
          ...this.env,
          SSH_ASKPASS: '',
          SSH_ASKPASS_REQUIRE: 'never',
        };
        const sshExtractor = (text: string, requireTerminated: boolean) =>
          extractSshTunnelUrl(text, { requireTerminated });

        const sshResult = await this.startSpawnedTunnel({
          gen,
          provider: 'ssh',
          command: sshBin,
          args: buildNonInteractiveSshArgs(options.port, options.sshKnownHostsPath, 'localhost.run'),
          spawnOptions: {
            shell: false,
            stdio: ['ignore', 'pipe', 'pipe'],
            env: sshSpawnEnv,
          },
          urlExtractor: sshExtractor,
          startupTimeoutOverrideMs: sshTimeoutMs,
          token: options.token,
          suppressErrorState: true,
        });
        if (gen !== this.generation || sshResult.status === 'connected') {
          return sshResult.status === 'connected' ? sshResult : this.getState();
        }

        const primarySshError = sshResult.status === 'error' ? sshResult.error : undefined;

        this.setState({
          status: 'connecting',
          provider: 'ssh',
          progress: {
            stage: 'connecting',
            message: 'Primary SSH tunnel failed — trying port-443 SSH tunnel (pinggy.io)…',
          },
        });

        const pinggyResult = await this.startSpawnedTunnel({
          gen,
          provider: 'ssh',
          command: sshBin,
          args: buildNonInteractiveSshArgs(options.port, options.sshKnownHostsPath, 'pinggy'),
          spawnOptions: {
            shell: false,
            stdio: ['ignore', 'pipe', 'pipe'],
            env: sshSpawnEnv,
          },
          urlExtractor: sshExtractor,
          startupTimeoutOverrideMs: sshTimeoutMs,
          token: options.token,
          suppressErrorState: true,
        });
        if (gen !== this.generation || pinggyResult.status === 'connected') {
          return pinggyResult.status === 'connected' ? pinggyResult : this.getState();
        }

        const secondarySshError = pinggyResult.status === 'error' ? pinggyResult.error : undefined;
        if (primarySshError && secondarySshError) {
          sshError = `${primarySshError} Port-443 SSH fallback also failed: ${secondarySshError}`;
        } else {
          sshError = primarySshError ?? secondarySshError;
        }
      }
    }

    if (gen !== this.generation) {
      return this.getState();
    }

    if (cloudflaredError || sshError) {
      const combinedError =
        cloudflaredError && sshError
          ? `${cloudflaredError} Built-in SSH fallback also failed: ${sshError}`
          : (cloudflaredError ?? sshError);
      return this.setState({
        status: 'error',
        provider: cloudflaredError ? 'cloudflared' : 'ssh',
        error: combinedError,
      });
    }

    // 6. Unavailable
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
    provider: 'customCommand' | 'cloudflared' | 'ssh';
    command: string;
    args: readonly string[];
    spawnOptions: SpawnOptions;
    urlPattern?: RegExp;
    urlExtractor?: (text: string, requireTerminated: boolean) => string | undefined;
    startupTimeoutOverrideMs?: number;
    token: string;
    suppressErrorState?: boolean;
  }): Promise<RemoteTunnelState> {
    const {
      gen,
      provider,
      command,
      args,
      spawnOptions,
      urlPattern,
      urlExtractor,
      startupTimeoutOverrideMs,
      token,
      suppressErrorState = false,
    } = params;
    const effectiveStartupTimeoutMs = startupTimeoutOverrideMs ?? this.startupTimeoutMs;
    this.setState({ status: 'connecting', provider });

    let proc: TunnelSpawnedProcess;
    try {
      proc = this.spawnProcess(command, args, spawnOptions);
    } catch (err) {
      if (gen !== this.generation) return this.getState();
      const errState: RemoteTunnelState = {
        status: 'error',
        provider,
        error: err instanceof Error ? err.message : `Failed to start ${provider} tunnel.`,
      };
      return suppressErrorState ? errState : this.setState(errState);
    }

    this.activeProcess = proc;

    let settled = false;
    let urlMatched = false;
    let connected = false;
    let edgeRegistered = false;
    let stdoutBuffer = '';
    let stderrBuffer = '';
    let diagnosticLog = '';
    let onEdgeRegistered: (() => void) | undefined;

    return new Promise<RemoteTunnelState>((resolve) => {
      let exitCloseTimer: NodeJS.Timeout | undefined;
      let readinessDeadlineTimer: NodeJS.Timeout | undefined;
      let edgeGraceTimer: NodeJS.Timeout | undefined;
      let readinessAc: AbortController | undefined;

      const cleanupStartupListeners = () => {
        clearTimeout(timeoutId);
        if (exitCloseTimer !== undefined) {
          clearTimeout(exitCloseTimer);
          exitCloseTimer = undefined;
        }
        if (readinessDeadlineTimer !== undefined) {
          clearTimeout(readinessDeadlineTimer);
          readinessDeadlineTimer = undefined;
        }
        if (edgeGraceTimer !== undefined) {
          clearTimeout(edgeGraceTimer);
          edgeGraceTimer = undefined;
        }
        onEdgeRegistered = undefined;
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
        const enriched = summarizeTunnelFailure(provider, message, diagnosticLog, edgeRegistered);
        const errState: RemoteTunnelState = {
          status: 'error',
          provider,
          error: enriched,
        };
        resolve(suppressErrorState ? errState : this.setState(errState));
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
        const foundUrl = urlExtractor
          ? urlExtractor(text, requireTerminated)
          : extractExternalUrlFromOutput(text, urlPattern, { requireTerminated });
        if (!foundUrl) return false;
        try {
          appendTokenToUrl(foundUrl, this.currentToken || token);
        } catch {
          return false;
        }

        urlMatched = true;
        clearTimeout(timeoutId);

        const customReadinessFn =
          provider === 'cloudflared' ? this.waitForTunnelReady : undefined;
        const useBuiltInReadiness =
          provider === 'cloudflared' && !customReadinessFn && !this.hasCustomSpawn;

        if (!customReadinessFn && !useBuiltInReadiness) {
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

        if (customReadinessFn) {
          readinessDeadlineTimer = setTimeout(() => {
            failStartup(`${provider} tunnel timed out waiting for reachability.`);
          }, this.startupTimeoutMs);
          readinessDeadlineTimer.unref?.();

          void customReadinessFn(foundUrl, ac.signal).then(
            () => {
              if (settled) return;
              if (gen !== this.generation) {
                settled = true;
                cleanupStartupListeners();
                resolve(this.getState());
                return;
              }
              if (ac.signal.aborted) return;
              markConnected(foundUrl);
            },
            (err) => {
              if (settled) return;
              if (gen !== this.generation) {
                settled = true;
                cleanupStartupListeners();
                resolve(this.getState());
                return;
              }
              if (ac.signal.aborted) return;
              failStartup(
                err instanceof Error ? err.message : `${provider} tunnel failed reachability check.`
              );
            }
          );
          return true;
        }

        const scheduleEdgeGrace = () => {
          if (settled || edgeGraceTimer !== undefined) return;
          edgeGraceTimer = setTimeout(() => {
            if (!settled && gen === this.generation) {
              markConnected(foundUrl);
            }
          }, DEFAULT_EDGE_HAIRPIN_GRACE_MS);
          edgeGraceTimer.unref?.();
        };

        if (edgeRegistered) {
          scheduleEdgeGrace();
        } else {
          onEdgeRegistered = scheduleEdgeGrace;
        }

        readinessDeadlineTimer = setTimeout(() => {
          if (settled) return;
          if (edgeRegistered && gen === this.generation) {
            markConnected(foundUrl);
          } else {
            failStartup(
              `${provider} tunnel failed reachability check within ${Math.round(DEFAULT_READINESS_TIMEOUT_MS / 1000)}s.`
            );
          }
        }, DEFAULT_READINESS_TIMEOUT_MS);
        readinessDeadlineTimer.unref?.();

        void waitForCloudflaredReachable(foundUrl, ac.signal).then(
          () => {
            if (settled) return;
            if (gen !== this.generation) {
              settled = true;
              cleanupStartupListeners();
              resolve(this.getState());
              return;
            }
            if (ac.signal.aborted) return;
            markConnected(foundUrl);
          },
          (err) => {
            if (settled || ac.signal.aborted) return;
            if (gen !== this.generation) {
              settled = true;
              cleanupStartupListeners();
              resolve(this.getState());
              return;
            }
            if (edgeRegistered) {
              scheduleEdgeGrace();
            } else {
              failStartup(
                err instanceof Error ? err.message : `${provider} tunnel failed reachability check.`
              );
            }
          }
        );

        return true;
      };

      const timeoutId = setTimeout(() => {
        failStartup(`${provider} tunnel timed out after ${Math.round(effectiveStartupTimeoutMs / 1000)}s.`);
      }, effectiveStartupTimeoutMs);
      timeoutId.unref?.();

      const processStreamChunk = (stream: 'stdout' | 'stderr', chunk: Buffer | string) => {
        if (gen !== this.generation || settled) return;
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        const stripped = stripAnsiCodes(text);
        if (stripped) {
          diagnosticLog += stripped;
          if (diagnosticLog.length > 8_192) {
            diagnosticLog = diagnosticLog.slice(-8_192);
          }
          if (
            provider === 'cloudflared' &&
            !edgeRegistered &&
            CLOUDFLARED_EDGE_REGISTERED_REGEX.test(diagnosticLog.slice(-1024))
          ) {
            edgeRegistered = true;
            onEdgeRegistered?.();
          }
        }
        if (urlMatched) return;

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
