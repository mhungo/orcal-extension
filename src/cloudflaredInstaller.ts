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
  stage: 'downloading' | 'extracting' | 'verifying';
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
  force?: boolean;
  fetchFn?: typeof fetch;
  extractTgz?: (archivePath: string, destDir: string, signal?: AbortSignal) => Promise<void>;
  verifyBinary?: (binaryPath: string, signal?: AbortSignal) => Promise<void>;
  retryDelayMs?: number;
}

interface InFlightEntry {
  promise: Promise<string>;
  waiters: number;
  internalAc: AbortController;
  progressListeners: Set<(progress: CloudflaredDownloadProgress) => void>;
  lastProgress?: CloudflaredDownloadProgress;
}

const inFlightDownloads = new Map<string, InFlightEntry>();
const verifiedManagedBinaries = new Set<string>();

export function resetVerifiedCloudflaredCache(): void {
  verifiedManagedBinaries.clear();
}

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

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createAbortError();
  }
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    throwIfAborted(signal);
    return Promise.resolve();
  }
  if (signal?.aborted) {
    return Promise.reject(createAbortError());
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function clearMacQuarantineBestEffort(
  binaryPath: string,
  platform: NodeJS.Platform
): Promise<void> {
  if (platform !== 'darwin') {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(done, 3000);
    timer.unref?.();
    try {
      const proc = spawn('xattr', ['-d', 'com.apple.quarantine', binaryPath], {
        stdio: 'ignore',
      });
      proc.once('error', done);
      proc.once('exit', done);
    } catch {
      done();
    }
  });
}

/**
 * Runs `cloudflared --version` to verify binary integrity and pre-warm macOS
 * Gatekeeper/XProtect checks during installation rather than tunnel startup.
 */
export function defaultVerifyBinary(
  binaryPath: string,
  signal?: AbortSignal
): Promise<void> {
  throwIfAborted(signal);
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const proc = spawn(binaryPath, ['--version'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    const append = (chunk: Buffer | string) => {
      output += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (output.length > 2048) {
        output = output.slice(-2048);
      }
    };
    proc.stdout?.on('data', append);
    proc.stderr?.on('data', append);

    const cleanup = () => {
      clearTimeout(timeoutId);
      signal?.removeEventListener('abort', onAbort);
    };

    const finishError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onAbort = () => {
      try {
        proc.kill('SIGTERM');
      } catch {
        // Ignore kill errors
      }
      finishError(createAbortError());
    };

    signal?.addEventListener('abort', onAbort, { once: true });

    const timeoutId = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        // Ignore kill errors
      }
      finishError(new Error('cloudflared binary verification timed out.'));
    }, 20_000);
    timeoutId.unref?.();

    proc.once('error', (err) => {
      finishError(err);
    });

    proc.once('exit', (code, sig) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (code === 0) {
        resolve();
        return;
      }
      const detail = output.trim() ? `: ${output.trim()}` : '';
      reject(
        new Error(
          sig
            ? `cloudflared verification terminated by signal ${sig}${detail}`
            : `cloudflared verification failed (exit ${code ?? 'unknown'})${detail}`
        )
      );
    });
  });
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

class NonRetryableDownloadError extends Error {}

async function downloadAttempt(
  spec: CloudflaredAssetSpec,
  targetPath: string,
  platform: NodeJS.Platform,
  options: EnsureCloudflaredOptions,
  verifier: ((binaryPath: string, signal?: AbortSignal) => Promise<void>) | undefined,
  emitProgress: (progress: CloudflaredDownloadProgress) => void,
  signal: AbortSignal
): Promise<string> {
  throwIfAborted(signal);
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    throw new NonRetryableDownloadError('Global fetch is unavailable for downloading cloudflared.');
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
      const msg = `Failed to download cloudflared (HTTP ${res.status}).`;
      if (res.status === 429 || res.status >= 500) {
        throw new Error(msg);
      }
      throw new NonRetryableDownloadError(msg);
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
      emitProgress({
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
      emitProgress({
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
        throw new NonRetryableDownloadError(`Extracted archive did not contain ${spec.binaryName}.`);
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

    await clearMacQuarantineBestEffort(targetPath, platform);
    if (verifier) {
      emitProgress({
        stage: 'verifying',
        downloadedBytes,
        totalBytes,
        percent: 100,
      });
      try {
        await verifier(targetPath, signal);
      } catch (err) {
        await fs.promises.rm(targetPath, { force: true }).catch(() => {});
        verifiedManagedBinaries.delete(targetPath);
        if (isAbortError(err) || signal.aborted) {
          throw err;
        }
        throw new NonRetryableDownloadError(
          err instanceof Error ? err.message : String(err)
        );
      }
      verifiedManagedBinaries.add(targetPath);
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

async function performDownload(
  spec: CloudflaredAssetSpec,
  targetPath: string,
  platform: NodeJS.Platform,
  options: EnsureCloudflaredOptions,
  verifier: ((binaryPath: string, signal?: AbortSignal) => Promise<void>) | undefined,
  emitProgress: (progress: CloudflaredDownloadProgress) => void,
  signal: AbortSignal
): Promise<string> {
  const maxAttempts = 2;
  const retryDelayMs = options.retryDelayMs ?? 300;
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    throwIfAborted(signal);
    try {
      return await downloadAttempt(
        spec,
        targetPath,
        platform,
        options,
        verifier,
        emitProgress,
        signal
      );
    } catch (err) {
      lastError = err;
      if (
        attempt >= maxAttempts ||
        signal.aborted ||
        isAbortError(err) ||
        err instanceof NonRetryableDownloadError
      ) {
        throw err;
      }
      await sleepWithAbort(retryDelayMs, signal);
    }
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/**
 * Ensures a managed `cloudflared` binary exists under `<storageDir>/bin/`,
 * downloading, extracting, clearing macOS quarantine, and verifying it if missing or broken.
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
  const verifier =
    options.verifyBinary ??
    (!options.fetchFn && !options.extractTgz ? defaultVerifyBinary : undefined);

  if (options.force) {
    const existingForced = inFlightDownloads.get(targetPath);
    if (existingForced) {
      await awaitWithAbort(existingForced.promise, options.signal).catch((err) => {
        if (options.signal?.aborted) {
          throw err;
        }
      });
      throwIfAborted(options.signal);
    }
    verifiedManagedBinaries.delete(targetPath);
    await fs.promises.rm(targetPath, { force: true }).catch(() => {});
  } else {
    let cachedStat: fs.Stats | undefined;
    try {
      const stat = fs.statSync(targetPath);
      if (stat.isFile() && stat.size > 0) {
        cachedStat = stat;
      }
    } catch {
      // Not cached yet
    }

    if (cachedStat) {
      if (platform !== 'win32' && (cachedStat.mode & 0o111) === 0) {
        await fs.promises.chmod(targetPath, 0o755).catch(() => {});
      }
      if (verifier && !verifiedManagedBinaries.has(targetPath)) {
        options.onProgress?.({
          stage: 'verifying',
          downloadedBytes: cachedStat.size,
          totalBytes: cachedStat.size,
          percent: 100,
        });
        await clearMacQuarantineBestEffort(targetPath, platform);
        try {
          await verifier(targetPath, options.signal);
          verifiedManagedBinaries.add(targetPath);
          return targetPath;
        } catch (err) {
          if (isAbortError(err) || options.signal?.aborted) {
            throw err;
          }
          // Self-heal corrupt or incompatible cached binary by removing and re-downloading.
          verifiedManagedBinaries.delete(targetPath);
          await fs.promises.rm(targetPath, { force: true }).catch(() => {});
        }
      } else {
        return targetPath;
      }
    }
  }

  const existing = !options.force ? inFlightDownloads.get(targetPath) : undefined;
  if (existing) {
    existing.waiters++;
    const listener = options.onProgress;
    if (listener) {
      existing.progressListeners.add(listener);
      if (existing.lastProgress) {
        try {
          listener(existing.lastProgress);
        } catch {
          // Ignore progress listener errors
        }
      }
    }
    let released = false;
    const releaseWaiter = (aborted: boolean) => {
      if (released) return;
      released = true;
      if (listener) {
        existing.progressListeners.delete(listener);
      }
      existing.waiters--;
      if (aborted && existing.waiters <= 0) {
        existing.internalAc.abort();
      }
    };
    const onWaiterAbort = () => releaseWaiter(true);
    options.signal?.addEventListener('abort', onWaiterAbort, { once: true });
    try {
      return await awaitWithAbort(existing.promise, options.signal);
    } finally {
      options.signal?.removeEventListener('abort', onWaiterAbort);
      releaseWaiter(false);
    }
  }

  const internalAc = new AbortController();
  const progressListeners = new Set<(progress: CloudflaredDownloadProgress) => void>();
  if (options.onProgress) {
    progressListeners.add(options.onProgress);
  }

  const entry: InFlightEntry = {
    promise: Promise.resolve(''),
    waiters: 1,
    internalAc,
    progressListeners,
  };

  let callerReleased = false;
  const onCallerAbort = () => {
    if (callerReleased) return;
    callerReleased = true;
    if (options.onProgress) {
      entry.progressListeners.delete(options.onProgress);
    }
    entry.waiters--;
    if (entry.waiters <= 0) {
      internalAc.abort();
    }
  };

  options.signal?.addEventListener('abort', onCallerAbort, { once: true });

  const emitProgress = (progress: CloudflaredDownloadProgress) => {
    entry.lastProgress = progress;
    for (const listener of entry.progressListeners) {
      try {
        listener(progress);
      } catch {
        // Ignore progress listener errors
      }
    }
  };

  const downloadPromise = performDownload(
    spec,
    targetPath,
    platform,
    options,
    verifier,
    emitProgress,
    internalAc.signal
  ).finally(() => {
    if (inFlightDownloads.get(targetPath)?.promise === downloadPromise) {
      inFlightDownloads.delete(targetPath);
    }
  });

  entry.promise = downloadPromise;
  inFlightDownloads.set(targetPath, entry);

  try {
    return await awaitWithAbort(downloadPromise, options.signal);
  } finally {
    options.signal?.removeEventListener('abort', onCallerAbort);
    if (!callerReleased) {
      callerReleased = true;
      if (options.onProgress) {
        entry.progressListeners.delete(options.onProgress);
      }
      entry.waiters--;
    }
  }
}
