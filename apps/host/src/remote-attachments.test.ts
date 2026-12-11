import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { buildAttachmentOssRef } from '@cindy/device-link';
import { createBlobStore } from '../../desktop/src/main/cindy-media/blobStore.js';
import { createMediaIngest } from '../../desktop/src/main/cindy-media/ingestCore.js';
import { createMediaRefCompensationJournal } from '../../desktop/src/main/cindy-media/refCompensationJournal.js';
import { createImageCacheStore } from '../../desktop/src/main/imageCacheStore.js';
import type { DbClient } from '../../desktop/src/main/localDb/client/DbClient.js';
import { mediaBlobs, mediaRefs } from '../../desktop/src/main/localDb/schema.js';
import { createHostAttachments } from './attachments.js';
import { createHostLocalMediaFetcher } from './media-fetch.js';

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

function setupMediaOwner(root: string) {
  const sqlite = new Database(':memory:');
  for (const table of [mediaBlobs, mediaRefs]) {
    const cols = Object.values(getTableColumns(table))
      .map((col) => `"${col.name}" ${col.getSQLType()}${col.primary ? ' PRIMARY KEY' : ''}`)
      .join(', ');
    sqlite.exec(`CREATE TABLE "${getTableName(table)}" (${cols})`);
  }
  const client = { drizzle: drizzle(sqlite) } as unknown as DbClient;
  const owner = { userId: 'owner-a', clientEpoch: 1, client };
  const blobStore = createBlobStore({ getUserDataDir: () => root });
  const imageCacheStore = createImageCacheStore(() => root);
  const journal = createMediaRefCompensationJournal({
    getUserDataDir: () => root,
    activeOwnerScopeKey: () => 'owner-a:1',
    getActiveAppSession: () => ({ dataOwnerId: 'owner-a' }),
    isAppSessionBoundaryPending: () => false,
  });
  const ingest = createMediaIngest({ blobStore, withMediaRefCompensation: journal.withMediaRefCompensation });
  return { sqlite, owner, blobStore, imageCacheStore, journal, ingest };
}

test('createHostAttachments materializes attachment-oss refs when remote transfer is wired, and fetches back via createHostLocalMediaFetcher', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-remote-attach-'));
  const { sqlite, owner, blobStore, imageCacheStore, journal, ingest } = setupMediaOwner(root);
  t.after(() => {
    sqlite.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const ossRef = buildAttachmentOssRef({
    ossKey: 'dl/test/screenshot.png',
    mimeType: 'image/png',
    size: PNG_1X1.byteLength,
    sha256: createHash('sha256').update(PNG_1X1).digest('hex'),
  });

  const withoutTransfer = createHostAttachments({
    getOwner: () => owner,
    assertCurrent: () => {},
    getTempDir: () => path.join(root, 'tmp'),
    blobStore,
    imageCacheStore,
    journal,
    ingest,
  });
  await assert.rejects(
    () => withoutTransfer.prepareUserMessage('sess-1', {
      type: 'user',
      content: [{ type: 'image', path: ossRef }],
    }),
    /UNSUPPORTED_CAPABILITY/,
  );

  const downloaded: string[] = [];
  const removed: string[] = [];
  const withTransfer = createHostAttachments({
    getOwner: () => owner,
    assertCurrent: () => {},
    getTempDir: () => path.join(root, 'tmp'),
    blobStore,
    imageCacheStore,
    journal,
    ingest,
    getRemoteTransfer: () => ({
      async downloadToFile(ossKey, destination) {
        downloaded.push(ossKey);
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.writeFileSync(destination, PNG_1X1);
      },
      async removeRemote(ossKey) {
        removed.push(ossKey);
      },
    }),
  });

  const item = {
    clientId: 'client-1',
    text: 'look at this',
    chatMessage: { clientId: 'client-1', role: 'user' as const, content: 'look at this' },
    files: [{ id: 'f1', path: ossRef, name: 'screenshot.png', category: 'image' as const, ext: '.png', mimeType: 'image/png', size: PNG_1X1.byteLength }],
    persistedContent: JSON.stringify({ text: 'look at this', images: [{ url: ossRef }], files: [] }),
    model: 'gpt-5',
    effort: '',
    permissionMode: 'ask',
    workingDir: root,
    createOpts: { agentKind: 'codex' as const, workingDir: root, model: 'gpt-5' },
  };

  const materialized = await withTransfer.materialize('sess-1', item, () => {});
  assert.deepEqual(downloaded, ['dl/test/screenshot.png']);
  const materializedItem = materialized.item as { files?: Array<{ path?: string }>; persistedContent?: string };
  const localBlobPath = materializedItem.files?.[0]?.path ?? '';
  assert.ok(fs.existsSync(localBlobPath), `expected materialized blob file at ${localBlobPath}`);
  const persisted = JSON.parse(materializedItem.persistedContent ?? '{}') as { images?: Array<{ url?: string }> };
  const cindyMediaUrl = persisted.images?.[0]?.url ?? '';
  assert.match(cindyMediaUrl, /^cindy-media:\/\//);

  const fetcher = createHostLocalMediaFetcher({
    getOwner: () => owner,
    assertCurrent: () => {},
    getRemoteTransfer: () => null,
    blobStore,
    imageCacheStore,
  });
  const fetched = await fetcher({ url: cindyMediaUrl });
  assert.equal(fetched.mimeType, 'image/png');
  assert.equal(fetched.size, PNG_1X1.byteLength);
  assert.equal(fetched.inlineBase64, PNG_1X1.toString('base64'));
});
