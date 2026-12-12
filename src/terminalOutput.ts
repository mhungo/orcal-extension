import type {
  TerminalOutputEvent,
  TerminalOutputMeta,
  TerminalOutputState,
} from './remoteTypes.js';

export const MAX_OUTPUT_LINES = 500;
export const MAX_OUTPUT_CHARS = 200_000;
const MAX_PENDING_OPS_PER_TERMINAL = 5_000;
const VT_COLS = 120;
const VT_ROWS = 40;

const TUI_SEQUENCE_RE = /(?:\x1b\[|\x9b)(?:\?(?:1049|1047|47)[hl]|\d*;\d*[Hf]|[1-9]\d*[AB]|2J)/;

/**
 * Lightweight 2D VT100/ANSI screen emulator used when full-screen TUI agents
 * (`agy`, `claude`, `codex`) emit alternate-screen or 2D cursor-positioning escapes.
 */
export class VirtualTerminalScreen {
  private readonly cols: number;
  private readonly rows: number;
  private grid: string[][];
  private row = 0;
  private col = 0;
  private escBuf = '';

  constructor(cols = VT_COLS, rows = VT_ROWS) {
    this.cols = cols;
    this.rows = rows;
    this.grid = Array.from({ length: rows }, () => Array(cols).fill(' '));
  }

  clear(): void {
    for (let r = 0; r < this.rows; r++) {
      this.grid[r].fill(' ');
    }
    this.row = 0;
    this.col = 0;
  }

  write(chunk: string): void {
    const data = this.escBuf + chunk;
    this.escBuf = '';
    let i = 0;
    while (i < data.length) {
      const ch = data[i];
      if (ch === '\x1b') {
        if (i + 1 >= data.length) {
          this.escBuf = data.slice(i);
          return;
        }
        const next = data[i + 1];
        if (next === '[') {
          let j = i + 2;
          while (j < data.length && (data.charCodeAt(j) < 0x40 || data.charCodeAt(j) > 0x7e)) {
            j++;
          }
          if (j >= data.length) {
            if (data.length - i < 64) this.escBuf = data.slice(i);
            return;
          }
          this.handleCsi(data.slice(i + 2, j), data[j]);
          i = j + 1;
          continue;
        }
        if (next === ']') {
          // OSC: terminate on BEL or ST (ESC \)
          let j = i + 2;
          while (j < data.length && data[j] !== '\x07' && !(data[j] === '\x1b' && data[j + 1] === '\\')) {
            j++;
          }
          if (j >= data.length) {
            if (data.length - i < 256) this.escBuf = data.slice(i);
            return;
          }
          i = data[j] === '\x07' ? j + 1 : j + 2;
          continue;
        }
        if (next === 'P' || next === 'X' || next === '^' || next === '_') {
          const st = data.indexOf('\x1b\\', i + 2);
          if (st === -1) return;
          i = st + 2;
          continue;
        }
        // 2-byte or nF escape (e.g. ESC ( B)
        i += next >= ' ' && next <= '/' ? 3 : 2;
        continue;
      }

      if (ch === '\r') {
        this.col = 0;
      } else if (ch === '\n') {
        this.lineFeed();
      } else if (ch === '\x08') {
        if (this.col > 0) this.col--;
      } else if (ch === '\t') {
        const nextStop = Math.min(this.cols - 1, (Math.floor(this.col / 8) + 1) * 8);
        this.col = nextStop;
      } else if (ch.charCodeAt(0) >= 0x20 && ch.charCodeAt(0) !== 0x7f) {
        if (this.col >= this.cols) {
          this.col = 0;
          this.lineFeed();
        }
        this.grid[this.row][this.col] = ch;
        this.col++;
      }
      i++;
    }
  }

  getLines(): string[] {
    const lines = this.grid.map((cells) => cells.join('').replace(/\s+$/, ''));
    let lastNonEmpty = lines.length - 1;
    while (lastNonEmpty >= 0 && lines[lastNonEmpty] === '') {
      lastNonEmpty--;
    }
    if (lastNonEmpty < 0) return [];
    let firstNonEmpty = 0;
    while (firstNonEmpty < lastNonEmpty && lines[firstNonEmpty] === '') {
      firstNonEmpty++;
    }
    return lines.slice(firstNonEmpty, lastNonEmpty + 1);
  }

  private lineFeed(): void {
    if (this.row + 1 < this.rows) {
      this.row++;
    } else {
      this.grid.shift();
      this.grid.push(Array(this.cols).fill(' '));
    }
  }

  private handleCsi(paramsRaw: string, finalByte: string): void {
    if (paramsRaw.startsWith('?')) {
      const code = paramsRaw.slice(1);
      if ((code === '1049' || code === '1047' || code === '47') && (finalByte === 'h' || finalByte === 'l')) {
        this.clear();
      }
      return;
    }
    const nums = paramsRaw
      .split(';')
      .map((p) => (p === '' ? 0 : Number.parseInt(p, 10) || 0));
    const n1 = nums[0] || 1;
    const n2 = nums[1] || 1;

    switch (finalByte) {
      case 'H':
      case 'f':
        this.row = Math.max(0, Math.min(this.rows - 1, n1 - 1));
        this.col = Math.max(0, Math.min(this.cols - 1, n2 - 1));
        break;
      case 'A':
        this.row = Math.max(0, this.row - n1);
        break;
      case 'B':
        this.row = Math.min(this.rows - 1, this.row + n1);
        break;
      case 'C':
        this.col = Math.min(this.cols - 1, this.col + n1);
        break;
      case 'D':
        this.col = Math.max(0, this.col - n1);
        break;
      case 'E':
        this.row = Math.min(this.rows - 1, this.row + n1);
        this.col = 0;
        break;
      case 'F':
        this.row = Math.max(0, this.row - n1);
        this.col = 0;
        break;
      case 'G':
        this.col = Math.max(0, Math.min(this.cols - 1, n1 - 1));
        break;
      case 'J': {
        const mode = nums[0] || 0;
        if (mode === 2 || mode === 3) {
          this.clear();
        } else if (mode === 0) {
          for (let c = this.col; c < this.cols; c++) this.grid[this.row][c] = ' ';
          for (let r = this.row + 1; r < this.rows; r++) this.grid[r].fill(' ');
        } else if (mode === 1) {
          for (let r = 0; r < this.row; r++) this.grid[r].fill(' ');
          for (let c = 0; c <= this.col; c++) this.grid[this.row][c] = ' ';
        }
        break;
      }
      case 'K': {
        const mode = nums[0] || 0;
        if (mode === 0) {
          for (let c = this.col; c < this.cols; c++) this.grid[this.row][c] = ' ';
        } else if (mode === 1) {
          for (let c = 0; c <= this.col; c++) this.grid[this.row][c] = ' ';
        } else if (mode === 2) {
          this.grid[this.row].fill(' ');
        }
        break;
      }
      default:
        break;
    }
  }
}

export type TerminalOutputListener = (event: TerminalOutputEvent) => void;

interface SessionBuffer {
  sessionId: string;
  projectId: string;
  seq: number;
  lines: string[];
  charCount: number;
  hasOpenLine: boolean;
  pendingCr: boolean;
  screen?: VirtualTerminalScreen;
  cwd?: string;
  lastCommand?: string;
  lastExitCode?: number;
  startedAt?: string;
  endedAt?: string;
  lastOutputAt?: number;
}

type PendingOperation =
  | { kind: 'start'; meta?: { command?: string; cwd?: string; timestamp?: string } }
  | { kind: 'output'; rawText: string; meta?: TerminalOutputMeta }
  | { kind: 'end'; exitCode?: number; timestamp?: string };

/**
 * Strips ANSI/VT escape sequences and non-printable C0 control characters
 * while preserving readable spacing (`\t`, cursor-forward CSI `C`, cursor
 * row moves, and `\x08` backspace semantics) for clean mobile rendering.
 */
export function sanitizeTerminalOutput(rawText: string): string {
  if (!rawText) return '';
  let text = rawText
    // OSC: ESC ] ... (BEL or ST)
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    // DCS / SOS / PM / APC: ESC [PX^_] ... ST
    .replace(/\x1b[PX^_][^\x1b]*\x1b\\/g, '')
    // CSI cursor forward (ESC [ n C): preserve readable spacing used by TUIs (Claude/Codex/Agy)
    .replace(/(?:\x1b\[|\x9b)(\d*)C/g, (_match, countStr: string) => {
      const n = countStr ? Math.min(8, Math.max(1, Number(countStr))) : 1;
      return ' '.repeat(n);
    })
    // CSI cursor next line (ESC [ n E): emit newline so TUI rows don't glue together
    .replace(/(?:\x1b\[|\x9b)\d*E/g, '\n')
    // CSI erase entire line (ESC [ 2 K) or erase from cursor to start (ESC [ 1 K): treat as CR overwrite
    .replace(/(?:\x1b\[|\x9b)[12]K/g, '\r')
    // All remaining CSI sequences: ESC [ ... final byte (and 8-bit CSI 0x9b)
    .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g, '')
    // nF ESC sequences (e.g. ESC ( B)
    .replace(/\x1b[ -/]+[@-~]/g, '')
    // 2-byte ESC sequences
    .replace(/\x1b[@-~]/g, '')
    // Any lone ESC byte
    .replace(/\x1b/g, '')
    // C0 control chars except \t (0x09), \n (0x0a), \r (0x0d), plus DEL (0x7f)
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');

  return text;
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
    session.screen = undefined;
    if (meta.command !== undefined) session.lastCommand = meta.command;
    if (meta.cwd !== undefined) session.cwd = meta.cwd;
    session.startedAt = meta.timestamp ?? new Date().toISOString();
    session.endedAt = undefined;
    session.lastExitCode = undefined;
    session.lastOutputAt = Date.now();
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
    session.screen = undefined;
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

    // Engage 2D VT100 screen mode automatically for full-screen TUIs (agy, claude, codex)
    if (!session.screen && TUI_SEQUENCE_RE.test(rawText)) {
      session.screen = new VirtualTerminalScreen();
    }
    if (session.screen) {
      session.screen.write(rawText);
      const nextLines = session.screen.getLines();
      if (nextLines.length === 0) {
        return undefined;
      }
      const same =
        nextLines.length === session.lines.length &&
        nextLines.every((line, idx) => line === session.lines[idx]);
      if (same) {
        return undefined;
      }
      session.lines = nextLines;
      session.charCount = nextLines.reduce((sum, l) => sum + l.length, 0);
      this.enforceRetention(session);
      session.seq += 1;
      session.lastOutputAt = Date.now();
      const event: TerminalOutputEvent = {
        projectId: session.projectId,
        terminalId: session.sessionId,
        seq: session.seq,
        lines: [...session.lines],
        replacedLastLine: false,
        replaceAll: true,
        timestamp: meta?.timestamp ?? new Date().toISOString(),
      };
      for (const listener of this.listeners) {
        listener(event);
      }
      return event;
    }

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
    session.lastOutputAt = Date.now();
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

  /**
   * Replaces a session's output buffer with clean fallback lines (e.g. live
   * transcript tailing for `agy`/`codex`/`claude` or `tmux capture-pane`),
   * emitting an SSE `replaceAll` update only if content actually changed.
   */
  replaceLines(
    sessionId: string,
    projectId: string,
    nextLines: readonly string[],
    meta?: TerminalOutputMeta
  ): TerminalOutputEvent | undefined {
    const cleanLines = nextLines.slice(-MAX_OUTPUT_LINES);
    if (cleanLines.length === 0) return undefined;
    const session = this.getOrCreateSession(sessionId, projectId);
    if (meta?.cwd !== undefined) session.cwd = meta.cwd;
    if (meta?.command !== undefined) session.lastCommand = meta.command;
    const same =
      cleanLines.length === session.lines.length &&
      cleanLines.every((line, idx) => line === session.lines[idx]);
    if (same) return undefined;

    session.lines = [...cleanLines];
    session.charCount = session.lines.reduce((sum, l) => sum + l.length, 0);
    session.hasOpenLine = false;
    session.pendingCr = false;
    this.enforceRetention(session);
    session.seq += 1;
    session.lastOutputAt = Date.now();
    const event: TerminalOutputEvent = {
      projectId: session.projectId,
      terminalId: session.sessionId,
      seq: session.seq,
      lines: [...session.lines],
      replacedLastLine: false,
      replaceAll: true,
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
      lastOutputAt: session.lastOutputAt,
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
