import type {
  TerminalOutputEvent,
  TerminalOutputMeta,
  TerminalOutputState,
} from './remoteTypes.js';

export const MAX_OUTPUT_LINES = 500;
export const MAX_OUTPUT_CHARS = 200_000;
const MAX_PENDING_OPS_PER_TERMINAL = 5_000;

export type TerminalOutputListener = (event: TerminalOutputEvent) => void;

interface SessionBuffer {
  sessionId: string;
  projectId: string;
  seq: number;
  lines: string[];
  charCount: number;
  hasOpenLine: boolean;
  pendingCr: boolean;
  cwd?: string;
  lastCommand?: string;
  lastExitCode?: number;
  startedAt?: string;
  endedAt?: string;
}

type PendingOperation =
  | { kind: 'start'; meta?: { command?: string; cwd?: string; timestamp?: string } }
  | { kind: 'output'; rawText: string; meta?: TerminalOutputMeta }
  | { kind: 'end'; exitCode?: number; timestamp?: string };

/**
 * Strips ANSI/VT escape sequences and non-printable C0 control characters
 * while preserving `\n`, `\r`, and `\t`.
 */
export function sanitizeTerminalOutput(rawText: string): string {
  if (!rawText) return '';
  return rawText
    // OSC: ESC ] ... (BEL or ST)
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    // DCS / SOS / PM / APC: ESC [PX^_] ... ST
    .replace(/\x1b[PX^_][^\x1b]*\x1b\\/g, '')
    // CSI: ESC [ ... final byte (and 8-bit CSI 0x9b)
    .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g, '')
    // nF ESC sequences (e.g. ESC ( B)
    .replace(/\x1b[ -/]+[@-~]/g, '')
    // 2-byte ESC sequences
    .replace(/\x1b[@-~]/g, '')
    // Any lone ESC byte
    .replace(/\x1b/g, '')
    // C0 control chars except \t (0x09), \n (0x0a), \r (0x0d), plus DEL (0x7f)
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
}

export function truncateLineTail(line: string, maxChars: number = MAX_OUTPUT_CHARS): string {
  if (line.length <= maxChars) return line;
  let start = line.length - maxChars;
  const firstCode = line.charCodeAt(start);
  if (firstCode >= 0xdc00 && firstCode <= 0xdfff) {
    start += 1;
  }
  return line.slice(start);
}

/**
 * Tracks bounded, ANSI-sanitized output lines per terminal session (`sessionId`).
 *
 * Uses zero `vscode` imports so it can run both in the extension host and in
 * standalone Node unit tests. Supports opaque terminal-keyed pre-bind buffering
 * (`WeakMap<object, ...>`) to eliminate startup races while `ProjectTerminals.track()`
 * resolves a terminal's `sessionId`.
 */
export class TerminalOutputTracker {
  private readonly sessions = new Map<string, SessionBuffer>();
  private readonly listeners = new Set<TerminalOutputListener>();
  private readonly pendingByTerminal = new WeakMap<object, PendingOperation[]>();
  private readonly boundTerminals = new WeakMap<object, { sessionId: string; projectId: string }>();

  onOutput(listener: TerminalOutputListener): { dispose(): void } {
    this.listeners.add(listener);
    return {
      dispose: () => {
        this.listeners.delete(listener);
      },
    };
  }

  markCommandStart(
    sessionId: string,
    projectId: string,
    meta: { command?: string; cwd?: string; timestamp?: string } = {}
  ): void {
    const session = this.getOrCreateSession(sessionId, projectId);
    session.hasOpenLine = false;
    session.pendingCr = false;
    if (meta.command !== undefined) session.lastCommand = meta.command;
    if (meta.cwd !== undefined) session.cwd = meta.cwd;
    session.startedAt = meta.timestamp ?? new Date().toISOString();
    session.endedAt = undefined;
    session.lastExitCode = undefined;
  }

  markCommandEnd(
    sessionId: string,
    projectId: string,
    exitCode?: number,
    timestamp?: string
  ): void {
    const session = this.getOrCreateSession(sessionId, projectId);
    session.hasOpenLine = false;
    session.pendingCr = false;
    if (exitCode !== undefined) session.lastExitCode = exitCode;
    session.endedAt = timestamp ?? new Date().toISOString();
  }

  appendOutput(
    sessionId: string,
    projectId: string,
    rawText: string,
    meta?: TerminalOutputMeta
  ): TerminalOutputEvent | undefined {
    const session = this.getOrCreateSession(sessionId, projectId);
    if (meta?.cwd !== undefined) session.cwd = meta.cwd;
    if (meta?.command !== undefined) session.lastCommand = meta.command;

    let cleaned = sanitizeTerminalOutput(rawText);
    if (!cleaned) return undefined;

    if (session.pendingCr) {
      cleaned = '\r' + cleaned;
      session.pendingCr = false;
    }

    cleaned = cleaned.replaceAll('\r\n', '\n');

    let trailingCr = false;
    while (cleaned.endsWith('\r')) {
      cleaned = cleaned.slice(0, -1);
      trailingCr = true;
    }

    if (!cleaned) {
      if (trailingCr) session.pendingCr = true;
      return undefined;
    }

    const hadOpenLineAtStart = session.hasOpenLine && session.lines.length > 0;
    const segments = cleaned.split('\n');
    const eventLines: string[] = [];
    let replacedFirstLine = false;
    let mutated = false;

    const applySegment = (segment: string, terminatedByNewline: boolean): void => {
      if (!terminatedByNewline && segment.length === 0) {
        return;
      }

      const hasCarriageReturn = segment.includes('\r');
      const segmentText = hasCarriageReturn
        ? segment.slice(segment.lastIndexOf('\r') + 1)
        : segment;

      if (session.hasOpenLine && session.lines.length > 0) {
        const lastIdx = session.lines.length - 1;
        const prev = session.lines[lastIdx];
        const next = hasCarriageReturn ? segmentText : prev + segmentText;
        if (next !== prev) {
          session.charCount += next.length - prev.length;
          session.lines[lastIdx] = next;
          mutated = true;
        }
        if (eventLines.length === 0) {
          replacedFirstLine = hadOpenLineAtStart && next !== prev;
          if (next !== prev) {
            eventLines.push(next);
          }
        } else {
          eventLines[eventLines.length - 1] = next;
        }
      } else {
        session.lines.push(segmentText);
        session.charCount += segmentText.length;
        mutated = true;
        eventLines.push(segmentText);
      }

      session.hasOpenLine = !terminatedByNewline;
    };

    for (let i = 0; i < segments.length - 1; i++) {
      applySegment(segments[i], true);
    }
    applySegment(segments[segments.length - 1], false);

    if (trailingCr) {
      session.pendingCr = true;
    }

    this.enforceRetention(session);

    if (!mutated || eventLines.length === 0) {
      return undefined;
    }

    const survivingEventCount = Math.min(eventLines.length, session.lines.length);
    const finalEventLines = session.lines.slice(-survivingEventCount);
    const replacedLastLine = replacedFirstLine && survivingEventCount === eventLines.length;

    session.seq += 1;
    const event: TerminalOutputEvent = {
      projectId: session.projectId,
      terminalId: session.sessionId,
      seq: session.seq,
      lines: finalEventLines,
      replacedLastLine,
      timestamp: meta?.timestamp ?? new Date().toISOString(),
    };

    for (const listener of this.listeners) {
      listener(event);
    }

    return event;
  }

  getOutput(sessionId: string): TerminalOutputState | undefined {
    const session = this.sessions.get(sessionId);
    if (!session) return undefined;
    return {
      sessionId: session.sessionId,
      projectId: session.projectId,
      seq: session.seq,
      lines: [...session.lines],
      charCount: session.charCount,
      cwd: session.cwd,
      lastCommand: session.lastCommand,
      lastExitCode: session.lastExitCode,
      startedAt: session.startedAt,
      endedAt: session.endedAt,
    };
  }

  deleteSession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  bufferPendingOutput(terminalKey: object, rawText: string, meta?: TerminalOutputMeta): void {
    const bound = this.boundTerminals.get(terminalKey);
    if (bound) {
      this.appendOutput(bound.sessionId, bound.projectId, rawText, meta);
      return;
    }
    this.enqueuePending(terminalKey, { kind: 'output', rawText, meta });
  }

  bufferPendingCommandStart(
    terminalKey: object,
    meta?: { command?: string; cwd?: string; timestamp?: string }
  ): void {
    const bound = this.boundTerminals.get(terminalKey);
    if (bound) {
      this.markCommandStart(bound.sessionId, bound.projectId, meta);
      return;
    }
    this.enqueuePending(terminalKey, { kind: 'start', meta });
  }

  bufferPendingCommandEnd(terminalKey: object, exitCode?: number, timestamp?: string): void {
    const bound = this.boundTerminals.get(terminalKey);
    if (bound) {
      this.markCommandEnd(bound.sessionId, bound.projectId, exitCode, timestamp);
      return;
    }
    this.enqueuePending(terminalKey, { kind: 'end', exitCode, timestamp });
  }

  bindTerminalSession(terminalKey: object, sessionId: string, projectId: string): void {
    this.boundTerminals.set(terminalKey, { sessionId, projectId });
    this.flushPendingTerminal(terminalKey, sessionId, projectId);
  }

  flushPendingTerminal(terminalKey: object, sessionId: string, projectId: string): void {
    const pending = this.pendingByTerminal.get(terminalKey);
    if (!pending || pending.length === 0) return;
    this.pendingByTerminal.delete(terminalKey);
    for (const op of pending) {
      if (op.kind === 'start') {
        this.markCommandStart(sessionId, projectId, op.meta);
      } else if (op.kind === 'output') {
        this.appendOutput(sessionId, projectId, op.rawText, op.meta);
      } else {
        this.markCommandEnd(sessionId, projectId, op.exitCode, op.timestamp);
      }
    }
  }

  clearPendingTerminal(terminalKey: object): void {
    this.pendingByTerminal.delete(terminalKey);
    this.boundTerminals.delete(terminalKey);
  }

  private enqueuePending(terminalKey: object, op: PendingOperation): void {
    let queue = this.pendingByTerminal.get(terminalKey);
    if (!queue) {
      queue = [];
      this.pendingByTerminal.set(terminalKey, queue);
    }
    if (queue.length >= MAX_PENDING_OPS_PER_TERMINAL) {
      queue.shift();
    }
    queue.push(op);
  }

  private getOrCreateSession(sessionId: string, projectId: string): SessionBuffer {
    let session = this.sessions.get(sessionId);
    if (!session) {
      session = {
        sessionId,
        projectId,
        seq: 0,
        lines: [],
        charCount: 0,
        hasOpenLine: false,
        pendingCr: false,
      };
      this.sessions.set(sessionId, session);
    } else if (session.projectId !== projectId) {
      session.projectId = projectId;
    }
    return session;
  }

  private enforceRetention(session: SessionBuffer): void {
    while (
      session.lines.length > MAX_OUTPUT_LINES ||
      (session.lines.length > 1 && session.charCount > MAX_OUTPUT_CHARS)
    ) {
      const removed = session.lines.shift();
      if (removed !== undefined) {
        session.charCount -= removed.length;
      }
    }

    if (session.lines.length === 1 && session.lines[0].length > MAX_OUTPUT_CHARS) {
      session.lines[0] = truncateLineTail(session.lines[0], MAX_OUTPUT_CHARS);
      session.charCount = session.lines[0].length;
    }
  }
}
