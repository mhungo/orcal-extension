import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

export type TerminalDropBehavior = 'imagesAndExternal' | 'allFiles' | 'openInOrcalTab' | 'off';

export const IMAGE_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.svg',
  '.bmp',
  '.ico',
  '.heic',
  '.heif',
  '.tiff',
  '.tif',
  '.avif',
]);

const MIME_TO_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/svg+xml': '.svg',
  'image/bmp': '.bmp',
  'image/x-icon': '.ico',
  'image/heic': '.heic',
  'image/heif': '.heif',
  'image/tiff': '.tiff',
  'image/avif': '.avif',
};

const DEFAULT_DROP_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const SAFE_POSIX_UNQUOTED = /^[a-zA-Z0-9_./:@+-]+$/;
const SAFE_POWERSHELL_UNQUOTED = /^[a-zA-Z0-9_./:\\@+-]+$/;
const SAFE_CMD_UNQUOTED = /^[a-zA-Z0-9_./:\\@+-]+$/;

export function isImagePath(filePath: string): boolean {
  if (!filePath) return false;
  const ext = path.extname(filePath).toLowerCase();
  return IMAGE_EXTENSIONS.has(ext);
}

export function isPathInsideRoots(
  filePath: string,
  rootPaths: readonly string[],
  caseInsensitive: boolean = process.platform !== 'linux'
): boolean {
  if (!filePath || rootPaths.length === 0) return false;
  const normalizedTarget = normalizeForCompare(filePath, caseInsensitive);
  for (const root of rootPaths) {
    if (!root) continue;
    const normalizedRoot = normalizeForCompare(root, caseInsensitive);
    if (normalizedTarget === normalizedRoot) return true;
    const prefix = normalizedRoot.endsWith(path.sep) ? normalizedRoot : `${normalizedRoot}${path.sep}`;
    if (normalizedTarget.startsWith(prefix)) return true;
  }
  return false;
}

function normalizeForCompare(target: string, caseInsensitive: boolean): string {
  const resolved = path.resolve(target);
  const trimmed = resolved.length > 1 && resolved.endsWith(path.sep)
    ? resolved.slice(0, -1)
    : resolved;
  return caseInsensitive ? trimmed.toLowerCase() : trimmed;
}

export interface DropRedirectOptions {
  behavior: TerminalDropBehavior;
  filePath: string;
  isImagePreviewTab: boolean;
  workspaceRoots: readonly string[];
  caseInsensitive?: boolean;
}

export function shouldRedirectDroppedTab(options: DropRedirectOptions): boolean {
  if (options.behavior === 'off' || options.behavior === 'openInOrcalTab') return false;
  if (!options.filePath) return false;
  if (options.behavior === 'allFiles') return true;
  if (options.isImagePreviewTab || isImagePath(options.filePath)) return true;
  return !isPathInsideRoots(options.filePath, options.workspaceRoots, options.caseInsensitive);
}

export function shouldRouteSplitTabIntoOrcal(options: {
  behavior: TerminalDropBehavior;
  preventEditorSplit: boolean;
  openedInNewSplitGroup: boolean;
}): boolean {
  if (!options.openedInNewSplitGroup) return false;
  if (options.behavior === 'openInOrcalTab') return true;
  return options.behavior !== 'off' && options.preventEditorSplit;
}

function detectShellFamily(
  shell: string | undefined,
  platform: NodeJS.Platform
): 'posix' | 'powershell' | 'cmd' {
  const name = (shell ?? '').trim().toLowerCase();
  if (name) {
    const base = path.basename(name).replace(/\.exe$/i, '');
    if (base === 'pwsh' || base === 'powershell') return 'powershell';
    if (base === 'cmd') return 'cmd';
    if (base === 'bash' || base === 'zsh' || base === 'sh' || base === 'fish' || base === 'dash' || base === 'ksh') {
      return 'posix';
    }
  }
  return platform === 'win32' ? 'powershell' : 'posix';
}

export function quotePathForShell(
  filePath: string,
  shell?: string,
  platform: NodeJS.Platform = process.platform
): string {
  if (!filePath) return '';
  const family = detectShellFamily(shell, platform);

  if (family === 'powershell') {
    if (SAFE_POWERSHELL_UNQUOTED.test(filePath)) return filePath;
    return `'${filePath.replaceAll("'", "''")}'`;
  }

  if (family === 'cmd') {
    if (SAFE_CMD_UNQUOTED.test(filePath)) return filePath;
    return `"${filePath.replaceAll('"', '""')}"`;
  }

  if (SAFE_POSIX_UNQUOTED.test(filePath)) return filePath;
  return `'${filePath.replaceAll("'", "'\\''")}'`;
}

export function formatPathsForShell(
  filePaths: readonly string[],
  shell?: string,
  platform: NodeJS.Platform = process.platform
): string {
  return filePaths
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => quotePathForShell(entry, shell, platform))
    .join(' ');
}

export function parseUriList(rawUriList: string): string[] {
  if (!rawUriList) return [];
  const results: string[] = [];
  const seen = new Set<string>();

  for (const rawLine of rawUriList.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    let resolved: string | undefined;
    if (/^file:\/\//i.test(line)) {
      try {
        resolved = fileURLToPath(line);
      } catch {
        continue;
      }
    } else if (path.isAbsolute(line) || /^[a-zA-Z]:[\\/]/.test(line)) {
      resolved = line;
    }

    if (resolved && !seen.has(resolved)) {
      seen.add(resolved);
      results.push(resolved);
    }
  }

  return results;
}

function resolveImageExtension(mimeType?: string, fileName?: string): string {
  if (fileName) {
    const ext = path.extname(fileName).toLowerCase();
    if (IMAGE_EXTENSIONS.has(ext)) return ext;
  }
  if (mimeType) {
    const normalized = mimeType.split(';')[0].trim().toLowerCase();
    if (MIME_TO_EXT[normalized]) return MIME_TO_EXT[normalized];
  }
  return '.png';
}

async function pruneOldDroppedFiles(dir: string, maxAgeMs: number): Promise<void> {
  if (maxAgeMs <= 0) return;
  try {
    const entries = await fs.promises.readdir(dir);
    const cutoff = Date.now() - maxAgeMs;
    await Promise.all(
      entries.map(async (entry) => {
        if (!entry.startsWith('drop-') && !entry.startsWith('clipboard-') && !entry.startsWith('remote-')) return;
        const full = path.join(dir, entry);
        try {
          const stat = await fs.promises.stat(full);
          if (stat.isFile() && stat.mtimeMs < cutoff) {
            await fs.promises.rm(full, { force: true });
          }
        } catch {
          // Ignore individual cleanup errors
        }
      })
    );
  } catch {
    // Ignore directory read errors
  }
}

export interface SaveDroppedImageOptions {
  mimeType?: string;
  fileName?: string;
  baseDir?: string;
  maxAgeMs?: number;
  prefix?: 'drop' | 'clipboard';
}

export async function saveDroppedImageBuffer(
  data: Buffer,
  options: SaveDroppedImageOptions = {}
): Promise<string> {
  if (!data || data.byteLength === 0) {
    throw new Error('Dropped image data is empty.');
  }
  const dir = path.join(options.baseDir ?? os.tmpdir(), 'orcal-drops');
  await fs.promises.mkdir(dir, { recursive: true });
  void pruneOldDroppedFiles(dir, options.maxAgeMs ?? DEFAULT_DROP_MAX_AGE_MS);

  const ext = resolveImageExtension(options.mimeType, options.fileName);
  const prefix = options.prefix ?? 'drop';
  const name = `${prefix}-${Date.now()}-${randomBytes(4).toString('hex')}${ext}`;
  const target = path.join(dir, name);
  await fs.promises.writeFile(target, data);
  return target;
}

const ALLOWED_UPLOAD_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp', '.heic', '.heif', '.avif',
  '.txt', '.log', '.md', '.json', '.yaml', '.yml', '.csv', '.xml', '.html', '.css', '.js', '.ts', '.pdf',
]);

export interface SaveUploadedFileOptions {
  fileName?: string;
  mimeType?: string;
  baseDir?: string;
  maxAgeMs?: number;
}

export async function saveUploadedFileBuffer(
  data: Buffer,
  options: SaveUploadedFileOptions = {}
): Promise<string> {
  if (!data || data.byteLength === 0) {
    throw new Error('Uploaded file data is empty.');
  }
  const dir = path.join(options.baseDir ?? os.tmpdir(), 'orcal-drops');
  await fs.promises.mkdir(dir, { recursive: true });
  void pruneOldDroppedFiles(dir, options.maxAgeMs ?? DEFAULT_DROP_MAX_AGE_MS);

  const rawBase = path.basename(options.fileName || 'upload');
  const rawExt = path.extname(rawBase).toLowerCase();
  const ext = ALLOWED_UPLOAD_EXTENSIONS.has(rawExt)
    ? rawExt
    : (options.mimeType?.startsWith('image/') ? resolveImageExtension(options.mimeType, rawBase) : '.txt');
  const rawStem = path.basename(rawBase, path.extname(rawBase))
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32) || 'file';

  const name = `remote-${Date.now()}-${randomBytes(3).toString('hex')}-${rawStem}${ext}`;
  const target = path.join(dir, name);
  await fs.promises.writeFile(target, data);
  return target;
}

function runExecFile(
  command: string,
  args: readonly string[],
  timeoutMs = 5_000
): Promise<{ stdout: Buffer; stderr: Buffer }> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      [...args],
      { encoding: 'buffer', maxBuffer: 25 * 1024 * 1024, timeout: timeoutMs },
      (err, stdout, stderr) => {
        if (err) {
          reject(err);
          return;
        }
        resolve({ stdout, stderr });
      }
    );
  });
}

export interface ClipboardImageOptions {
  baseDir?: string;
  platform?: NodeJS.Platform;
  maxAgeMs?: number;
}

/**
 * Reads an image from the OS clipboard and saves it as a temporary PNG file in
 * `<baseDir ?? os.tmpdir()>/orcal-drops/`. Returns `undefined` if no image is
 * currently in the clipboard.
 */
export async function readClipboardImageToFile(
  options: ClipboardImageOptions = {}
): Promise<string | undefined> {
  const platform = options.platform ?? process.platform;
  const dir = path.join(options.baseDir ?? os.tmpdir(), 'orcal-drops');
  await fs.promises.mkdir(dir, { recursive: true });
  void pruneOldDroppedFiles(dir, options.maxAgeMs ?? DEFAULT_DROP_MAX_AGE_MS);

  const target = path.join(dir, `clipboard-${Date.now()}-${randomBytes(4).toString('hex')}.png`);

  try {
    if (platform === 'darwin') {
      const script = [
        'on run argv',
        '  set outPath to POSIX file (item 1 of argv)',
        '  set pngData to the clipboard as «class PNGf»',
        '  set fp to open for access outPath with write permission',
        '  set eof of fp to 0',
        '  write pngData to fp',
        '  close access fp',
        'end run',
      ].join('\n');
      await runExecFile('/usr/bin/osascript', ['-e', script, target]);
    } else if (platform === 'win32') {
      const ps = [
        'Add-Type -AssemblyName System.Windows.Forms;',
        '$img = [System.Windows.Forms.Clipboard]::GetImage();',
        'if ($null -eq $img) { exit 2 }',
        '$img.Save($args[0], [System.Drawing.Imaging.ImageFormat]::Png);',
      ].join(' ');
      await runExecFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps, target]);
    } else {
      let stdout: Buffer | undefined;
      try {
        stdout = (await runExecFile('wl-paste', ['--type', 'image/png'])).stdout;
      } catch {
        stdout = (await runExecFile('xclip', ['-selection', 'clipboard', '-t', 'image/png', '-o'])).stdout;
      }
      if (!stdout || stdout.byteLength === 0) {
        return undefined;
      }
      await fs.promises.writeFile(target, stdout);
    }

    const stat = await fs.promises.stat(target);
    if (stat.isFile() && stat.size > 0) {
      return target;
    }
  } catch {
    // Clipboard does not hold an image or clipboard helper failed
  }

  await fs.promises.rm(target, { force: true }).catch(() => {});
  return undefined;
}
