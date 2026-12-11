import { PLUGIN_MEMBER_UPLOAD_MAX_ARCHIVE_BYTES, parsePluginObjectUrl, type PluginObjectUrlOptions } from '@cindy/plugin-protocol';
import { createDownloader, DownloadError, type DownloadOptions, type DownloadRequest, type DownloadResult } from '../downloader/service.js';
import { createIpcError } from '../../shared/ipc-errors.js';

let defaultDownloader: ((opts: DownloadOptions) => Promise<DownloadResult>) | null = null;

function getDefaultDownloader(): (opts: DownloadOptions) => Promise<DownloadResult> {
  defaultDownloader ??= createDownloader();
  return defaultDownloader;
}

/** Extracts a dev loopback object-delivery origin only when explicitly permitted in non-packaged builds. */
export function developmentPluginObjectUrlOptions(
  endpointUrl: string,
  allowDevelopmentOrigin: boolean,
): PluginObjectUrlOptions | undefined {
  if (!allowDevelopmentOrigin) return undefined;
  try {
    const endpoint = new URL(endpointUrl);
    if (
      endpoint.protocol === 'http:' &&
      ['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname) &&
      !endpoint.username &&
      !endpoint.password &&
      !endpoint.hash
    ) {
      return { developmentObjectOrigin: endpoint.origin };
    }
  } catch { }
  return undefined;
}

export function pluginObjectUrlAllowed(url: string, options: PluginObjectUrlOptions | undefined): boolean {
  try {
    parsePluginObjectUrl(url, 'download.url', options);
    return true;
  } catch {
    return false;
  }
}

export async function downloadVerifiedPluginCore(
  url: string,
  expected: { sizeBytes: number; sha256: string },
  targetPath: string,
  options?: {
    progress?: Pick<DownloadOptions, 'onProgress' | 'onRetry' | 'onVerifying'>;
    urlOptions?: PluginObjectUrlOptions;
    request?: DownloadRequest;
    signal?: AbortSignal;
    downloader?: (opts: DownloadOptions) => Promise<DownloadResult>;
  },
): Promise<void> {
  if (
    !Number.isSafeInteger(expected.sizeBytes) ||
    expected.sizeBytes <= 0 ||
    expected.sizeBytes > PLUGIN_MEMBER_UPLOAD_MAX_ARCHIVE_BYTES ||
    !/^[a-f0-9]{64}$/i.test(expected.sha256)
  ) {
    throw createIpcError('GHOST_FILE_INVALID', 'Plugin Release size or SHA-256 is invalid');
  }
  const download = options?.downloader ?? getDefaultDownloader();
  const urlOptions = options?.urlOptions;
  try {
    await download({
      url,
      isUrlAllowed: (candidate) => pluginObjectUrlAllowed(candidate, urlOptions),
      targetPath,
      sha256: expected.sha256,
      expectedSize: expected.sizeBytes,
      maxBytes: PLUGIN_MEMBER_UPLOAD_MAX_ARCHIVE_BYTES,
      redirect: 'error',
      resume: false,
      existingTarget: 'error',
      retry: { maxAttempts: 3 },
      timeout: { connectMs: 60_000, idleMs: 60_000, totalMs: 120_000 },
      ...(options?.request ? { request: options.request } : {}),
      ...(options?.signal ? { signal: options.signal } : {}),
      ...options?.progress,
    });
  } catch (error) {
    if (error instanceof DownloadError) {
      if (error.code === 'EXISTS')
        throw Object.assign(new Error('Download target already exists'), { code: 'EEXIST' });
      if (error.code === 'TIMEOUT')
        throw createIpcError('GHOST_DOWNLOAD_TIMEOUT', 'Plugin download timed out');
      if (error.code === 'SIZE')
        throw createIpcError(
          'GHOST_FILE_INVALID',
          'Plugin 下载字节数或 Content-Length 与 Release 不一致，可能超过声明大小',
        );
      if (error.code === 'CHECKSUM')
        throw createIpcError('GHOST_FILE_INVALID', 'Plugin 下载 SHA-256 校验失败');
    }
    throw createIpcError('GHOST_DOWNLOAD_FAILED', 'Plugin download failed');
  }
}
