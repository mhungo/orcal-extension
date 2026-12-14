// `omp` keeps its session file open for as long as it runs, so the conversation id of a running
// agent can be read from the process itself, without installing a hook.
import { execFile } from 'node:child_process';
import * as path from 'node:path';
import type { ProcessEntry } from './agentSessions';

const sessionFile = /\/\.omp\/(?:profiles\/[^/]+\/)?agent\/sessions\/[^/]+\/[^/]+_([0-9a-f]{8}-[0-9a-f-]{27})\.jsonl$/;

/** Reads `lsof -Fn` output. Helper logs sit one folder deeper and do not match. */
export function parseOmpSessionId(lsofOutput: string): string | undefined {
  for (const line of lsofOutput.split('\n')) {
    const match = line.startsWith('n') ? sessionFile.exec(line.slice(1)) : null;
    if (match) return match[1];
  }
}

export function findOmpPids(terminalPid: number, processes: readonly ProcessEntry[]): number[] {
  const parents = new Map(processes.map(({ pid, ppid }) => [pid, ppid]));
  const inTerminal = (pid: number) => {
    for (let current: number | undefined = pid, depth = 0; current && depth < 20; current = parents.get(current), depth++) {
      if (current === terminalPid) return true;
    }
    return false;
  };
  return processes
    .filter(({ args }) => {
      const [binary, first] = args.split(/\s+/);
      return path.basename(binary) === 'omp' && !first?.startsWith('__');
    })
    .map(({ pid }) => pid)
    .filter(inTerminal);
}

const openFiles = (pid: number) => new Promise<string>((resolve) => {
  const lsof = process.platform === 'darwin' ? '/usr/sbin/lsof' : 'lsof';
  execFile(lsof, ['-a', '-p', String(pid), '-Fn'], { encoding: 'utf8', timeout: 3000, maxBuffer: 1024 * 1024 },
    (_error, stdout) => resolve(stdout ?? ''));
});

export async function readOmpSessionId(terminalPid: number, processes: readonly ProcessEntry[]): Promise<string | undefined> {
  for (const pid of findOmpPids(terminalPid, processes)) {
    const id = parseOmpSessionId(await openFiles(pid));
    if (id) return id;
  }
}
