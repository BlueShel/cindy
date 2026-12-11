import { createDownloader, type DownloadOptions } from '../downloader/index.js';
import { pluginObjectUrlOptions } from './objectUrlPolicy.js';
import { downloadVerifiedPluginCore } from './downloadCore.js';

const download = createDownloader();

export async function downloadVerifiedPlugin(
  url: string,
  expected: { sizeBytes: number; sha256: string },
  targetPath: string,
  progress?: Pick<DownloadOptions, 'onProgress' | 'onRetry' | 'onVerifying'>,
): Promise<void> {
  return downloadVerifiedPluginCore(url, expected, targetPath, {
    progress,
    urlOptions: pluginObjectUrlOptions(),
    downloader: download,
  });
}
