import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

export interface GitWorktreeEntry {
  path: string;
  head: string;
  branch?: string;
  bare: boolean;
  detached: boolean;
  locked: boolean;
  prunable: boolean;
  isMain: boolean;
}

export interface CreateWorktreeOptions {
  repoPath: string;
  branchName: string;
  baseRef?: string;
  worktreeRoot?: string;
  copyFiles?: readonly string[];
}

export interface CreateWorktreeResult {
  worktreePath: string;
  branch: string;
  copiedFiles: string[];
  setupScript?: string;
}

function runGit(cwd: string, args: string[], timeoutMs = 15_000): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      { cwd, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, timeout: timeoutMs },
      (err, stdout, stderr) => {
        if (err) {
          const msg = (stderr || stdout || err.message || 'git command failed').trim();
          reject(new Error(msg));
          return;
        }
        resolve({ stdout: stdout ?? '', stderr: stderr ?? '' });
      }
    );
  });
}

/**
 * Sanitizes a Git branch or task name into a safe directory slug.
 */
export function sanitizeWorktreeSlug(branchName: string): string {
  const cleaned = branchName
    .trim()
    .replace(/^refs\/heads\//, '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/\.+/g, '.');
  return cleaned.slice(0, 64) || 'task';
}

/**
 * Parses `git worktree list --porcelain` output into structured entries.
 */
export function parseWorktreePorcelain(output: string): GitWorktreeEntry[] {
  if (!output || !output.trim()) return [];
  const entries: GitWorktreeEntry[] = [];
  const blocks = output.trim().split(/\r?\n\r?\n+/);

  for (let i = 0; i < blocks.length; i++) {
    const lines = blocks[i].split(/\r?\n/);
    let wtPath = '';
    let head = '';
    let branch: string | undefined;
    let bare = false;
    let detached = false;
    let locked = false;
    let prunable = false;

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (line.startsWith('worktree ')) {
        wtPath = line.slice('worktree '.length).trim();
      } else if (line.startsWith('HEAD ')) {
        head = line.slice('HEAD '.length).trim();
      } else if (line.startsWith('branch ')) {
        const ref = line.slice('branch '.length).trim();
        branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
      } else if (line === 'bare') {
        bare = true;
      } else if (line === 'detached') {
        detached = true;
      } else if (line === 'locked' || line.startsWith('locked ')) {
        locked = true;
      } else if (line === 'prunable' || line.startsWith('prunable ')) {
        prunable = true;
      }
    }

    if (wtPath) {
      entries.push({
        path: wtPath,
        head,
        branch,
        bare,
        detached,
        locked,
        prunable,
        isMain: i === 0,
      });
    }
  }
  return entries;
}

export async function listGitWorktrees(repoPath: string): Promise<GitWorktreeEntry[]> {
  try {
    const { stdout } = await runGit(repoPath, ['worktree', 'list', '--porcelain']);
    return parseWorktreePorcelain(stdout);
  } catch {
    return [];
  }
}

export async function getGitTopLevel(folderPath: string): Promise<string | undefined> {
  try {
    const { stdout } = await runGit(folderPath, ['rev-parse', '--show-toplevel']);
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

async function branchExistsLocally(repoPath: string, branchName: string): Promise<boolean> {
  try {
    await runGit(repoPath, ['show-ref', '--verify', '--quiet', `refs/heads/${branchName}`]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves the target directory for a new worktree cleanly outside the main repo.
 */
export function resolveWorktreeTargetDir(
  repoTopLevel: string,
  branchName: string,
  configuredRoot?: string
): string {
  const repoBase = path.basename(repoTopLevel);
  const slug = sanitizeWorktreeSlug(branchName);
  const baseDir = configuredRoot && configuredRoot.trim()
    ? path.resolve(repoTopLevel, configuredRoot.trim())
    : path.join(path.dirname(repoTopLevel), `${repoBase}-worktrees`);
  return path.join(baseDir, slug);
}

/**
 * Detects a repository-local setup script (`.orcal/setup.sh`, `scripts/worktree-setup.sh`, etc.)
 * or returns the configured setup script command.
 */
export function resolveWorktreeSetupCommand(
  worktreePath: string,
  configuredCommand?: string
): string | undefined {
  if (configuredCommand && configuredCommand.trim()) {
    return configuredCommand.trim();
  }
  const candidates = [
    path.join(worktreePath, '.orcal', 'setup.sh'),
    path.join(worktreePath, '.orca', 'setup.sh'),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return `sh ${JSON.stringify(candidate)}`;
      }
    } catch {
      // Ignore unreadable candidate
    }
  }
  return undefined;
}

/**
 * Creates a parallel Git worktree, copies configured untracked files (e.g. `.env`),
 * and resolves any worktree setup script.
 */
export async function createGitWorktree(
  options: CreateWorktreeOptions,
  configuredSetupScript?: string
): Promise<CreateWorktreeResult> {
  const topLevel = await getGitTopLevel(options.repoPath);
  if (!topLevel) {
    throw new Error('This folder is not a Git repository.');
  }

  const branchName = options.branchName.trim();
  if (!branchName || /[\s~^:?*\[\\]/.test(branchName) || branchName.startsWith('-')) {
    throw new Error('Enter a valid Git branch name (no spaces or special characters).');
  }

  const targetDir = resolveWorktreeTargetDir(topLevel, branchName, options.worktreeRoot);
  if (fs.existsSync(targetDir)) {
    throw new Error(`Worktree directory already exists: ${targetDir}`);
  }
  fs.mkdirSync(path.dirname(targetDir), { recursive: true });

  const exists = await branchExistsLocally(topLevel, branchName);
  const args = exists
    ? ['worktree', 'add', targetDir, branchName]
    : ['worktree', 'add', '-b', branchName, targetDir, ...(options.baseRef?.trim() ? [options.baseRef.trim()] : [])];

  await runGit(topLevel, args, 30_000);

  const copiedFiles: string[] = [];
  const copyList = options.copyFiles ?? ['.env', '.env.local'];
  for (const rel of copyList) {
    const cleanRel = rel.trim();
    if (!cleanRel || cleanRel.includes('..') || path.isAbsolute(cleanRel)) continue;
    const src = path.join(topLevel, cleanRel);
    const dst = path.join(targetDir, cleanRel);
    try {
      if (fs.existsSync(src) && fs.statSync(src).isFile() && !fs.existsSync(dst)) {
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(src, dst);
        copiedFiles.push(cleanRel);
      }
    } catch {
      // Ignore optional file copy failures
    }
  }

  const setupScript = resolveWorktreeSetupCommand(targetDir, configuredSetupScript);
  return {
    worktreePath: targetDir,
    branch: branchName,
    copiedFiles,
    setupScript,
  };
}

export async function removeGitWorktree(
  repoPath: string,
  worktreePath: string,
  force = false
): Promise<void> {
  const args = force
    ? ['worktree', 'remove', '--force', worktreePath]
    : ['worktree', 'remove', worktreePath];
  await runGit(repoPath, args, 20_000);
}
