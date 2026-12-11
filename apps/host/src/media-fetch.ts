import fs from 'node:fs/promises';
import { FILE_INLINE_MAX_BYTES } from '@cindy/device-link';
import type { MediaFetchResult } from '../../desktop/src/main/device-link/mediaFetch.js';
import { createImageCacheStore } from '../../desktop/src/main/imageCacheStore.js';
import * as ledger from '../../desktop/src/main/cindy-media/ledger.js';
import type { CurrentDbClientSnapshot } from '../../desktop/src/main/localDb/client/current.js';
import { getUserDataDir } from '../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../desktop/src/main/utils/ipcValidate.js';
import { hostBlobStore } from './media-store.js';

export interface HostLocalMediaUploadTransfer {
  uploadLocalFile(
    localPath: string,
    opts?: { contentType?: string },
  ): Promise<{ key: string; size: number; contentType: string }>;
}

export function createHostLocalMediaFetcher(deps: {
  getOwner(): CurrentDbClientSnapshot | null;
  assertCurrent(): void;
  getRemoteTransfer(): HostLocalMediaUploadTransfer | null;
  blobStore?: typeof hostBlobStore;
  imageCacheStore?: ReturnType<typeof createImageCacheStore>;
}) {
  const blobs = deps.blobStore ?? hostBlobStore;
  const images = deps.imageCacheStore ?? createImageCacheStore(getUserDataDir);

  return async (arg: unknown): Promise<MediaFetchResult> => {
    deps.assertCurrent();
    const owner = deps.getOwner();
    if (!owner) throwIpcError('PRECONDITION_FAILED', 'Host account is not ready');

    const record =
      arg && typeof arg === 'object'
        ? (arg as { url?: unknown; prepareOnly?: unknown; metadataOnly?: unknown })
        : {};
    const url = typeof record.url === 'string' ? record.url.trim() : '';
    if (!url) throwIpcError('INVALID_PARAMS', 'Media URL is required');

    let absPath: string;
    let mimeType: string;
    if (url.startsWith('cindy-media://')) {
      const resolved = blobs.resolveSafe(url);
      const info = await ledger.getBlobInfo(resolved.hash, owner.client.drizzle);
      deps.assertCurrent();
      if (!info) {
        throwIpcError('NOT_FOUND', 'Attachment is not available in this account');
      }
      absPath = resolved.absPath;
      mimeType = resolved.mimeType;
    } else if (url.startsWith('xdt-image://')) {
      const resolved = images.resolveSafe(url);
      absPath = resolved.absPath;
      mimeType = resolved.mimeType;
    } else {
      throwIpcError('UNSUPPORTED_CAPABILITY', 'Host media fetch supports cindy-media and xdt-image references');
    }

    let fileStat;
    try {
      fileStat = await fs.stat(absPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        throw new Error('[MEDIA_SOURCE_MISSING] Media source is missing on this Host');
      }
      throw error;
    }
    deps.assertCurrent();
    if (!fileStat.isFile()) {
      throw new Error('REMOTE_FILE_NOT_REGULAR');
    }

    const version = `${fileStat.size}:${Math.trunc(fileStat.mtimeMs)}`;
    if (record.metadataOnly === true) {
      return {
        ossKey: '',
        mimeType,
        size: fileStat.size,
        version,
        ...(fileStat.size > FILE_INLINE_MAX_BYTES ? { transferRequired: true } : {}),
      };
    }

    if (fileStat.size <= FILE_INLINE_MAX_BYTES) {
      const bytes = await fs.readFile(absPath);
      deps.assertCurrent();
      return {
        ossKey: '',
        mimeType,
        size: bytes.byteLength,
        version,
        inlineBase64: bytes.toString('base64'),
      };
    }

    if (record.prepareOnly === true) {
      return {
        ossKey: '',
        mimeType,
        size: fileStat.size,
        version,
        transferRequired: true,
      };
    }

    const transfer = deps.getRemoteTransfer();
    if (!transfer) {
      throwIpcError('UNSUPPORTED_CAPABILITY', 'Host relay media transfer is not connected yet');
    }
    const uploaded = await transfer.uploadLocalFile(absPath, { contentType: mimeType });
    deps.assertCurrent();
    return {
      ossKey: uploaded.key,
      mimeType: uploaded.contentType || mimeType,
      size: uploaded.size,
      version,
    };
  };
}
