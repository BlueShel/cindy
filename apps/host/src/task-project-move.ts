import fs from 'node:fs/promises';
import path from 'node:path';
import { and, desc, eq } from 'drizzle-orm';
import {
  parseTaskMigrationRequest,
  type TaskMigrationView,
} from '@cindy/device-link';
import {
  botSessionLinks,
  orcaTeams,
  orcaWorkers,
  recentWorkdirs,
  sessions,
} from '../../desktop/src/main/localDb/schema.js';
import type { DbClient } from '../../desktop/src/main/localDb/client/DbClient.js';

export interface HostTaskMigrationDeps {
  getDb(): DbClient;
  getSelfDeviceId(): string;
  isSessionBusy(sessionId: string): boolean;
  quiesceIdleRuntime?(sessionId: string): Promise<void>;
  onSessionChanged?(
    sessionId: string,
    patch: { workingDir?: string | null; projectDir?: string | null; workspaceKind: 'project' | 'dialogue'; updatedAt: number },
  ): void;
}

export function createHostTaskMigrationHandler(deps: HostTaskMigrationDeps) {
  return async (
    raw: unknown,
    assertAuthority: () => void,
  ): Promise<TaskMigrationView> => {
    assertAuthority();
    const request = parseTaskMigrationRequest(raw);
    const deviceId = deps.getSelfDeviceId();
    if (!deviceId) throw new Error('MIGRATION_NOT_CONNECTED');

    if (request.action === 'caps') {
      const db = deps.getDb();
      const rows = await db.drizzle
        .select({ path: recentWorkdirs.path })
        .from(recentWorkdirs)
        .orderBy(desc(recentWorkdirs.lastUsedAt))
        .limit(100);
      assertAuthority();
      const projects: string[] = [];
      for (const row of rows) {
        const isDir = await fs.stat(row.path).then(
          (stat) => stat.isDirectory(),
          () => false,
        );
        if (isDir) projects.push(row.path);
      }
      assertAuthority();
      return {
        supported: true,
        deviceId,
        projects,
      };
    }

    if (request.action !== 'move-project') {
      throw new Error('MIGRATION_UNSUPPORTED');
    }

    const { sessionId, workingDir } = request;
    let targetDir: string | null = null;
    if (workingDir !== null) {
      const trimmed = workingDir.trim();
      if (!trimmed || !path.isAbsolute(trimmed)) {
        throw new Error('MIGRATION_PROJECT_INVALID_PARAMS');
      }
      const normalized = path.resolve(trimmed);
      const isDir = await fs.stat(normalized).then(
        (stat) => stat.isDirectory(),
        () => false,
      );
      if (!isDir) {
        throw new Error('MIGRATION_PROJECT_INVALID_PARAMS');
      }
      targetDir = normalized;
    }

    assertAuthority();
    const db = deps.getDb();
    const [target] = await db.drizzle
      .select()
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .limit(1);
    assertAuthority();

    if (!target) throw new Error('MIGRATION_PROJECT_NOT_FOUND');
    if (target.remoteHostId) throw new Error('MIGRATION_PROJECT_UNSUPPORTED_CAPABILITY');
    if (target.status !== 'active') throw new Error('MIGRATION_PROJECT_PRECONDITION_FAILED');
    if (target.source === 'review' || target.source === 'bot') {
      throw new Error('MIGRATION_PROJECT_UNSUPPORTED_CAPABILITY');
    }

    const [botLink] = await db.drizzle
      .select({ botId: botSessionLinks.botId })
      .from(botSessionLinks)
      .where(eq(botSessionLinks.sessionId, sessionId))
      .limit(1);
    assertAuthority();
    if (botLink) throw new Error('MIGRATION_PROJECT_UNSUPPORTED_CAPABILITY');

    const workers = await db.drizzle
      .select({ sessionId: orcaWorkers.sessionId })
      .from(orcaWorkers)
      .innerJoin(orcaTeams, eq(orcaWorkers.teamId, orcaTeams.id))
      .where(and(eq(orcaTeams.leadSessionId, sessionId), eq(orcaTeams.status, 'active')));
    assertAuthority();

    if (
      deps.isSessionBusy(sessionId) ||
      workers.some((worker) => deps.isSessionBusy(worker.sessionId))
    ) {
      throw new Error('MIGRATION_PROJECT_PRECONDITION_FAILED');
    }

    const now = Date.now();
    const workspaceKind: 'project' | 'dialogue' = targetDir === null ? 'dialogue' : 'project';
    const nextWorkingDir = targetDir === null ? target.workingDir ?? null : targetDir;
    const nextProjectDir = targetDir === null ? null : targetDir;

    await db.drizzle
      .update(sessions)
      .set({
        workspaceKind,
        workingDir: nextWorkingDir,
        projectDir: nextProjectDir,
        updatedAt: now,
      })
      .where(and(eq(sessions.id, sessionId), eq(sessions.status, 'active')))
      .run();

    if (targetDir !== null) {
      await db.drizzle
        .insert(recentWorkdirs)
        .values({ path: targetDir, lastUsedAt: now })
        .onConflictDoUpdate({
          target: recentWorkdirs.path,
          set: { lastUsedAt: now },
        })
        .run();
    }

    if (target.workingDir !== nextWorkingDir) {
      await deps.quiesceIdleRuntime?.(sessionId).catch(() => {});
    }

    deps.onSessionChanged?.(sessionId, {
      workingDir: nextWorkingDir,
      projectDir: nextProjectDir,
      workspaceKind,
      updatedAt: now,
    });

    return {
      supported: true,
      deviceId,
      projectMove: {
        sessionId,
        workingDir: nextWorkingDir,
        projectDir: nextProjectDir,
        workspaceKind,
      },
    };
  };
}
