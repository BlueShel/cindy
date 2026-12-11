import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type { DbClient } from '../../desktop/src/main/localDb/client/DbClient.js';
import {
  botSessionLinks,
  orcaTeams,
  orcaWorkers,
  recentWorkdirs,
  sessions,
} from '../../desktop/src/main/localDb/schema.ts';
import { createHostTaskMigrationHandler } from './task-project-move.ts';

function setupDb() {
  const sqlite = new Database(':memory:');
  for (const table of [sessions, botSessionLinks, orcaTeams, orcaWorkers, recentWorkdirs]) {
    const cols = Object.values(getTableColumns(table))
      .map((col) => `"${col.name}" ${col.getSQLType()}${col.primary ? ' PRIMARY KEY' : ''}`)
      .join(', ');
    sqlite.exec(`CREATE TABLE "${getTableName(table)}" (${cols})`);
  }
  const db = { drizzle: drizzle(sqlite) } as unknown as DbClient;
  return { sqlite, db };
}

test('Host task migration supports move-project, dialogue move, caps, and rejects busy or invalid moves', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-move-project-'));
  const dirA = path.join(root, 'proj-a');
  const dirB = path.join(root, 'proj-b');
  fs.mkdirSync(dirA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });

  const { sqlite, db } = setupDb();
  t.after(() => {
    sqlite.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  db.drizzle.insert(sessions).values({
    id: 'sess-1',
    title: 'Home Assistant',
    source: 'desktop',
    status: 'active',
    workingDir: dirA,
    projectDir: dirA,
    workspaceKind: 'project',
    createdAt: 1,
    updatedAt: 1,
  }).run();
  db.drizzle.insert(recentWorkdirs).values({ path: dirA, lastUsedAt: 10 }).run();

  let busy = false;
  const quiesced: string[] = [];
  const changed: Array<{ sessionId: string; patch: Record<string, unknown> }> = [];
  const handler = createHostTaskMigrationHandler({
    getDb: () => db,
    getSelfDeviceId: () => 'nas-device-1',
    isSessionBusy: () => busy,
    quiesceIdleRuntime: async (id) => { quiesced.push(id); },
    onSessionChanged: (sessionId, patch) => { changed.push({ sessionId, patch }); },
  });

  const caps = await handler({ action: 'caps' }, () => {});
  assert.equal(caps.supported, true);
  assert.equal(caps.deviceId, 'nas-device-1');
  assert.deepEqual(caps.projects, [dirA]);

  const moved = await handler({ action: 'move-project', sessionId: 'sess-1', workingDir: dirB }, () => {});
  assert.deepEqual(moved.projectMove, {
    sessionId: 'sess-1',
    workingDir: dirB,
    projectDir: dirB,
    workspaceKind: 'project',
  });
  assert.deepEqual(quiesced, ['sess-1']);
  assert.equal(changed.length, 1);
  assert.equal(changed[0]?.patch.workingDir, dirB);

  const [updated] = await db.drizzle.select().from(sessions);
  assert.equal(updated.workingDir, dirB);
  assert.equal(updated.projectDir, dirB);
  assert.equal(updated.workspaceKind, 'project');

  const toDialogue = await handler({ action: 'move-project', sessionId: 'sess-1', workingDir: null }, () => {});
  assert.equal(toDialogue.projectMove?.workspaceKind, 'dialogue');
  assert.equal(toDialogue.projectMove?.projectDir, null);

  busy = true;
  await assert.rejects(
    () => handler({ action: 'move-project', sessionId: 'sess-1', workingDir: dirA }, () => {}),
    /MIGRATION_PROJECT_PRECONDITION_FAILED/,
  );
  busy = false;

  await assert.rejects(
    () => handler({ action: 'move-project', sessionId: 'sess-1', workingDir: path.join(root, 'missing') }, () => {}),
    /MIGRATION_PROJECT_INVALID_PARAMS/,
  );

  await assert.rejects(
    () => handler({ action: 'start', sessionId: 'sess-1', targetDeviceId: 'peer-1' }, () => {}),
    /MIGRATION_UNSUPPORTED/,
  );
});
