export type AgentActivityState = 'idle' | 'working' | 'needs_input' | 'done';

export interface AgentStateSnapshot {
  state: AgentActivityState;
  reason?: string;
  updatedAt: number;
}

export interface ClassifyAgentStateInput {
  hasAgent: boolean;
  agentRunning: boolean;
  commandRunning: boolean;
  outputLines: readonly string[];
  lastOutputAt?: number;
  lastExitCode?: number;
  now?: number;
}

interface InputPromptRule {
  pattern: RegExp;
  reason: string;
}

const INPUT_PROMPT_RULES: readonly InputPromptRule[] = [
  { pattern: /\(\s*[yY]\s*\/\s*[nN]\s*\)|\[\s*[yY]\s*\/\s*[nN]\s*\]/, reason: 'Confirmation prompt (y/n)' },
  { pattern: /\b(?:allow|approve|permit)\s+(?:once|always|this|tool|command|edit)\b/i, reason: 'Waiting for permission approval' },
  { pattern: /\bdo you want to (?:proceed|continue|run|allow|apply|create|edit|overwrite|delete)\b/i, reason: 'Waiting for confirmation' },
  { pattern: /\b(?:press|hit)\s+enter\s+to\s+(?:continue|confirm|proceed|resume)\b/i, reason: 'Waiting for Enter' },
  { pattern: /\bwaiting for (?:user |your )?(?:input|response|approval|confirmation)\b/i, reason: 'Waiting for input' },
  { pattern: /\b(?:choose|select)\s+(?:an option|a choice|one|1[-–]\d)\b/i, reason: 'Waiting for selection' },
  { pattern: /^\s*[❯>›]\s*(?:1\.?\s*)?(?:Yes|Allow|Approve|Continue|Confirm)\b/i, reason: 'Interactive approval menu' },
  { pattern: /^\s*\?\s+.+\S\s*$/, reason: 'Interactive question prompt' },
  { pattern: /\b(?:continue|proceed|overwrite|confirm)\?\s*$/i, reason: 'Confirmation prompt' },
];

const IDLE_PROMPT_PATTERNS: readonly RegExp[] = [
  /^\s*[❯>›]\s*$/,
  /^\s*[❯>›]\s+Try\s+"/i,
  /^\s*Type a message\b/i,
  /^\s*Ask anything\b/i,
  /^\s*>\s*\[\s*\]\s*$/,
];

const NEEDS_INPUT_SETTLE_MS = 1200;
const WORKING_RECENT_OUTPUT_MS = 4500;
const IDLE_DONE_SETTLE_MS = 3500;

/**
 * Extracts up to `maxLines` non-empty trailing lines for state classification.
 */
function recentNonEmptyLines(lines: readonly string[], maxLines = 8): string[] {
  const result: string[] = [];
  for (let i = lines.length - 1; i >= 0 && result.length < maxLines; i--) {
    const trimmed = lines[i]?.trim();
    if (trimmed) {
      result.unshift(trimmed);
    }
  }
  return result;
}

/**
 * Classifies an AI coding agent terminal into `'working'`, `'needs_input'`,
 * `'done'`, or `'idle'` using recent terminal output and timing signals.
 *
 * Pure TypeScript with zero `vscode` imports.
 */
export function classifyAgentActivity(input: ClassifyAgentStateInput): AgentStateSnapshot {
  const now = input.now ?? Date.now();
  const tail = recentNonEmptyLines(input.outputLines, 8);
  const lastOutputAge = input.lastOutputAt !== undefined ? Math.max(0, now - input.lastOutputAt) : Number.POSITIVE_INFINITY;

  // Check if recent settled output contains an interactive approval / input prompt
  if (tail.length > 0 && (input.hasAgent || input.commandRunning)) {
    const checkLines = tail.slice(-5);
    for (let i = checkLines.length - 1; i >= 0; i--) {
      const line = checkLines[i];
      for (const rule of INPUT_PROMPT_RULES) {
        if (rule.pattern.test(line)) {
          if (lastOutputAge >= NEEDS_INPUT_SETTLE_MS || !input.commandRunning) {
            return { state: 'needs_input', reason: rule.reason, updatedAt: now };
          }
          return { state: 'working', reason: 'Rendering prompt', updatedAt: now };
        }
      }
    }
  }

  // If the command or agent exited cleanly after producing output
  if (!input.commandRunning && !input.agentRunning) {
    if (input.hasAgent && (typeof input.lastExitCode === 'number' || tail.length > 0)) {
      return {
        state: 'done',
        reason: typeof input.lastExitCode === 'number'
          ? (input.lastExitCode === 0 ? 'Finished' : `Exited (${input.lastExitCode})`)
          : 'Session ready',
        updatedAt: now,
      };
    }
    return { state: 'idle', updatedAt: now };
  }

  // Interactive agent TUI is still running: distinguish active streaming vs waiting at prompt
  if (input.agentRunning || input.commandRunning) {
    if (lastOutputAge < WORKING_RECENT_OUTPUT_MS) {
      return { state: 'working', reason: 'Active output', updatedAt: now };
    }
    const lastLine = tail[tail.length - 1] ?? '';
    const secondLast = tail[tail.length - 2] ?? '';
    if (
      input.hasAgent &&
      lastOutputAge >= IDLE_DONE_SETTLE_MS &&
      (IDLE_PROMPT_PATTERNS.some((re) => re.test(lastLine)) ||
        IDLE_PROMPT_PATTERNS.some((re) => re.test(secondLast)))
    ) {
      return { state: 'done', reason: 'Ready for next prompt', updatedAt: now };
    }
    return { state: 'working', updatedAt: now };
  }

  return { state: 'idle', updatedAt: now };
}

export type AgentAlertMode = 'needsInput' | 'all' | 'off';

/**
 * Determines whether a state transition should trigger a user notification
 * while preventing duplicate alert spam.
 */
export function shouldNotifyAgentTransition(
  prevState: AgentActivityState | undefined,
  nextState: AgentActivityState,
  mode: AgentAlertMode,
  lastNotifiedAt: number | undefined,
  now = Date.now(),
  cooldownMs = 15_000
): boolean {
  if (mode === 'off') return false;
  if (prevState === nextState) return false;
  if (lastNotifiedAt !== undefined && now - lastNotifiedAt < cooldownMs) return false;

  if (nextState === 'needs_input') {
    return true;
  }
  if (mode === 'all' && nextState === 'done' && (prevState === 'working' || prevState === 'needs_input')) {
    return true;
  }
  return false;
}
