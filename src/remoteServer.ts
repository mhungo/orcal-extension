import * as http from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { renderRemotePage } from './remotePage.js';
import type {
  RemoteStateSnapshot,
  TerminalOutputEvent,
  TerminalStatusEvent,
} from './remoteTypes.js';

export const MAX_SSE_CLIENTS = 20;
const DEFAULT_KEEPALIVE_MS = 15_000;
const MAX_CLIENT_LINES = 500;
const MAX_CLIENT_CHARS = 200_000;

export interface RemoteServerOptions {
  host?: string;
  port?: number;
  token: string;
  initialSnapshot?: RemoteStateSnapshot;
  getSnapshot?: () => RemoteStateSnapshot;
  keepaliveIntervalMs?: number;
  maxSseClients?: number;
}

function sha256Digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/**
 * Constant-time token comparison over SHA-256 digests so neither token length
 * nor character content is leaked via timing side channels.
 */
export function timingSafeTokenEqual(candidate: string, expected: string): boolean {
  if (!candidate || !expected) {
    return false;
  }
  const a = sha256Digest(candidate);
  const b = sha256Digest(expected);
  return timingSafeEqual(a, b);
}

function defaultSnapshot(): RemoteStateSnapshot {
  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    readOnly: true,
    workspaceTrusted: true,
    projects: [],
  };
}

function extractBearerToken(headerValue: string | string[] | undefined): string | undefined {
  if (typeof headerValue !== 'string') return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(headerValue.trim());
  if (!match) return undefined;
  const token = match[1].trim();
  return token.length > 0 ? token : undefined;
}

function applySecurityHeaders(res: http.ServerResponse): void {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:;"
  );
}

/**
 * Read-only HTTP + SSE server for Orcal Web Remote Connect.
 *
 * Zero runtime `vscode` imports so it can run in both the VS Code extension host
 * and standalone Node unit tests.
 */
export class RemoteServer {
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly keepaliveIntervalMs: number;
  private readonly maxSseClients: number;
  private token: string;
  private snapshot: RemoteStateSnapshot;
  private readonly getSnapshot?: () => RemoteStateSnapshot;
  private server: http.Server | undefined;
  private boundPort: number | undefined;
  private readonly sseClients = new Set<http.ServerResponse>();
  private keepaliveTimer: NodeJS.Timeout | undefined;
  private readonly clientCountListeners = new Set<(count: number) => void>();

  constructor(options: RemoteServerOptions) {
    this.host = options.host ?? '0.0.0.0';
    this.requestedPort = options.port ?? 0;
    this.token = options.token;
    this.getSnapshot = options.getSnapshot;
    this.snapshot = options.initialSnapshot ?? options.getSnapshot?.() ?? defaultSnapshot();
    this.keepaliveIntervalMs = options.keepaliveIntervalMs ?? DEFAULT_KEEPALIVE_MS;
    this.maxSseClients = options.maxSseClients ?? MAX_SSE_CLIENTS;
  }

  private currentSnapshot(): RemoteStateSnapshot {
    if (this.getSnapshot) {
      this.snapshot = this.getSnapshot();
    }
    return this.snapshot;
  }

  onDidChangeClientCount(listener: (count: number) => void): { dispose(): void } {
    this.clientCountListeners.add(listener);
    return {
      dispose: () => {
        this.clientCountListeners.delete(listener);
      },
    };
  }

  getPort(): number | undefined {
    return this.boundPort;
  }

  getConnectedClientCount(): number {
    return this.sseClients.size;
  }

  setToken(newToken: string): void {
    this.token = newToken;
    this.closeAllSseClients();
  }

  updateSnapshot(snapshot: RemoteStateSnapshot): void {
    this.snapshot = snapshot;
  }

  broadcastSnapshot(snapshot: RemoteStateSnapshot): void {
    this.updateSnapshot(snapshot);
    this.broadcastSseEvent('snapshot', snapshot);
  }

  broadcastOutput(event: TerminalOutputEvent): void {
    this.applyOutputToSnapshot(event);
    this.broadcastSseEvent('terminal-output', event);
  }

  broadcastStatus(event: TerminalStatusEvent): void {
    this.applyStatusToSnapshot(event);
    this.broadcastSseEvent('terminal-status', event);
  }

  async start(): Promise<number> {
    if (this.server && this.boundPort !== undefined) {
      return this.boundPort;
    }

    const server = http.createServer((req, res) => {
      this.handleRequest(req, res);
    });

    server.headersTimeout = 15_000;
    server.requestTimeout = 30_000;

    server.on('upgrade', (_req, socket) => {
      try {
        if (socket.writable && !socket.destroyed) {
          socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        }
      } finally {
        socket.destroy();
      }
    });

    server.on('clientError', (_err, socket) => {
      if (socket.writable && !socket.destroyed) {
        socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      }
      socket.destroy();
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(this.requestedPort, this.host);
    });

    const address = server.address();
    if (!address || typeof address === 'string') {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      throw new Error('Failed to determine bound HTTP server port.');
    }

    this.server = server;
    this.boundPort = address.port;

    if (this.keepaliveIntervalMs > 0) {
      this.keepaliveTimer = setInterval(() => {
        this.sendKeepalives();
      }, this.keepaliveIntervalMs);
      this.keepaliveTimer.unref?.();
    }

    return address.port;
  }

  async stop(): Promise<void> {
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = undefined;
    }

    this.closeAllSseClients();

    const server = this.server;
    this.server = undefined;
    this.boundPort = undefined;

    if (!server) {
      return;
    }

    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }

  private handleRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    try {
      applySecurityHeaders(res);

      let parsedUrl: URL | undefined;
      let urlMalformed = false;
      try {
        parsedUrl = new URL(req.url ?? '/', 'http://localhost');
      } catch {
        urlMalformed = true;
      }

      const bearerToken = extractBearerToken(req.headers.authorization);
      const hasBearer = bearerToken !== undefined;
      const queryTokens = parsedUrl !== undefined ? parsedUrl.searchParams.getAll('token') : [];
      const hasDuplicateQueryToken = queryTokens.length > 1;
      const hasQuery = queryTokens.length === 1;
      const queryToken = hasQuery ? queryTokens[0] : '';

      let authorized = false;
      if (!hasDuplicateQueryToken) {
        if (hasBearer && hasQuery) {
          authorized =
            timingSafeTokenEqual(bearerToken, this.token) &&
            timingSafeTokenEqual(queryToken, this.token);
        } else if (hasBearer) {
          authorized = timingSafeTokenEqual(bearerToken, this.token);
        } else if (hasQuery) {
          authorized = timingSafeTokenEqual(queryToken, this.token);
        }
      }

      if (!authorized) {
        if (urlMalformed && !hasBearer) {
          this.sendJson(res, 400, { error: 'Bad Request' }, req.method === 'HEAD');
          return;
        }
        this.sendUnauthorized(res, parsedUrl?.pathname ?? req.url ?? '/', req.method === 'HEAD');
        return;
      }

      if (urlMalformed || !parsedUrl) {
        this.sendJson(res, 400, { error: 'Bad Request' }, req.method === 'HEAD');
        return;
      }

      const method = (req.method ?? 'GET').toUpperCase();
      if (method !== 'GET' && method !== 'HEAD') {
        res.setHeader('Allow', 'GET, HEAD');
        this.sendJson(
          res,
          405,
          { error: 'Read-only mode: write operations are disabled' },
          false
        );
        return;
      }

      const isHead = method === 'HEAD';
      const pathname = parsedUrl.pathname;

      if (pathname === '/') {
        const html = renderRemotePage();
        const body = Buffer.from(html, 'utf8');
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Content-Length', String(body.byteLength));
        res.end(isHead ? undefined : body);
        return;
      }

      if (pathname === '/api/state') {
        this.sendJson(res, 200, this.currentSnapshot(), isHead);
        return;
      }

      if (pathname === '/api/stream') {
        if (isHead) {
          res.statusCode = 200;
          res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
          res.setHeader('Cache-Control', 'no-store, no-cache, no-transform, must-revalidate');
          res.setHeader('Connection', 'keep-alive');
          res.setHeader('X-Accel-Buffering', 'no');
          res.end();
          return;
        }
        this.handleSseConnection(req, res);
        return;
      }

      this.sendJson(res, 404, { error: 'Not Found' }, isHead);
    } catch {
      if (!res.headersSent) {
        try {
          applySecurityHeaders(res);
          this.sendJson(res, 500, { error: 'Internal Server Error' }, req.method === 'HEAD');
          return;
        } catch {
          // Fall through to destroy
        }
      }
      if (!res.destroyed) {
        res.destroy();
      }
    }
  }

  private handleSseConnection(req: http.IncomingMessage, res: http.ServerResponse): void {
    if (this.sseClients.size >= this.maxSseClients) {
      this.sendJson(res, 503, { error: 'Service Unavailable: too many connected clients' }, false);
      return;
    }

    req.setTimeout(0);
    res.setTimeout(0);

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-cache, no-transform, must-revalidate',
      Pragma: 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy':
        "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:;",
    });
    res.flushHeaders?.();

    this.sseClients.add(res);
    this.notifyClientCount();

    const cleanup = () => {
      if (this.sseClients.delete(res)) {
        this.notifyClientCount();
      }
    };

    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);

    this.writeSseFrame(res, `event: snapshot\ndata: ${JSON.stringify(this.currentSnapshot())}\n\n`);
  }

  private sendUnauthorized(res: http.ServerResponse, path: string, isHead: boolean): void {
    res.setHeader('WWW-Authenticate', 'Bearer realm="Orcal Remote Connect"');
    if (path.startsWith('/api/')) {
      this.sendJson(res, 401, { error: 'Unauthorized' }, isHead);
      return;
    }

    const html =
      '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">' +
      '<meta name="viewport" content="width=device-width, initial-scale=1">' +
      '<link rel="icon" href="data:,"><title>401 Unauthorized</title></head>' +
      '<body><h1>401 Unauthorized</h1><p>Missing or invalid access token.</p></body></html>';
    const body = Buffer.from(html, 'utf8');
    res.statusCode = 401;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Content-Length', String(body.byteLength));
    res.end(isHead ? undefined : body);
  }

  private sendJson(
    res: http.ServerResponse,
    statusCode: number,
    payload: unknown,
    isHead: boolean
  ): void {
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    res.statusCode = statusCode;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Length', String(body.byteLength));
    res.end(isHead ? undefined : body);
  }

  private broadcastSseEvent(eventName: string, payload: unknown): void {
    if (this.sseClients.size === 0) return;
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of [...this.sseClients]) {
      this.writeSseFrame(client, frame);
    }
  }

  private sendKeepalives(): void {
    if (this.sseClients.size === 0) return;
    for (const client of [...this.sseClients]) {
      this.writeSseFrame(client, ': keepalive\n\n');
    }
  }

  private writeSseFrame(client: http.ServerResponse, frame: string): void {
    if (client.destroyed || client.writableEnded) {
      if (this.sseClients.delete(client)) {
        this.notifyClientCount();
      }
      return;
    }
    try {
      client.write(frame);
    } catch {
      if (this.sseClients.delete(client)) {
        this.notifyClientCount();
      }
      try {
        client.destroy();
      } catch {
        // Ignore destroy errors
      }
    }
  }

  private closeAllSseClients(): void {
    if (this.sseClients.size === 0) return;
    const clients = [...this.sseClients];
    this.sseClients.clear();
    for (const client of clients) {
      try {
        client.end();
        client.destroy();
      } catch {
        // Ignore close errors
      }
    }
    this.notifyClientCount();
  }

  private notifyClientCount(): void {
    const count = this.sseClients.size;
    for (const listener of this.clientCountListeners) {
      try {
        listener(count);
      } catch {
        // Ignore listener errors
      }
    }
  }

  private applyOutputToSnapshot(event: TerminalOutputEvent): void {
    for (const project of this.snapshot.projects) {
      if (project.id !== event.projectId) continue;
      for (const terminal of project.terminals) {
        if (terminal.id !== event.terminalId) continue;
        if (event.seq <= terminal.outputSeq) return;
        if (event.replacedLastLine && terminal.outputLines.length > 0 && event.lines.length > 0) {
          terminal.outputLines[terminal.outputLines.length - 1] = event.lines[0];
          if (event.lines.length > 1) {
            terminal.outputLines.push(...event.lines.slice(1));
          }
        } else if (event.lines.length > 0) {
          terminal.outputLines.push(...event.lines);
        }
        let totalChars = 0;
        for (const line of terminal.outputLines) {
          totalChars += line.length;
        }
        while (
          terminal.outputLines.length > MAX_CLIENT_LINES ||
          (terminal.outputLines.length > 1 && totalChars > MAX_CLIENT_CHARS)
        ) {
          const removed = terminal.outputLines.shift();
          if (removed !== undefined) {
            totalChars -= removed.length;
          }
        }
        if (terminal.outputLines.length === 1 && terminal.outputLines[0].length > MAX_CLIENT_CHARS) {
          terminal.outputLines[0] = terminal.outputLines[0].slice(-MAX_CLIENT_CHARS);
        }
        terminal.outputSeq = event.seq;
        return;
      }
    }
  }

  private applyStatusToSnapshot(event: TerminalStatusEvent): void {
    for (const project of this.snapshot.projects) {
      if (project.id !== event.projectId) continue;
      for (const terminal of project.terminals) {
        if (terminal.id !== event.terminalId) continue;
        terminal.status = event.status;
        if (event.shell !== undefined) terminal.shell = event.shell;
        if (event.cwd !== undefined) terminal.cwd = event.cwd;
        terminal.shellIntegrationActive = event.shellIntegrationActive;
        if (event.lastCommand !== undefined) terminal.lastCommand = event.lastCommand;
        if (event.lastExitCode !== undefined) {
          terminal.lastExitCode = event.lastExitCode;
        } else if (event.status === 'running') {
          terminal.lastExitCode = undefined;
        }
        return;
      }
    }
  }
}
