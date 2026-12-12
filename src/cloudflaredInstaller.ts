import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawn } from 'node:child_process';

const CLOUDFLARED_BASE_URL =
  'https://github.com/cloudflare/cloudflared/releases/latest/download';

export interface CloudflaredAssetSpec {
  url: string;
  archive: 'tgz' | 'none';
  binaryName: string;
}

export interface CloudflaredDownloadProgress {
  stage: 'downloading' | 'extracting';
  downloadedBytes: number;
  totalBytes?: number;
  percent?: number;
}

export interface EnsureCloudflaredOptions {
  storageDir: string;
  onProgress?: (progress: CloudflaredDownloadProgress) => void;
  signal?: AbortSignal;
  platform?: NodeJS.Platform;
  arch?: string;
  fetchFn?: typeof fetch;
  extractTgz?: (archivePath: string, destDir: string, signal?: AbortSignal) => Promise<void>;
}

interface InFlightEntry {
  promise: Promise<string>;
  cancelWaiter: () => void;
}

const inFlightDownloads = new Map<string, InFlightEntry>();

/**
 * Resolves the official Cloudflare release asset specification for a platform/arch pair.
 */
export function getCloudflaredAssetSpec(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): CloudflaredAssetSpec | undefined {
  if (platform === 'darwin') {
    if (arch === 'arm64') {
      return {
        url: `${CLOUDFLARED_BASE_URL}/cloudflared-darwin-arm64.tgz`,
        archive: 'tgz',
        binaryName: 'cloudflared',
      };
    }
    if (arch === 'x64') {
      return {
        url: `${CLOUDFLARED_BASE_URL}/cloudflared-darwin-amd64.tgz`,
        archive: 'tgz',
        binaryName: 'cloudflared',
      };
    }
    return undefined;
  }

  if (platform === 'linux') {
    if (arch === 'x64') {
      return {
        url: `${CLOUDFLARED_BASE_URL}/cloudflared-linux-amd64`,
        archive: 'none',
        binaryName: 'cloudflared',
      };
    }
    if (arch === 'arm64') {
      return {
        url: `${CLOUDFLARED_BASE_URL}/cloudflared-linux-arm64`,
        archive: 'none',
        binaryName: 'cloudflared',
      };
    }
    if (arch === 'arm') {
      return {
        url: `${CLOUDFLARED_BASE_URL}/cloudflared-linux-arm`,
        archive: 'none',
        binaryName: 'cloudflared',
      };
    }
    return undefined;
  }

  if (platform === 'win32') {
    if (arch === 'x64') {
      return {
        url: `${CLOUDFLARED_BASE_URL}/cloudflared-windows-amd64.exe`,
        archive: 'none',
        binaryName: 'cloudflared.exe',
      };
    }
    if (arch === 'ia32') {
      return {
        url: `${CLOUDFLARED_BASE_URL}/cloudflared-windows-386.exe`,
        archive: 'none',
        binaryName: 'cloudflared.exe',
      };
    }
    return undefined;
  }

  return undefined;
}

/**
 * Returns the managed binary path inside the extension's global storage directory.
 */
export function getManagedCloudflaredPath(
  storageDir: string,
  platform: NodeJS.Platform = process.platform
): string {
  const binaryName = platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
  return path.join(storageDir, 'bin', binaryName);
}

function createAbortError(): Error {
  const err = new Error('Download aborted.');
  err.name = 'AbortError';
  return err;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createAbortError();
  }
}

export function defaultExtractTgz(
  archivePath: string,
  destDir: string,
  signal?: AbortSignal
): Promise<void> {
  throwIfAborted(signal);
  return new Promise<void>((resolve, reject) => {
    const proc = spawn('tar', ['-xzf', archivePath, '-C', destDir], {
      stdio: 'pipe',
      signal,
    });
    let stderr = '';
    proc.stderr?.on('data', (chunk: Buffer | string) => {
      stderr += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (stderr.length > 4096) {
        stderr = stderr.slice(-4096);
      }
    });
    proc.once('error', (err) => {
      reject(err);
    });
    proc.once('exit', (code, sig) => {
      if (code === 0) {
        resolve();
        return;
      }
      const detail = stderr.trim() ? `: ${stderr.trim()}` : '';
      reject(
        new Error(
          sig
            ? `Failed to extract cloudflared archive (signal ${sig})${detail}`
            : `Failed to extract cloudflared archive (exit ${code ?? 'unknown'})${detail}`
        )
      );
    });
  });
}

async function writeChunkToStream(
  stream: fs.WriteStream,
  chunk: Uint8Array
): Promise<void> {
  if (stream.write(chunk)) {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      stream.off('drain', onDrain);
      stream.off('error', onError);
    };
    stream.once('drain', onDrain);
    stream.once('error', onError);
  });
}

async function closeWriteStream(stream: fs.WriteStream): Promise<void> {
  if (stream.closed) {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const onFinish = () => {
      cleanup();
      resolve();
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      stream.off('finish', onFinish);
      stream.off('error', onError);
    };
    stream.once('finish', onFinish);
    stream.once('error', onError);
    stream.end();
  });
}

function awaitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) {
    return promise;
  }
  if (signal.aborted) {
    return Promise.reject(createAbortError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(createAbortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

async function performDownload(
  spec: CloudflaredAssetSpec,
  targetPath: string,
  platform: NodeJS.Platform,
  options: EnsureCloudflaredOptions,
  signal: AbortSignal
): Promise<string> {
  throwIfAborted(signal);
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    throw new Error('Global fetch is unavailable for downloading cloudflared.');
  }
  const extractTgz = options.extractTgz ?? defaultExtractTgz;

  const binDir = path.dirname(targetPath);
  await fs.promises.mkdir(binDir, { recursive: true });

  const uniqueSuffix = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  const tmpFile = `${targetPath}.${uniqueSuffix}.tmp`;
  const tmpExtractDir =
    spec.archive === 'tgz' ? path.join(binDir, `.extract-${uniqueSuffix}`) : undefined;

  let writeStream: fs.WriteStream | undefined;

  try {
    const res = await fetchFn(spec.url, {
      redirect: 'follow',
      signal,
      headers: { 'User-Agent': 'orcal-projects-vscode' },
    });
    if (!res.ok) {
      throw new Error(`Failed to download cloudflared (HTTP ${res.status}).`);
    }

    const rawLength = res.headers?.get('content-length');
    const parsedLength = rawLength ? Number(rawLength) : NaN;
    const totalBytes =
      Number.isFinite(parsedLength) && parsedLength > 0 ? parsedLength : undefined;

    writeStream = fs.createWriteStream(tmpFile);
    let downloadedBytes = 0;

    const emitDownloadProgress = () => {
      const percent = totalBytes
        ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100))
        : undefined;
      options.onProgress?.({
        stage: 'downloading',
        downloadedBytes,
        totalBytes,
        percent,
      });
    };

    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      try {
        while (true) {
          throwIfAborted(signal);
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            await writeChunkToStream(writeStream, value);
            downloadedBytes += value.byteLength;
            emitDownloadProgress();
          }
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
    } else {
      const buf = new Uint8Array(await res.arrayBuffer());
      throwIfAborted(signal);
      if (buf.byteLength > 0) {
        await writeChunkToStream(writeStream, buf);
        downloadedBytes = buf.byteLength;
        emitDownloadProgress();
      }
    }

    await closeWriteStream(writeStream);
    writeStream = undefined;

    if (downloadedBytes <= 0) {
      throw new Error('Downloaded cloudflared binary is empty.');
    }

    throwIfAborted(signal);

    if (spec.archive === 'tgz' && tmpExtractDir) {
      options.onProgress?.({
        stage: 'extracting',
        downloadedBytes,
        totalBytes,
        percent: 100,
      });
      await fs.promises.mkdir(tmpExtractDir, { recursive: true });
      await extractTgz(tmpFile, tmpExtractDir, signal);
      throwIfAborted(signal);

      const extractedPath = path.join(tmpExtractDir, spec.binaryName);
      if (!fs.existsSync(extractedPath)) {
        throw new Error(`Extracted archive did not contain ${spec.binaryName}.`);
      }
      if (platform !== 'win32') {
        await fs.promises.chmod(extractedPath, 0o755);
      }
      await fs.promises.rename(extractedPath, targetPath);
    } else {
      if (platform !== 'win32') {
        await fs.promises.chmod(tmpFile, 0o755);
      }
      await fs.promises.rename(tmpFile, targetPath);
    }

    return targetPath;
  } finally {
    if (writeStream) {
      writeStream.destroy();
    }
    await fs.promises.rm(tmpFile, { force: true }).catch(() => {});
    if (tmpExtractDir) {
      await fs.promises.rm(tmpExtractDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

/**
 * Ensures a managed `cloudflared` binary exists under `<storageDir>/bin/`,
 * downloading and extracting it from Cloudflare's official GitHub release if missing.
 */
export async function ensureManagedCloudflared(
  options: EnsureCloudflaredOptions
): Promise<string> {
  const storageDir = options.storageDir?.trim();
  if (!storageDir) {
    throw new Error('Extension global storage directory is unavailable.');
  }

  throwIfAborted(options.signal);

  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const spec = getCloudflaredAssetSpec(platform, arch);
  if (!spec) {
    throw new Error(
      `Unsupported platform/arch for automatic cloudflared download: ${platform}/${arch}.`
    );
  }

  const targetPath = getManagedCloudflaredPath(storageDir, platform);
  try {
    const stat = fs.statSync(targetPath);
    if (stat.isFile() && stat.size > 0) {
      return targetPath;
    }
  } catch {
    // Not cached yet
  }

  const canDeduplicate = !options.fetchFn && !options.extractTgz;
  if (canDeduplicate) {
    const existing = inFlightDownloads.get(targetPath);
    if (existing) {
      return awaitWithAbort(existing.promise, options.signal);
    }
  }

  const internalAc = new AbortController();
  let waiters = 1;

  const onCallerAbort = () => {
    waiters--;
    if (waiters <= 0) {
      internalAc.abort();
    }
  };

  options.signal?.addEventListener('abort', onCallerAbort, { once: true });

  const downloadPromise = performDownload(spec, targetPath, platform, options, internalAc.signal)
    .finally(() => {
      if (canDeduplicate && inFlightDownloads.get(targetPath)?.promise === downloadPromise) {
        inFlightDownloads.delete(targetPath);
      }
    });

  if (canDeduplicate) {
    inFlightDownloads.set(targetPath, {
      promise: downloadPromise,
      cancelWaiter: onCallerAbort,
    });
  }

  try {
    return await awaitWithAbort(downloadPromise, options.signal);
  } finally {
    options.signal?.removeEventListener('abort', onCallerAbort);
  }
}
