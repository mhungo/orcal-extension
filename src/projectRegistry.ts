/**
 * Pure project registry and isolation-mode helpers.
 *
 * Zero runtime `vscode` imports so these helpers can be tested directly in Node.
 */

export type ProjectIsolationMode = 'singleFolder' | 'isolatedWindow' | 'detached' | 'workspace';

export interface RegisteredProject {
  uri: string;
  name: string;
}

export function normalizeIsolationMode(raw: unknown): ProjectIsolationMode {
  if (raw === 'workspace') return 'workspace';
  if (raw === 'singleFolder') return 'singleFolder';
  if (raw === 'detached') return 'detached';
  return 'isolatedWindow';
}

function normalizePathForMatch(fsPath: string, caseInsensitive: boolean): string {
  let normalized = fsPath.replace(/\\/g, '/');
  if (normalized.length > 1 && !/^[a-zA-Z]:\/$/.test(normalized)) {
    normalized = normalized.replace(/\/+$/, '');
  }
  return caseInsensitive ? normalized.toLowerCase() : normalized;
}

/**
 * Returns the URI of the deepest registered project whose filesystem path
 * equals or encloses `targetFsPath`, without requiring VS Code workspace membership.
 */
export function findOwningProjectUri(
  targetFsPath: string,
  projects: readonly { uri: string; fsPath: string }[],
  caseInsensitive = process.platform === 'win32' || process.platform === 'darwin'
): string | undefined {
  if (!targetFsPath) return undefined;
  const normTarget = normalizePathForMatch(targetFsPath, caseInsensitive);
  let bestUri: string | undefined;
  let bestLen = -1;

  for (const project of projects) {
    if (!project?.uri || !project?.fsPath) continue;
    const normRoot = normalizePathForMatch(project.fsPath, caseInsensitive);
    const prefix = normRoot.endsWith('/') ? normRoot : `${normRoot}/`;
    if (normTarget === normRoot || normTarget.startsWith(prefix)) {
      if (normRoot.length > bestLen) {
        bestLen = normRoot.length;
        bestUri = project.uri;
      }
    }
  }
  return bestUri;
}

export function mergeRegisteredProjects(
  existing: readonly RegisteredProject[],
  additions: readonly RegisteredProject[]
): RegisteredProject[] {
  const result: RegisteredProject[] = [];
  const seen = new Set<string>();

  for (const item of existing) {
    if (!item?.uri || seen.has(item.uri)) continue;
    seen.add(item.uri);
    result.push({ uri: item.uri, name: item.name });
  }

  for (const item of additions) {
    if (!item?.uri || seen.has(item.uri)) continue;
    seen.add(item.uri);
    result.push({ uri: item.uri, name: item.name });
  }

  return result;
}

export function removeRegisteredProject(
  existing: readonly RegisteredProject[],
  uri: string
): { next: RegisteredProject[]; removed?: { entry: RegisteredProject; index: number } } {
  const index = existing.findIndex((item) => item.uri === uri);
  if (index < 0) {
    return { next: existing.map((item) => ({ uri: item.uri, name: item.name })) };
  }
  const removedEntry = existing[index];
  const next = existing
    .filter((_, idx) => idx !== index)
    .map((item) => ({ uri: item.uri, name: item.name }));
  return {
    next,
    removed: {
      entry: { uri: removedEntry.uri, name: removedEntry.name },
      index,
    },
  };
}

export function insertRegisteredProject(
  existing: readonly RegisteredProject[],
  entry: RegisteredProject,
  index: number
): RegisteredProject[] {
  if (!entry?.uri) {
    return existing.map((item) => ({ uri: item.uri, name: item.name }));
  }
  if (existing.some((item) => item.uri === entry.uri)) {
    return existing.map((item) => ({ uri: item.uri, name: item.name }));
  }
  const next = existing.map((item) => ({ uri: item.uri, name: item.name }));
  const clampedIndex = Math.max(0, Math.min(index, next.length));
  next.splice(clampedIndex, 0, { uri: entry.uri, name: entry.name });
  return next;
}

export function isFolderInWorkspace(
  folderUri: string,
  workspaceFolderUris: readonly string[]
): boolean {
  return workspaceFolderUris.includes(folderUri);
}

export function shouldSwitchWindowFolder(
  mode: ProjectIsolationMode,
  targetUri: string,
  currentWorkspaceUris: readonly string[]
): boolean {
  if (mode !== 'singleFolder' && mode !== 'isolatedWindow') {
    return false;
  }
  return currentWorkspaceUris.length !== 1 || currentWorkspaceUris[0] !== targetUri;
}

export function shouldOpenIsolatedWindow(
  mode: ProjectIsolationMode,
  targetUri: string,
  currentWorkspaceUris: readonly string[]
): boolean {
  if (mode !== 'isolatedWindow') {
    return false;
  }
  return shouldSwitchWindowFolder(mode, targetUri, currentWorkspaceUris);
}

export function chooseIsolatedOpenOptions(
  currentWorkspaceUris: readonly string[]
): { forceNewWindow: boolean } {
  return { forceNewWindow: currentWorkspaceUris.length > 0 };
}

export function chooseFolderOpenOptions(
  mode: ProjectIsolationMode,
  currentWorkspaceUris: readonly string[]
): { forceNewWindow: boolean } {
  if (mode === 'singleFolder') {
    return { forceNewWindow: false };
  }
  return chooseIsolatedOpenOptions(currentWorkspaceUris);
}

export interface PendingOrcalFocus {
  uri: string;
  expiresAt: number;
}

export function evaluatePendingOrcalFocus(
  pending: PendingOrcalFocus | undefined,
  currentWorkspaceUris: readonly string[],
  now: number
): { shouldFocus: boolean; shouldClear: boolean } {
  if (!pending || !pending.uri || typeof pending.expiresAt !== 'number') {
    return { shouldFocus: false, shouldClear: Boolean(pending) };
  }
  if (now > pending.expiresAt) {
    return { shouldFocus: false, shouldClear: true };
  }
  if (currentWorkspaceUris.includes(pending.uri)) {
    return { shouldFocus: true, shouldClear: true };
  }
  return { shouldFocus: false, shouldClear: false };
}
