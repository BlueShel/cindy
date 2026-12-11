import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  PLUGIN_API_SCHEMA_VERSION,
  type GhostManifest,
  type VisiblePluginDetail,
  type VisiblePluginSummary,
} from '@cindy/plugin-protocol';

import { commitVolatileAppSession, getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.ts';
import { writeTestCindyPackage } from '../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.ts';
import { configureGhostSnapshotProcess } from '../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.ts';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.ts';
import { DownloadError } from '../../../desktop/src/main/downloader/types.js';
import { PluginMarketApi, type Fetcher } from '../../../desktop/src/main/plugin-market/api.js';
import { developmentPluginObjectUrlOptions } from '../../../desktop/src/main/plugin-market/downloadCore.js';
import { ghostInstallApprovalToken } from '../../../desktop/src/shared/ghost.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostGhostManager } from '../plugins-installed.ts';
import { createSnapshotProcess } from '../snapshot-process.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostPluginMarket, type HostPluginMarketOwner } from './plugin-market.ts';
import { createHostPluginRuntime } from './runtime.ts';

interface StoredArchive {
  pluginId: string;
  ghostId: string;
  namespace: string | null;
  releaseId: string;
  version: string;
  name: string;
  description: string | null;
  author: string | null;
  manifest: GhostManifest & { namespace?: string | null };
  bytes: Buffer;
  sha256: string;
  declaredSha256?: string;
}

function makeManifest(options: {
  id: string;
  version: string;
  name?: string;
  description?: string | null;
  author?: string | null;
  fs?: true;
}): GhostManifest {
  return {
    schemaVersion: 3,
    minCindyVersion: '0.0.0',
    id: options.id,
    name: options.name ?? options.id,
    version: options.version,
    kind: 'chip',
    ...(options.description !== undefined && options.description !== null ? { description: options.description } : {}),
    ...(options.author !== undefined && options.author !== null ? { author: options.author } : {}),
    entry: 'main.js',
    readme: { en: 'README.md' },
    ...(options.fs ? { fs: true as const } : {}),
  };
}

async function buildArchive(
  dir: string,
  options: {
    pluginId: string;
    ghostId: string;
    releaseId: string;
    version: string;
    name?: string;
    description?: string | null;
    author?: string | null;
    fs?: true;
    corruptSha256?: string;
  },
): Promise<StoredArchive> {
  const manifest = makeManifest({
    id: options.ghostId,
    version: options.version,
    name: options.name ?? options.ghostId,
    description: options.description ?? 'Official market test plugin',
    author: options.author ?? 'Cindy Official',
    fs: options.fs,
  });
  const filePath = path.join(dir, `${options.ghostId}-${options.version}-${options.releaseId}.cindy`);
  await writeTestCindyPackage(filePath, manifest, {
    'main.js': `// ${options.ghostId} ${options.version}\n`,
    'README.md': `# ${manifest.name}\n\nVersion ${options.version}\n`,
  });
  const bytes = await fs.readFile(filePath);
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  return {
    pluginId: options.pluginId,
    ghostId: options.ghostId,
    namespace: null,
    releaseId: options.releaseId,
    version: options.version,
    name: manifest.name,
    description: manifest.description ?? null,
    author: manifest.author ?? null,
    manifest,
    bytes,
    sha256,
    declaredSha256: options.corruptSha256,
  };
}

async function startMockMarketServer() {
  const catalogEntries = new Map<string, StoredArchive>();
  const releasesByPlugin = new Map<string, Map<string, StoredArchive>>();
  let apiHitCount = 0;
  let force429 = false;

  const setArchive = (archive: StoredArchive) => {
    catalogEntries.set(archive.pluginId, archive);
    let rels = releasesByPlugin.get(archive.pluginId);
    if (!rels) {
      rels = new Map();
      releasesByPlugin.set(archive.pluginId, rels);
    }
    rels.set(archive.releaseId, archive);
  };

  let baseUrl = '';
  const toSummary = (archive: StoredArchive): VisiblePluginSummary => ({
    id: archive.pluginId,
    ghostId: archive.ghostId,
    name: archive.name,
    description: archive.description,
    author: archive.author,
    publisherKind: 'official',
    scope: 'public',
    namespace: null,
    organizationId: null,
    defaultInstall: false,
    currentRelease: {
      id: archive.releaseId,
      version: archive.version,
      sha256: archive.declaredSha256 ?? archive.sha256,
      sizeBytes: archive.bytes.length,
      publishedAt: '2026-12-10T00:00:00.000Z',
      icon: null,
    },
  });

  const toDetail = (archive: StoredArchive, includeReadme: boolean): VisiblePluginDetail => ({
    ...toSummary(archive),
    currentRelease: {
      ...toSummary(archive).currentRelease,
      manifest: { ...archive.manifest, namespace: archive.namespace },
    },
    ...(includeReadme
      ? {
          readme: {
            path: 'README.md',
            markdown: `# ${archive.name}\n\nVersion ${archive.version}`,
            images: [],
          },
        }
      : {}),
  });

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? '/', baseUrl);
    if (reqUrl.pathname === '/dev-local/object') {
      const releaseId = reqUrl.searchParams.get('releaseId') ?? '';
      for (const rels of releasesByPlugin.values()) {
        const archive = rels.get(releaseId);
        if (archive) {
          res.writeHead(200, {
            'content-type': 'application/octet-stream',
            'content-length': String(archive.bytes.length),
          });
          res.end(archive.bytes);
          return;
        }
      }
      res.writeHead(404).end();
      return;
    }

    apiHitCount += 1;

    if (force429) {
      res.writeHead(429, {
        'content-type': 'application/json',
        'retry-after': '120',
      });
      res.end(JSON.stringify({ code: 'RATE_LIMITED', message: 'Slow down' }));
      return;
    }

    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const bodyText = Buffer.concat(chunks).toString('utf8');

    const json = (status: number, payload: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };

    if (req.method === 'GET' && reqUrl.pathname === '/api/plugins/catalog') {
      const query = reqUrl.searchParams.get('query')?.trim().toLowerCase() ?? '';
      const all = [...catalogEntries.values()].filter((entry) =>
        !query || entry.name.toLowerCase().includes(query) || entry.ghostId.toLowerCase().includes(query),
      );
      const plugins = all.map(toSummary);
      json(200, {
        schemaVersion: PLUGIN_API_SCHEMA_VERSION,
        plugins,
        nextCursor: null,
        currentOrganization: null,
        counts: {
          all: plugins.length,
          public: plugins.length,
          organization: 0,
          personal: 0,
          official: plugins.length,
          community: 0,
        },
      });
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === '/api/plugins/recommendations') {
      json(200, {
        schemaVersion: PLUGIN_API_SCHEMA_VERSION,
        windowStart: '2026-12-10T00:00:00.000Z',
        windowEnd: '2026-12-11T00:00:00.000Z',
        plugins: [...catalogEntries.values()].map(toSummary),
        currentOrganization: null,
      });
      return;
    }

    if (req.method === 'POST' && reqUrl.pathname === '/api/plugins/resolve') {
      const parsed = JSON.parse(bodyText || '{}') as {
        targets: Array<{ key: string; pluginId?: string; ghostId?: string; namespace?: string | null }>;
        query?: string;
      };
      const results = parsed.targets.map((target) => {
        const match = [...catalogEntries.values()].find((entry) =>
          target.pluginId
            ? entry.pluginId === target.pluginId
            : entry.ghostId === target.ghostId && entry.namespace === (target.namespace ?? null),
        );
        if (!match) return { key: target.key, status: 'unavailable' as const };
        return {
          key: target.key,
          status: 'available' as const,
          plugin: toSummary(match),
          matchesQuery: true,
        };
      });
      json(200, {
        schemaVersion: PLUGIN_API_SCHEMA_VERSION,
        results,
        removals: [],
        currentOrganization: null,
      });
      return;
    }

    const dlMatch = /^\/api\/plugins\/([^/]+)\/releases\/([^/]+)\/download$/.exec(reqUrl.pathname);
    if (req.method === 'GET' && dlMatch) {
      const pluginId = decodeURIComponent(dlMatch[1]!);
      const releaseId = decodeURIComponent(dlMatch[2]!);
      const archive = releasesByPlugin.get(pluginId)?.get(releaseId);
      if (!archive) return json(404, { code: 'NOT_FOUND', message: 'Release not found' });
      json(200, {
        pluginId: archive.pluginId,
        releaseId: archive.releaseId,
        ghostId: archive.ghostId,
        namespace: null,
        url: `${baseUrl}/dev-local/object?releaseId=${encodeURIComponent(archive.releaseId)}`,
        sizeBytes: archive.bytes.length,
        sha256: archive.declaredSha256 ?? archive.sha256,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
      return;
    }

    const detailMatch = /^\/api\/plugins\/([^/]+)$/.exec(reqUrl.pathname);
    if (req.method === 'GET' && detailMatch) {
      const pluginId = decodeURIComponent(detailMatch[1]!);
      const archive = catalogEntries.get(pluginId);
      if (!archive) return json(404, { code: 'NOT_FOUND', message: 'Plugin not found' });
      const includeUpdates = reqUrl.searchParams.get('includeUpdates') === 'true';
      const includeReadme = reqUrl.searchParams.has('readmeLocale');
      json(200, {
        schemaVersion: PLUGIN_API_SCHEMA_VERSION,
        plugin: toDetail(archive, includeReadme),
        ...(includeUpdates ? { updates: [] } : {}),
      });
      return;
    }

    json(404, { code: 'NOT_FOUND', message: `Unhandled route ${req.method} ${reqUrl.pathname}` });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  baseUrl = `http://127.0.0.1:${address.port}`;

  return {
    baseUrl: () => baseUrl,
    setArchive,
    set429: (value: boolean) => { force429 = value; },
    apiHits: () => apiHitCount,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

function createLocalHttpFetcher(getBaseUrl: () => string, getNow: () => number): Fetcher {
  return async <T>(apiPath: string, options: {
    method?: string;
    body?: unknown;
    beforeHop?: (baseUrl: string) => void;
    onRetryAfter?: (retryAt: number, servedBaseUrl: string) => void;
  }): Promise<T> => {
    const baseUrl = getBaseUrl();
    options.beforeHop?.(baseUrl);
    const response = await fetch(`${baseUrl}${apiPath}`, {
      method: options.method ?? 'GET',
      headers: options.body !== undefined ? { 'content-type': 'application/json' } : undefined,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
    if (response.status === 429) {
      const retrySec = Number(response.headers.get('retry-after') ?? '120');
      const retryAt = getNow() + retrySec * 1_000;
      options.onRetryAfter?.(retryAt, baseUrl);
      throw Object.assign(new Error('HTTP 429'), { statusCode: 429, retryAfter: retrySec * 1_000 });
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw Object.assign(new Error(`HTTP ${response.status}`), { statusCode: response.status, ...data });
    }
    return data as T;
  };
}

async function until(check: () => Promise<boolean> | boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(20);
  }
  assert.fail('Timed out waiting for async condition');
}

test('Host plugin market covers projection states, interactive installs, idle updates, consent blocks, integrity, rate limits, and electron guard', {
  timeout: 60_000,
}, async (t) => {
  const cleanup = lifoCleanup(t);
  const profile = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-market-test-')));
  cleanup.after(() => fs.rm(profile, { recursive: true, force: true }));
  const archiveDir = path.join(profile, 'archives');
  await fs.mkdir(archiveDir, { recursive: true });

  const ownerId = 'owner-market-test-1';
  configureHostOwner({ userDataDir: profile, ownerId });
  cleanup.after(() => commitVolatileAppSession('signed-out', null, true));
  configureGhostSnapshotProcess((parent) => createSnapshotProcess(parent));

  const manager = createHostGhostManager({ userDataDir: profile, ownerId, log: console });
  cleanup.after(() => manager.disposeNotificationIndex());

  const runtime = await createHostPluginRuntime({
    profileDir: profile,
    ownerId,
    manager,
    assets: { bridgeSource: '' as never, nodeWorker: null, libraryWorker: null, executablePath: null, close: async () => {} },
    credentials: { read: () => null, write: () => {}, remove: () => {} },
    getLoginEmail: () => null,
    getSession: () => undefined,
    invalidateFileConfirmations() {},
    requestFileConfirmation: async () => ({ confirmed: false, reason: 'session_closed' }),
    modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }),
    publish: () => {},
  });
  cleanup.after(() => runtime.close());

  const server = await startMockMarketServer();
  cleanup.after(() => server.close());

  let fakeNow = Date.now();
  let runningTurns = false;
  let pluginBusyOverride = false;
  const updatedVersions: Array<{ id: string; version: string }> = [];
  const rateLimitEvents: Array<{ retryAt: number; suppressedByCooldown: boolean }> = [];

  const api = new PluginMarketApi(
    createLocalHttpFetcher(server.baseUrl, () => fakeNow),
    () => '1.0.0',
    server.baseUrl,
    () => fakeNow,
    undefined,
    () => developmentPluginObjectUrlOptions(server.baseUrl(), true),
  );

  const stamp = getActiveDataOwnerPushStamp();
  const owner: HostPluginMarketOwner = {
    mode: 'cloud',
    dataOwnerId: ownerId,
    generation: stamp.ownerGeneration,
  };

  const market = createHostPluginMarket({
    api,
    endpoint: server.baseUrl,
    runtime: {
      ...runtime,
      isPluginBusy: (id) => pluginBusyOverride || runtime.isPluginBusy(id),
    },
    getOwner: () => owner,
    getUser: () => ({
      id: ownerId,
      name: 'Market Tester',
      email: 'tester@example.com',
      avatar: null,
      membershipKind: 'free',
    } as never),
    isBoundaryPending: () => false,
    isProfileHeld: () => false,
    hasRunningTurns: () => runningTurns,
    downloadRequest: async (url, init) => {
      if (!url.startsWith(server.baseUrl())) {
        throw new DownloadError('URL_POLICY', 'Disallowed test URL');
      }
      const response = await fetch(url, init);
      return { response };
    },
    allowDevelopmentObjectOrigin: true,
    initialSyncDelayMs: null,
    schedulerConfig: { now: () => fakeNow },
    idleConfig: {
      pollIntervalMs: 15,
      quietPeriodMs: 0,
      recentUseCooldownMs: 0,
      autonomousGraceMs: 0,
      resumeCooldownMs: 0,
      now: () => fakeNow,
    },
    onPluginUpdated: (ghost) => {
      updatedVersions.push({ id: ghost.manifest.id, version: ghost.manifest.version });
    },
    onRateLimited: (event) => {
      rateLimitEvents.push(event);
    },
  });
  cleanup.after(() => market.dispose());

  // Prepare test archives for alpha (0.8.0 downgrade check, 0.9.0, 0.9.1 idle upgrade, 0.9.2 fs perm expansion)
  const alphaId = 'calpha0000000000000000001';
  const alpha090 = await buildArchive(archiveDir, {
    pluginId: alphaId,
    ghostId: 'market-alpha',
    releaseId: 'rel-alpha-090',
    version: '0.9.0',
  });
  const alpha080 = await buildArchive(archiveDir, {
    pluginId: alphaId,
    ghostId: 'market-alpha',
    releaseId: 'rel-alpha-080',
    version: '0.8.0',
  });
  const alpha091 = await buildArchive(archiveDir, {
    pluginId: alphaId,
    ghostId: 'market-alpha',
    releaseId: 'rel-alpha-091',
    version: '0.9.1',
  });
  const alpha092PermExpand = await buildArchive(archiveDir, {
    pluginId: alphaId,
    ghostId: 'market-alpha',
    releaseId: 'rel-alpha-092',
    version: '0.9.2',
    fs: true,
  });
  server.setArchive(alpha090);

  // Install a local-namespace copy of market-alpha via GhostManager so we verify coexistence
  const localAlphaPkg = await writeTestCindyPackage(
    path.join(archiveDir, 'local-alpha.cindy'),
    makeManifest({ id: 'market-alpha', version: '0.5.0', name: 'local-alpha' }),
  );
  const localInstallRes = await manager.install(localAlphaPkg, {
    namespace: 'local',
    installOrigin: 'manual',
  });
  assert.ok('ghost' in localInstallRes);

  // 1 & 2. Projection 'not-installed' despite local-namespace coexistence, then interactive install
  const initialPage = await market.remoteMarket.query!({ scope: 'public' });
  assert.equal(initialPage.unavailableReason, null, JSON.stringify(initialPage));
  const alphaInitial = initialPage.items.find((item) => item.pluginId === alphaId);
  assert.ok(alphaInitial);
  assert.equal(alphaInitial.installState, 'not-installed');
  assert.equal(alphaInitial.namespace ?? null, null);

  let interactivePromptCalls = 0;
  const installRes = await market.remoteMarket.install(
    alphaId,
    { expectedReleaseId: alpha090.releaseId, allowSourceReplacement: false },
    async (req) => {
      interactivePromptCalls += 1;
      assert.equal(req.facts.kind, 'install');
      return true;
    },
    () => {},
    () => {},
  );
  assert.equal(interactivePromptCalls, 1);
  assert.equal(installRes.ghost.manifest.version, '0.9.0');
  assert.equal(updatedVersions.at(-1)?.version, '0.9.0');
  const ledgerAfterInstall = runtime.identity.ledger.read().installations;
  const alphaLedger = Object.values(ledgerAfterInstall).find((record) => record.pluginId === alphaId);
  assert.ok(alphaLedger);
  assert.equal(alphaLedger.source, 'market');
  assert.equal(alphaLedger.serverRoot, server.baseUrl());
  assert.equal(alphaLedger.releaseId, alpha090.releaseId);
  assert.ok(alphaLedger.rawManifestSha256);
  assert.ok(alphaLedger.manifestDigest);

  // Detail + installed state + downgrade guard (0.8.0 < 0.9.0 stays 'installed')
  const detail090 = await market.remoteMarket.detail(alphaId);
  assert.equal(detail090.installState, 'installed');
  assert.ok(detail090.readme?.markdown.includes('Version 0.9.0'));
  server.setArchive(alpha080);
  const downgradeQuery = await market.remoteMarket.query!({ scope: 'public' });
  assert.equal(downgradeQuery.items.find((i) => i.pluginId === alphaId)?.installState, 'installed');
  assert.equal(await market.syncNow('periodic'), 'completed');
  assert.equal((await manager.listAsync()).find((g) => g.manifest.id === 'market-alpha' && g.namespace === null)?.manifest.version, '0.9.0');

  // 3 & 4. Busy deferral -> idle drain -> unattended idle auto-update 0.9.0 -> 0.9.1
  server.setArchive(alpha091);
  const updateQuery = await market.remoteMarket.query!({ scope: 'public' });
  assert.equal(updateQuery.items.find((i) => i.pluginId === alphaId)?.installState, 'update-available');

  runningTurns = true;
  pluginBusyOverride = true;
  const busyOutcome = await market.syncNow('periodic');
  assert.equal(busyOutcome, 'completed');
  assert.equal(market.pendingIdleUpgradeCount(), 1);
  assert.equal(
    (await manager.listAsync()).find((g) => g.manifest.id === 'market-alpha' && g.namespace === null)?.manifest.version,
    '0.9.0',
  );

  // Clear busy and wake idle coordinator -> drains 0.9.1 without any interactive prompt
  const promptsBeforeAuto = interactivePromptCalls;
  runningTurns = false;
  pluginBusyOverride = false;
  market.notifyPluginEngineIdle();
  await until(async () => {
    const installed = (await manager.listAsync()).find((g) => g.manifest.id === 'market-alpha' && g.namespace === null);
    return installed?.manifest.version === '0.9.1' && market.pendingIdleUpgradeCount() === 0;
  });
  assert.equal(interactivePromptCalls, promptsBeforeAuto, 'idle auto-upgrade must not call interactive prompt');
  assert.equal(updatedVersions.at(-1)?.version, '0.9.1');

  // 5. Permission-expansion block (0.9.2 adds fs permission) -> consent hold + updateRequiresConsent
  server.setArchive(alpha092PermExpand);
  assert.equal(await market.syncNow('periodic'), 'completed');
  assert.equal(market.hasConsentHold(alphaId), true);
  assert.equal(
    (await manager.listAsync()).find((g) => g.manifest.id === 'market-alpha' && g.namespace === null)?.manifest.version,
    '0.9.1',
  );
  const heldSnapshot = await market.remoteMarket.snapshot();
  const heldItem = heldSnapshot.items.find((i) => i.pluginId === alphaId);
  assert.equal(heldItem?.installState, 'update-available');
  assert.equal(heldItem?.updateRequiresConsent, true);

  // 6. Integrity failure (SHA-256 mismatch) leaves 0.9.1 intact
  const alpha091Ghost = (await manager.listAsync()).find((g) => g.manifest.id === 'market-alpha' && g.namespace === null)!;
  const corruptAlpha = await buildArchive(archiveDir, {
    pluginId: alphaId,
    ghostId: 'market-alpha',
    releaseId: 'rel-alpha-corrupt',
    version: '0.9.3',
    corruptSha256: '0'.repeat(64),
  });
  server.setArchive(corruptAlpha);
  await assert.rejects(() =>
    market.remoteMarket.install(
      alphaId,
      {
        expectedReleaseId: corruptAlpha.releaseId,
        expectedInstalledApproval: ghostInstallApprovalToken(alpha091Ghost.approval),
      },
      async () => true,
      () => {},
      () => {},
    ),
  );
  assert.equal(
    (await manager.listAsync()).find((g) => g.manifest.id === 'market-alpha' && g.namespace === null)?.manifest.version,
    '0.9.1',
  );

  // Interactive approval of 0.9.2 clears consent hold & installs 0.9.2
  server.setArchive(alpha092PermExpand);
  const approved092 = await market.remoteMarket.install(
    alphaId,
    {
      expectedReleaseId: alpha092PermExpand.releaseId,
      expectedInstalledApproval: ghostInstallApprovalToken(alpha091Ghost.approval),
    },
    async () => {
      interactivePromptCalls += 1;
      return true;
    },
    () => {},
    () => {},
  );
  assert.equal(approved092.ghost.manifest.version, '0.9.2');
  assert.equal(market.hasConsentHold(alphaId), false);

  // 1b & 2b. Conflict + allowSourceReplacement migration on an existing root (namespace: null) agent-forge install
  const betaId = 'cbeta00000000000000000002';
  const bareBetaPkg = await writeTestCindyPackage(
    path.join(archiveDir, 'bare-beta.cindy'),
    makeManifest({ id: 'market-beta', version: '1.0.0', name: 'market-beta' }),
  );
  const bareInstallRes = await manager.install(bareBetaPkg, {
    namespace: null,
    installOrigin: 'agent-forge',
  });
  assert.ok('ghost' in bareInstallRes);
  const bareBeta = (await manager.listAsync()).find((g) => g.manifest.id === 'market-beta' && g.namespace === null)!;
  const betaMarket = await buildArchive(archiveDir, {
    pluginId: betaId,
    ghostId: 'market-beta',
    releaseId: 'rel-beta-110',
    version: '1.1.0',
  });
  server.setArchive(betaMarket);

  const conflictItem = (await market.remoteMarket.query!({ scope: 'public' })).items.find((i) => i.pluginId === betaId);
  assert.equal(conflictItem?.installState, 'conflict');
  await assert.rejects(
    () =>
      market.remoteMarket.install(
        betaId,
        {
          expectedReleaseId: betaMarket.releaseId,
          allowSourceReplacement: false,
          expectedInstalledApproval: ghostInstallApprovalToken(bareBeta.approval),
        },
        async () => true,
        () => {},
        () => {},
      ),
    { code: 'ALREADY_EXISTS' },
  );

  let sourceReplacementPrompted = false;
  await assert.rejects(
    () =>
      market.remoteMarket.install(
        betaId,
        {
          expectedReleaseId: betaMarket.releaseId,
          allowSourceReplacement: true,
          expectedInstalledApproval: ghostInstallApprovalToken(bareBeta.approval),
        },
        async () => {
          sourceReplacementPrompted = true;
          return true;
        },
        () => {},
        () => {},
      ),
    { code: 'UNSUPPORTED_CAPABILITY' },
  );
  assert.equal(sourceReplacementPrompted, false);
  const retainedBeta = (await manager.listAsync()).find((g) => g.manifest.id === 'market-beta' && g.namespace === null);
  assert.equal(retainedBeta?.manifest.version, '1.0.0');
  const betaLedger = Object.values(runtime.identity.ledger.read().installations).find((r) => r.pluginId === betaId);
  assert.equal(betaLedger, undefined);

  // 7. Rate-limit 429 cooldown suppresses subsequent HTTP API hits until cooldown elapses
  const hitsBefore429 = server.apiHits();
  server.set429(true);
  assert.equal(await market.syncNow('periodic'), 'failed');
  assert.equal(rateLimitEvents.at(-1)?.suppressedByCooldown, false);
  const hitsRightAfter429 = server.apiHits();
  assert.ok(hitsRightAfter429 > hitsBefore429);

  assert.equal(await market.syncNow('periodic'), 'failed');
  assert.equal(rateLimitEvents.at(-1)?.suppressedByCooldown, true);
  assert.equal(server.apiHits(), hitsRightAfter429, 'active cooldown must short-circuit before hitting server');
  server.set429(false);

  // 8. Electron-import guard verification across all host market & download modules
  const pluginsDir = path.dirname(fileURLToPath(import.meta.url));
  const hostRoot = path.resolve(pluginsDir, '..', '..');
  execFileSync(
    process.execPath,
    [
      '--import', './src/loaders/test-region.mjs',
      '--import', 'tsx',
      '--import', './src/loaders/register-raw.mjs',
      './scripts/check-e2e-imports.mjs',
      '--load', 'plugin-market-test-guard',
      '../../desktop/src/main/plugin-market/downloadCore.ts',
      '../src/plugins/plugin-market.ts',
      '../src/plugins/remote-management.ts',
      '../src/plugins/runtime.ts',
    ],
    {
      cwd: hostRoot,
      env: { ...process.env, ELECTRON_SKIP_BINARY_DOWNLOAD: '1' },
      stdio: 'pipe',
    },
  );
});
