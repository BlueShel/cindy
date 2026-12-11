import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';

import {
  compareCindyVersions,
  isPluginRecommendationSource,
  isValidGhostId,
  isValidPluginNamespace,
  isValidPluginResourceId,
  pluginCatalogPublisherGroup,
  type GhostReadmeContent,
  type OrganizationPluginAccessError,
  type PluginCurrentOrganization,
  type PluginInstallSource,
  type PluginReadmeDelivery,
  type PluginRecommendationPublishers,
  type PluginRemovalNotice,
  type PluginResolveTarget,
  type VisiblePluginDetail,
  type VisiblePluginSummary,
} from '@cindy/plugin-protocol';

import type { User as AuthUser } from '../../../desktop/src/shared/authUser.js';
import {
  ghostInstallApprovalToken,
  ghostReadmeLocale,
  validateNormalizedGhostManifest,
  type GhostManifest,
  type InstalledGhost,
} from '../../../desktop/src/shared/ghost.js';
import { isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import {
  createPluginLogicalIdentity,
  deliveryNamespaceFields,
  downloadIdentityMatchesPlugin,
  findInstalledGhostByIdentity,
  hasDeliveryNamespace,
  installedGhostPhysicalRelId,
  installedGhostStoragePart,
  knownDeliveryNamespacesDiffer,
  LOCAL_PLUGIN_NAMESPACE,
  pluginLedgerRecordKey,
} from '../../../desktop/src/shared/pluginIdentity.js';
import {
  DEFAULT_PLUGIN_MARKET_SORT,
  isPluginMarketSort,
  type PluginMarketCounts,
  type PluginMarketDetail,
  type PluginMarketInstallOptions,
  type PluginMarketInstallResult,
  type PluginMarketItem,
  type PluginMarketPage,
  type PluginMarketQuery,
  type PluginMarketSnapshot,
  type PluginMarketSortFields,
} from '../../../desktop/src/shared/pluginMarket.js';
import type { GhostManager } from '../../../desktop/src/main/cindy-brain/GhostManager.js';
import { ghostBrokerRedirectPortInstallError } from '../../../desktop/src/main/cindy-brain/ghostBrokerRedirectPort.js';
import {
  isGhostInstallConsentRequiredError,
  obtainGhostInstallConsent,
  type GhostInstallConsentDecision,
  type GhostInstallConsentPolicy,
  type GhostInstallConsentPrompt,
} from '../../../desktop/src/main/cindy-brain/ghostInstallConsent.js';
import { ghostInstallTargetContext } from '../../../desktop/src/main/cindy-brain/ghostInstallTarget.js';
import { countRunningPluginEngineTurns } from '../../../desktop/src/main/cindy-brain/pluginHarnesses.js';
import type { RemotePluginManagementDeps } from '../../../desktop/src/main/cindy-brain/remotePluginManagement.js';
import type { DownloadOptions, DownloadRequest, DownloadResult } from '../../../desktop/src/main/downloader/types.js';
import { createLogger, type Logger } from '../../../desktop/src/main/logger.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import {
  isPluginMarketPassthroughErrorCode,
  PluginMarketEndpointUnsupportedError,
  type PluginMarketApi,
} from '../../../desktop/src/main/plugin-market/api.js';
import {
  PLUGIN_MARKET_PERIODIC_SYNC_JITTER_MS,
  PLUGIN_MARKET_PERIODIC_SYNC_MS,
  PluginMarketBackgroundSyncScheduler,
  type PluginMarketRetryTrigger,
} from '../../../desktop/src/main/plugin-market/backgroundSyncScheduler.js';
import { developmentPluginObjectUrlOptions, downloadVerifiedPluginCore } from '../../../desktop/src/main/plugin-market/downloadCore.js';
import {
  isStatefulPluginForIdleUpdate,
  PluginIdleUpgradeCoordinator,
  type PluginIdleSystemState,
  type PluginIdleUpgradeTarget,
  type PluginIdleUpgradeTrigger,
} from '../../../desktop/src/main/plugin-market/idleUpgradePolicy.js';
import {
  verifyInstalledMarketManifest,
  type InstalledMarketManifestIdentity,
} from '../../../desktop/src/main/plugin-market/installedManifestIdentity.js';
import {
  PluginMarketLedger,
  type PluginMarketInstallationRecord,
} from '../../../desktop/src/main/plugin-market/ledger.js';
import { assertDetailMatchesSummary } from '../../../desktop/src/main/plugin-market/officialModelPageCore.js';
import {
  DEFAULT_PLUGIN_MARKET_RATE_LIMIT_COOLDOWN_MS,
  normalizeMarketBaseUrl,
  PluginMarketRateLimitCooldownError,
  PluginMarketRateLimitTracker,
  extractPluginMarketRateLimitInfo,
  runWithPluginMarketRateLimitHooks,
  type PluginMarketRateLimitEvent,
  type PluginMarketRateLimitHooks,
} from '../../../desktop/src/main/plugin-market/rateLimit.js';
import type { InstallOrUpdateHostMarketPackageOptions, HostMarketGhostCommitEvidence } from './runtime.js';

export interface HostPluginMarketOwner {
  mode: 'cloud' | 'local';
  dataOwnerId: string | null;
  generation: number;
}

export interface HostPluginMarketRuntime {
  manager: Pick<GhostManager, 'list' | 'listAsync' | 'inspect'>;
  current(): boolean;
  isAvailableForSession(id: string): boolean;
  isPluginBusy(id: string): boolean;
  installOrUpdateMarketPackage(
    options: InstallOrUpdateHostMarketPackageOptions,
  ): Promise<{ ghost: InstalledGhost; evidence: HostMarketGhostCommitEvidence }>;
  identity: {
    ledger: PluginMarketLedger;
    readInstalledManifestIdentity(ghost: InstalledGhost): InstalledMarketManifestIdentity | null;
    readInstalledManifestIdentityAsync(ghost: InstalledGhost): Promise<InstalledMarketManifestIdentity | null>;
  };
}

export interface HostPluginMarketDeps {
  api: PluginMarketApi;
  endpoint: () => string;
  runtime: HostPluginMarketRuntime;
  getOwner: () => HostPluginMarketOwner;
  getUser: () => AuthUser | null;
  isBoundaryPending: () => boolean;
  isProfileHeld: () => boolean;
  hasRunningTurns: () => boolean;
  downloadRequest?: DownloadRequest;
  downloader?: (opts: DownloadOptions) => Promise<DownloadResult>;
  allowDevelopmentObjectOrigin?: boolean | (() => boolean);
  tempDir?: () => string;
  onPluginUpdated?: (ghost: InstalledGhost) => void | Promise<void>;
  onConsentHoldsChanged?: () => void;
  onRateLimited?: (info: PluginMarketRateLimitEvent) => void;
  initialSyncDelayMs?: number | null;
  schedulerConfig?: {
    periodicBaseMs?: number;
    periodicJitterMs?: number;
    retryJitterMinMs?: number;
    retryJitterMaxMs?: number;
    maxRateLimitRetries?: number;
    now?: () => number;
    random?: () => number;
  };
  idleConfig?: {
    pollIntervalMs?: number;
    quietPeriodMs?: number;
    recentUseCooldownMs?: number;
    autonomousGraceMs?: number;
    resumeCooldownMs?: number;
    statefulSystemIdleSeconds?: number;
    readPluginLastActivityAt?: (runtimeId: string) => number | null;
    readSystemIdle?: (thresholdSeconds: number) => {
      idleState: PluginIdleSystemState;
      idleTimeSeconds: number;
    };
    now?: () => number;
  };
  log?: Logger;
}

type ServerSourceReplacementMode = 'preserve-existing-source' | 'user-requested-source-change';

type HostMarketPromptConsentPolicy = Omit<Extract<GhostInstallConsentPolicy, { mode: 'prompt' }>, 'trust'> & {
  trust?: Extract<GhostInstallConsentPolicy, { mode: 'prompt' }>['trust'];
};

type HostMarketConsentPolicy =
  | HostMarketPromptConsentPolicy
  | Extract<GhostInstallConsentPolicy, { mode: 'automatic' }>;

function toReadmeContent(
  plugin: { readme?: PluginReadmeDelivery | null },
): GhostReadmeContent | null | undefined {
  if (plugin.readme === undefined) return undefined;
  if (!plugin.readme) return null;
  return {
    path: plugin.readme.path,
    markdown: plugin.readme.markdown,
    images: Object.fromEntries(plugin.readme.images.map((image) => [image.path, image.url])),
  };
}

interface LocalInstallSnapshot {
  ghosts: InstalledGhost[];
  ghostsById: Map<string, InstalledGhost[]>;
  installations: Readonly<Record<string, PluginMarketInstallationRecord>>;
  installedRecordsByGhostId: Map<string, PluginMarketInstallationRecord[]>;
  manifestIdentityByStoragePart: Map<string, InstalledMarketManifestIdentity>;
}

interface MarketCatalog {
  plugins: VisiblePluginSummary[];
  removals: PluginRemovalNotice[];
  currentOrganization: PluginCurrentOrganization | null;
  organizationAccessError?: OrganizationPluginAccessError;
}

type PendingIdleUpgradeEntry = PluginIdleUpgradeTarget & {
  owner: HostPluginMarketOwner;
  pluginId: string;
  summary: VisiblePluginSummary;
};

class SilentUpgradeBusyError extends Error {}

const AUTOMATIC_UPGRADE_RETRY_BASE_MS = 5 * 60 * 1_000;
const AUTOMATIC_UPGRADE_RETRY_MAX_MS = 6 * 60 * 60 * 1_000;
const DEFAULT_INITIAL_SYNC_DELAY_MS = 15_000;

function ownerKey(owner: HostPluginMarketOwner): string {
  return JSON.stringify([owner.mode, owner.dataOwnerId, owner.generation]);
}

function rateLimitOwnerKey(owner: HostPluginMarketOwner): string {
  return `${owner.mode}:${owner.dataOwnerId ?? 'none'}`;
}

function visiblePluginsForOwner(
  owner: HostPluginMarketOwner,
  plugins: readonly VisiblePluginSummary[],
): VisiblePluginSummary[] {
  return owner.mode === 'local'
    ? plugins.filter((plugin) => plugin.scope === 'public')
    : [...plugins];
}

function requirePluginVisibleForOwner(
  owner: HostPluginMarketOwner,
  plugin: VisiblePluginSummary | VisiblePluginDetail,
): void {
  if (owner.mode === 'local' && plugin.scope !== 'public') {
    throwIpcError('NOT_FOUND', 'Plugin is unavailable to the active account');
  }
}

function isPluginDowngrade(version: string, installed: InstalledGhost | null | undefined): boolean {
  return Boolean(installed && compareCindyVersions(version, installed.manifest.version) === -1);
}

function installedGhostMatchingMarketPlugin(
  plugin: { ghostId: string; namespace?: string | null; scope?: string },
  ghosts: readonly InstalledGhost[],
): InstalledGhost | undefined {
  if (!isValidGhostId(plugin.ghostId)) {
    return ghosts.find((ghost) => ghost.manifest.id === plugin.ghostId);
  }
  return findInstalledGhostByIdentity(
    ghosts,
    createPluginLogicalIdentity(hasDeliveryNamespace(plugin) ? plugin.namespace : null, plugin.ghostId),
  );
}

function snapshotGhost(
  local: LocalInstallSnapshot,
  plugin: { ghostId: string; namespace?: string | null; scope?: string },
): InstalledGhost | undefined {
  const ghosts = local.ghostsById.get(plugin.ghostId) ?? [];
  if (!isValidGhostId(plugin.ghostId)) return ghosts[0];
  return installedGhostMatchingMarketPlugin(plugin, ghosts);
}

function snapshotInstallation(
  local: { installations: Readonly<Record<string, PluginMarketInstallationRecord>> },
  plugin: { ghostId: string; namespace?: string | null },
): PluginMarketInstallationRecord | undefined {
  return local.installations[pluginLedgerRecordKey(plugin)];
}

function snapshotManifestIdentity(
  local: LocalInstallSnapshot,
  ghost: InstalledGhost | undefined,
): InstalledMarketManifestIdentity | null {
  if (!ghost) return null;
  return local.manifestIdentityByStoragePart.get(installedGhostStoragePart(ghost)) ?? null;
}

function serverRecordMatchesInstalledGhost(
  pluginId: string,
  ghost: InstalledGhost,
  record: PluginMarketInstallationRecord | null,
  identity: InstalledMarketManifestIdentity | null,
): boolean {
  if (
    !record?.installed ||
    (record.source !== 'market' && record.source !== 'legacy-adopted') ||
    record.pluginId !== pluginId
  ) {
    return false;
  }
  return Boolean(
    identity &&
    verifyInstalledMarketManifest(record, identity, { allowLegacyRecordWithoutDigest: true }),
  );
}

function serverRecordMatchesSummaryRoute(
  plugin: VisiblePluginSummary,
  record: PluginMarketInstallationRecord | null,
): boolean {
  return Boolean(
    record &&
    record.pluginId === plugin.id &&
    record.ghostId === plugin.ghostId &&
    record.scope === plugin.scope &&
    record.organizationId === plugin.organizationId &&
    !knownDeliveryNamespacesDiffer(record, plugin),
  );
}

function legacyOrganizationDeliveryTarget<T extends VisiblePluginSummary | VisiblePluginDetail>(
  plugin: T,
  local: LocalInstallSnapshot,
): T {
  if (hasDeliveryNamespace(plugin) || plugin.scope !== 'organization') return plugin;
  const ghosts = local.ghostsById.get(plugin.ghostId) ?? [];
  const records = local.installedRecordsByGhostId.get(plugin.ghostId) ?? [];
  const matches = records.flatMap((record) => {
    if (
      !hasDeliveryNamespace(record) || record.namespace === null ||
      (record.rawManifestSha256 === undefined && record.manifestDigest === undefined) ||
      !serverRecordMatchesSummaryRoute(plugin, record)
    ) {
      return [];
    }
    return ghosts.filter((ghost) =>
      hasDeliveryNamespace(ghost) && ghost.namespace === record.namespace &&
      installedGhostPhysicalRelId(ghost) === plugin.ghostId &&
      serverRecordMatchesInstalledGhost(plugin.id, ghost, record, snapshotManifestIdentity(local, ghost)),
    );
  });
  if (matches.length !== 1) return plugin;
  return { ...plugin, namespace: matches[0]!.namespace };
}

function validateServerInstallSource(
  plugin: VisiblePluginSummary,
  installed: InstalledGhost | null | undefined,
  record: PluginMarketInstallationRecord | null,
  mode: ServerSourceReplacementMode,
  identity: InstalledMarketManifestIdentity | null,
): boolean {
  if (!installed) return false;
  const matchesDelivery =
    serverRecordMatchesInstalledGhost(plugin.id, installed, record, identity) &&
    serverRecordMatchesSummaryRoute(plugin, record);
  const sourceChanged = !matchesDelivery && mode !== 'preserve-existing-source';
  if (!sourceChanged && !matchesDelivery) {
    throwIpcError('ALREADY_EXISTS', 'A local Plugin already uses this Plugin ID');
  }
  if (
    installed.approval.state === 'approved' &&
    isPluginDowngrade(plugin.currentRelease.version, installed) &&
    !sourceChanged
  ) {
    throwIpcError('PRECONDITION_FAILED', 'Plugin downgrade is not allowed');
  }
  return sourceChanged;
}

function recordFrom(
  plugin: VisiblePluginSummary | VisiblePluginDetail,
  identity: InstalledMarketManifestIdentity,
  serverRoot: string,
): PluginMarketInstallationRecord {
  return {
    pluginId: plugin.id,
    ghostId: plugin.ghostId,
    releaseId: plugin.currentRelease.id,
    version: plugin.currentRelease.version,
    sha256: plugin.currentRelease.sha256,
    scope: plugin.scope,
    organizationId: plugin.organizationId,
    source: 'market',
    defaultInstall: plugin.defaultInstall,
    ...(plugin.scope === 'public' && plugin.organizationAdopted === true
      ? { organizationAdopted: true as const }
      : {}),
    installed: true,
    updatedAt: new Date().toISOString(),
    manifestDigest: identity.legacyManifestDigest,
    rawManifestSha256: identity.rawManifestSha256,
    ...(serverRoot ? { serverRoot } : {}),
    ...deliveryNamespaceFields(plugin),
  };
}

function throwListedPluginUnavailable(
  organizationAccessError: OrganizationPluginAccessError | undefined,
): never {
  const code = organizationAccessError?.code;
  if (code && isPluginMarketPassthroughErrorCode(code)) {
    throwIpcError(code, 'Organization plugin catalog is unavailable');
  }
  throwIpcError('NOT_FOUND', 'Plugin is unavailable to the active account');
}

function organizationAccessErrorCode(
  error: OrganizationPluginAccessError | undefined,
  log: Logger,
): string | null {
  if (!error) return null;
  log.warn('organization plugin catalog unavailable', { code: error.code });
  return error.code;
}

/**
 * Headless Host plugin market service supporting remote browsing/installation,
 * one-time consent-gated migration, and unattended idle auto-updates.
 */
export function createHostPluginMarket(deps: HostPluginMarketDeps) {
  const log = deps.log ?? createLogger('host-plugin-market');
  const rateLimits = new PluginMarketRateLimitTracker();
  const pluginMutations = new Map<string, Promise<void>>();
  const automaticUpgradeRetries = new Map<string, { releaseKey: string; failures: number; retryAfter: number }>();
  const automaticUpgradeConsentHolds = new Map<string, { releaseKey: string; contentKey: string }>();
  let ledgerMutation: Promise<void> = Promise.resolve();
  let syncInFlight: Promise<'completed' | 'failed' | 'skipped'> | null = null;
  let lastPeriodicSyncScope: string | null = null;
  let lastPeriodicSyncAt = 0;
  let initialSyncTimer: ReturnType<typeof setTimeout> | null = null;
  let started = false;
  let disposed = false;

  const nowFn = () => deps.schedulerConfig?.now?.() ?? Date.now();
  const normalizedEndpoint = () => normalizeMarketBaseUrl(deps.endpoint());
  const allowDevObjectOrigin = () =>
    typeof deps.allowDevelopmentObjectOrigin === 'function'
      ? deps.allowDevelopmentObjectOrigin()
      : deps.allowDevelopmentObjectOrigin === true;

  const canCaptureOwner = (): boolean => {
    const owner = deps.getOwner();
    return (
      !disposed &&
      deps.runtime.current() &&
      !deps.isBoundaryPending() &&
      !deps.isProfileHeld() &&
      (owner.mode === 'cloud' || owner.mode === 'local') &&
      Boolean(owner.dataOwnerId)
    );
  };

  const captureOwner = (): HostPluginMarketOwner => {
    const owner = deps.getOwner();
    if (
      disposed ||
      !deps.runtime.current() ||
      deps.isBoundaryPending() ||
      deps.isProfileHeld() ||
      (owner.mode !== 'cloud' && owner.mode !== 'local') ||
      !owner.dataOwnerId
    ) {
      throwIpcError('PRECONDITION_FAILED', 'Plugin market requires a stable app session');
    }
    return owner;
  };

  const assertSameOwner = (expected: HostPluginMarketOwner): void => {
    const current = deps.getOwner();
    if (
      disposed ||
      !deps.runtime.current() ||
      deps.isBoundaryPending() ||
      deps.isProfileHeld() ||
      current.mode !== expected.mode ||
      current.dataOwnerId !== expected.dataOwnerId ||
      current.generation !== expected.generation
    ) {
      throwIpcError('PRECONDITION_FAILED', 'The active account changed during the Plugin operation');
    }
  };

  const assertEndpointUnchanged = (expectedEndpoint: string): void => {
    if (normalizedEndpoint() !== expectedEndpoint) {
      throwIpcError('PRECONDITION_FAILED', 'Plugin market endpoint changed');
    }
  };

  const requireConfigured = (): string => {
    const endpoint = normalizedEndpoint();
    if (!endpoint) throwIpcError('UNSUPPORTED_CAPABILITY', 'Plugin market endpoint is unavailable');
    return endpoint;
  };

  const trustedOrganizationNamespace = (
    plugin: VisiblePluginSummary | VisiblePluginDetail,
    owner: HostPluginMarketOwner,
  ): string | undefined => {
    const user = deps.getUser();
    if (
      owner.mode !== 'cloud' ||
      deps.isBoundaryPending() ||
      !user ||
      user.id !== owner.dataOwnerId ||
      user.membershipKind !== 'org' ||
      user.orgId !== plugin.organizationId ||
      !isValidPluginNamespace(user.orgSlug)
    ) {
      return undefined;
    }
    return user.orgSlug;
  };

  const organizationDeliveryTarget = <T extends VisiblePluginSummary | VisiblePluginDetail>(
    plugin: T,
    local: LocalInstallSnapshot,
    owner: HostPluginMarketOwner,
  ): T => {
    const target = legacyOrganizationDeliveryTarget(plugin, local);
    if (
      hasDeliveryNamespace(target) ||
      target.scope !== 'organization' ||
      local.ghosts.some((ghost) => ghost.manifest.id === target.ghostId && !hasDeliveryNamespace(ghost))
    ) {
      return target;
    }
    const namespace = trustedOrganizationNamespace(target, owner);
    if (namespace === undefined) return target;
    const resolved = { ...target, namespace };
    const installed = snapshotGhost(local, resolved);
    if (installed && installedGhostPhysicalRelId(installed) === target.ghostId) return target;
    return resolved;
  };

  const withMutation = async <T>(pluginId: string, fn: () => Promise<T>): Promise<T> => {
    const prev = pluginMutations.get(pluginId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const mine = prev.then(() => gate);
    pluginMutations.set(pluginId, mine);
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (pluginMutations.get(pluginId) === mine) pluginMutations.delete(pluginId);
    }
  };

  const withLedgerMutation = async <T>(expectedOwner: HostPluginMarketOwner, fn: () => T): Promise<T> => {
    const run = async () => {
      assertSameOwner(expectedOwner);
      return fn();
    };
    const next = ledgerMutation.then(run, run);
    ledgerMutation = next.then(() => undefined, () => undefined);
    return next;
  };

  const buildLocalInstallSnapshot = (
    ghosts: InstalledGhost[],
    installations: Readonly<Record<string, PluginMarketInstallationRecord>>,
    identities: Map<string, InstalledMarketManifestIdentity>,
  ): LocalInstallSnapshot => {
    const ghostsById = new Map<string, InstalledGhost[]>();
    for (const ghost of ghosts) {
      const bucket = ghostsById.get(ghost.manifest.id) ?? [];
      bucket.push(ghost);
      ghostsById.set(ghost.manifest.id, bucket);
    }
    const installedRecordsByGhostId = new Map<string, PluginMarketInstallationRecord[]>();
    for (const record of Object.values(installations)) {
      if (!record.installed) continue;
      const bucket = installedRecordsByGhostId.get(record.ghostId) ?? [];
      bucket.push(record);
      installedRecordsByGhostId.set(record.ghostId, bucket);
    }
    return {
      ghosts,
      ghostsById,
      installations,
      installedRecordsByGhostId,
      manifestIdentityByStoragePart: identities,
    };
  };

  const readLocalInstallSnapshotSync = (): LocalInstallSnapshot => {
    const ghosts = deps.runtime.manager.list();
    const installations = deps.runtime.identity.ledger.read().installations;
    const identities = new Map<string, InstalledMarketManifestIdentity>();
    for (const ghost of ghosts) {
      const identity = deps.runtime.identity.readInstalledManifestIdentity(ghost);
      if (identity) identities.set(installedGhostStoragePart(ghost), identity);
    }
    return buildLocalInstallSnapshot(ghosts, installations, identities);
  };

  const readLocalInstallSnapshotAsync = async (owner: HostPluginMarketOwner): Promise<LocalInstallSnapshot> => {
    await deps.runtime.identity.ledger.recoverInterruptedWriteAsync(() => assertSameOwner(owner));
    const ghosts = await deps.runtime.manager.listAsync();
    assertSameOwner(owner);
    const installations = deps.runtime.identity.ledger.read().installations;
    const identities = new Map<string, InstalledMarketManifestIdentity>();
    for (const ghost of ghosts) {
      const identity = await deps.runtime.identity.readInstalledManifestIdentityAsync(ghost);
      if (identity) identities.set(installedGhostStoragePart(ghost), identity);
    }
    assertSameOwner(owner);
    return buildLocalInstallSnapshot(ghosts, installations, identities);
  };

  const serverMarketBinding = (
    plugin: VisiblePluginSummary,
    local: LocalInstallSnapshot,
    owner: HostPluginMarketOwner,
  ) => {
    const target = organizationDeliveryTarget(plugin, local, owner);
    const ghost = snapshotGhost(local, target);
    const record = snapshotInstallation(local, target);
    const identity = snapshotManifestIdentity(local, ghost);
    const matchesUpdateRoute = Boolean(
      ghost &&
      serverRecordMatchesInstalledGhost(plugin.id, ghost, record ?? null, identity) &&
      serverRecordMatchesSummaryRoute(plugin, record ?? null),
    );
    const conflict = Boolean(
      (ghost && !matchesUpdateRoute) ||
      (!hasDeliveryNamespace(plugin) &&
        plugin.scope === 'organization' &&
        local.ghosts.some(
          (candidate) =>
            candidate.manifest.id === plugin.ghostId &&
            hasDeliveryNamespace(candidate) &&
            candidate.namespace !== null,
        ) &&
        target === plugin),
    );
    const installState: PluginMarketItem['installState'] = conflict
      ? 'conflict'
      : !matchesUpdateRoute
        ? 'not-installed'
        : isPluginDowngrade(plugin.currentRelease.version, ghost)
          ? 'installed'
          : record?.releaseId === plugin.currentRelease.id
            ? 'installed'
            : 'update-available';
    const projectedTarget =
      matchesUpdateRoute &&
      !hasDeliveryNamespace(target) &&
      target.scope !== 'organization' &&
      ghost &&
      hasDeliveryNamespace(ghost) &&
      ghost.namespace === null
        ? { ...target, namespace: null }
        : target;
    return { target: projectedTarget, ghost, record, matchesUpdateRoute, installState };
  };

  const retryKeyFor = (owner: HostPluginMarketOwner, pluginId: string): string =>
    [owner.mode, owner.dataOwnerId ?? '', pluginId].join('\u0000');

  const withUpdateConsentHolds = (items: PluginMarketItem[], owner: HostPluginMarketOwner): PluginMarketItem[] => {
    if (automaticUpgradeConsentHolds.size === 0) return items;
    return items.map((item) => {
      if (item.installState !== 'update-available') return item;
      const held = automaticUpgradeConsentHolds.get(retryKeyFor(owner, item.pluginId));
      if (held?.releaseKey !== item.releaseId) return item;
      return { ...item, updateRequiresConsent: true as const };
    });
  };

  const toItem = (
    plugin: VisiblePluginSummary & Pick<PluginMarketItem, 'sortValue'>,
    local: LocalInstallSnapshot,
    owner: HostPluginMarketOwner,
    serverRoot: string,
  ): PluginMarketItem => {
    const { target, ghost, matchesUpdateRoute, installState } = serverMarketBinding(plugin, local, owner);
    const author = plugin.displayAuthor === undefined ? plugin.author : plugin.displayAuthor;
    const ownerDigest = crypto.createHash('sha256').update(ownerKey(owner)).digest('hex');
    const retryKey = retryKeyFor(owner, plugin.id);
    const held = automaticUpgradeConsentHolds.get(retryKey);
    const needsConsent =
      installState === 'update-available' && held?.releaseKey === plugin.currentRelease.id;
    return {
      ...(plugin.usageStatistics ? { usageStatistics: plugin.usageStatistics } : {}),
      ...(plugin.downloadStatistics ? { downloadStatistics: plugin.downloadStatistics } : {}),
      ...(plugin.ratingStatistics ? { ratingStatistics: plugin.ratingStatistics } : {}),
      ...(serverRoot ? { reviewSource: { serverRoot, ownerKey: ownerDigest } } : {}),
      ...(plugin.sortValue === undefined ? {} : { sortValue: plugin.sortValue }),
      pluginId: plugin.id,
      ghostId: plugin.ghostId,
      ...deliveryNamespaceFields(target),
      name: plugin.name,
      description: plugin.description,
      author,
      ...(plugin.scope === 'public' && plugin.marketCategory ? { marketCategory: plugin.marketCategory } : {}),
      ...(plugin.scope === 'public' && plugin.publisherKind !== undefined
        ? { publisherKind: plugin.publisherKind }
        : {}),
      scope: plugin.scope,
      organizationId: plugin.organizationId,
      defaultInstall: plugin.defaultInstall,
      ...(plugin.scope === 'public' && plugin.organizationAdopted === true
        ? { organizationAdopted: true as const }
        : {}),
      releaseId: plugin.currentRelease.id,
      version: plugin.currentRelease.version,
      sizeBytes: plugin.currentRelease.sizeBytes,
      publishedAt: plugin.currentRelease.publishedAt,
      icon: plugin.currentRelease.icon,
      installState,
      enabled: matchesUpdateRoute ? (ghost?.enabled ?? null) : null,
      sourceType: 'server',
      sourceMarketName: null,
      ...(needsConsent ? { updateRequiresConsent: true as const } : {}),
    };
  };

  const recordCaughtRateLimit = (
    owner: HostPluginMarketOwner,
    error: unknown,
    fallbackBaseUrl: string,
  ): PluginMarketRateLimitEvent | null => {
    const info = extractPluginMarketRateLimitInfo(error);
    if (!info.isRateLimited) return null;
    if (info.suppressedByCooldown && info.retryAt !== undefined) {
      return { retryAt: info.retryAt, suppressedByCooldown: true };
    }
    const recorded = rateLimits.record(
      rateLimitOwnerKey(owner),
      info.servedBaseUrl ?? fallbackBaseUrl,
      info.retryAt,
    );
    return {
      retryAt: recorded ?? (nowFn() + DEFAULT_PLUGIN_MARKET_RATE_LIMIT_COOLDOWN_MS),
      suppressedByCooldown: false,
    };
  };

  const rateLimitHooks = (owner: HostPluginMarketOwner, enforceCooldown: boolean): PluginMarketRateLimitHooks => ({
    beforeHop: (resolvedBaseUrl) => {
      if (!enforceCooldown) return;
      const until = rateLimits.getActiveCooldown(rateLimitOwnerKey(owner), resolvedBaseUrl);
      if (until !== null) {
        throw new PluginMarketRateLimitCooldownError(until, resolvedBaseUrl);
      }
    },
    onRateLimited: ({ retryAt, servedBaseUrl }) => {
      rateLimits.record(rateLimitOwnerKey(owner), servedBaseUrl, retryAt);
    },
  });

  const shouldDeferAutomaticUpgrade = (retryKey: string, releaseKey: string): boolean => {
    const state = automaticUpgradeRetries.get(retryKey);
    if (!state) return false;
    if (state.releaseKey !== releaseKey) {
      automaticUpgradeRetries.delete(retryKey);
      return false;
    }
    return nowFn() < state.retryAfter;
  };

  const recordAutomaticUpgradeFailure = (retryKey: string, releaseKey: string) => {
    const previous = automaticUpgradeRetries.get(retryKey);
    const failures = previous?.releaseKey === releaseKey ? previous.failures + 1 : 1;
    const delay = Math.min(
      AUTOMATIC_UPGRADE_RETRY_BASE_MS * 2 ** Math.min(failures - 1, 16),
      AUTOMATIC_UPGRADE_RETRY_MAX_MS,
    );
    const state = { releaseKey, failures, retryAfter: nowFn() + delay };
    automaticUpgradeRetries.set(retryKey, state);
    return state;
  };

  const clearAutomaticUpgradeFailure = (retryKey: string, releaseKey?: string): void => {
    const state = automaticUpgradeRetries.get(retryKey);
    if (!state) return;
    if (!releaseKey || state.releaseKey === releaseKey) {
      automaticUpgradeRetries.delete(retryKey);
    }
  };

  const holdAutomaticUpgradeForConsent = (retryKey: string, releaseKey: string, contentKey: string): void => {
    const held = automaticUpgradeConsentHolds.get(retryKey);
    if (held?.releaseKey === releaseKey && held.contentKey === contentKey) return;
    automaticUpgradeConsentHolds.set(retryKey, { releaseKey, contentKey });
    deps.onConsentHoldsChanged?.();
  };

  const isAutomaticUpgradeHeldForConsent = (
    retryKey: string,
    releaseKey: string,
    contentKey: string,
  ): boolean => {
    const held = automaticUpgradeConsentHolds.get(retryKey);
    if (held === undefined) return false;
    if (held.releaseKey === releaseKey && held.contentKey === contentKey) return true;
    automaticUpgradeConsentHolds.delete(retryKey);
    return false;
  };

  const resolveSummary = async (pluginId: string): Promise<MarketCatalog> => {
    const result = await deps.api.resolve([{ key: 'selected', pluginId }]);
    return {
      plugins: result.results.flatMap((row) => (row.status === 'available' ? [row.plugin] : [])),
      removals: result.removals,
      currentOrganization: result.currentOrganization,
      ...(result.organizationAccessError ? { organizationAccessError: result.organizationAccessError } : {}),
    };
  };

  const resolveInstalledCatalog = async (
    owner: HostPluginMarketOwner,
    local: LocalInstallSnapshot,
    enforceCooldown: boolean,
  ): Promise<MarketCatalog> => {
    const serverRoot = requireConfigured();
    if (enforceCooldown) {
      const until = rateLimits.getActiveCooldown(rateLimitOwnerKey(owner), serverRoot);
      if (until !== null) {
        throw new PluginMarketRateLimitCooldownError(until, serverRoot);
      }
    }
    const targets = new Map<string, PluginResolveTarget>();
    for (const record of Object.values(local.installations)) {
      if (!record.installed || (record.source !== 'market' && record.source !== 'legacy-adopted')) continue;
      if (!isValidPluginResourceId(record.pluginId)) continue;
      targets.set(record.pluginId, { key: record.pluginId, pluginId: record.pluginId });
    }
    for (const ghost of local.ghosts) {
      if (ghost.builtin || ghost.namespace === LOCAL_PLUGIN_NAMESPACE) continue;
      const namespace = ghost.namespace ?? null;
      const key = JSON.stringify([ghost.manifest.id, namespace]);
      if (![...local.installedRecordsByGhostId.get(ghost.manifest.id) ?? []].some(r => (r.namespace ?? null) === namespace)) {
        targets.set(key, { key, ghostId: ghost.manifest.id, namespace });
      }
    }
    if (targets.size === 0) {
      return { plugins: [], removals: [], currentOrganization: null };
    }
    const entries = [...targets.values()].map((target, index) => ({ ...target, key: String(index) }));
    const plugins = new Map<string, VisiblePluginSummary>();
    const removals = new Map<string, PluginRemovalNotice>();
    let currentOrganization: PluginCurrentOrganization | null = null;
    let organizationAccessError: OrganizationPluginAccessError | undefined;

    await runWithPluginMarketRateLimitHooks(rateLimitHooks(owner, enforceCooldown), async () => {
      for (let offset = 0; offset < entries.length; offset += 100) {
        const result = await deps.api.resolve(entries.slice(offset, offset + 100));
        assertSameOwner(owner);
        currentOrganization ??= result.currentOrganization;
        organizationAccessError ??= result.organizationAccessError;
        for (const row of result.results) {
          if (row.status === 'available') plugins.set(row.plugin.id, row.plugin);
        }
        for (const notice of result.removals) {
          removals.set(notice.pluginId, notice);
        }
      }
    });

    return {
      plugins: [...plugins.values()],
      removals: [...removals.values()].filter((notice) => !plugins.has(notice.pluginId)),
      currentOrganization,
      ...(organizationAccessError ? { organizationAccessError } : {}),
    };
  };

  /**
   * Shared verified download, inspection, consent evaluation, and atomic install/update
   * pipeline used by both interactive remote installs and idle background updates.
   */
  const downloadAndCommitPackage = async (
    pluginInput: VisiblePluginDetail,
    owner: HostPluginMarketOwner,
    serverRoot: string,
    options: {
      consentPolicy: HostMarketConsentPolicy;
      sourceReplacementMode: ServerSourceReplacementMode;
      expectedInstalled: boolean;
      expectedInstalledApproval?: string;
      beforeRuntimeStopInLock?: () => void;
      beforeCommitInLock?: () => void;
      assertCurrent?: () => void;
      remoteOperation?: { operationId: string; controller: string };
    },
  ): Promise<InstalledGhost> => {
    assertSameOwner(owner);
    assertEndpointUnchanged(serverRoot);
    if (owner.mode === 'local' && pluginInput.scope !== 'public') {
      throwIpcError('PERMISSION_DENIED', 'Local mode can only access public Plugins');
    }
    const local = await readLocalInstallSnapshotAsync(owner);
    assertSameOwner(owner);
    const plugin = organizationDeliveryTarget(pluginInput, local, owner);
    const admission = validateNormalizedGhostManifest(plugin.currentRelease.manifest);
    if (!admission.ok) {
      throwIpcError('GHOST_FILE_INVALID', 'This Plugin manifest is not supported');
    }
    const brokerPortError = ghostBrokerRedirectPortInstallError(admission.manifest);
    if (brokerPortError) {
      throwIpcError(brokerPortError.code, brokerPortError.reason);
    }

    const existing = snapshotGhost(local, plugin);
    const currentRecord = snapshotInstallation(local, plugin) ?? null;
    if (Boolean(existing) !== options.expectedInstalled) {
      throwIpcError('PRECONDITION_FAILED', 'Plugin installation presence changed');
    }
    const sourceChanged = validateServerInstallSource(
      plugin,
      existing,
      currentRecord,
      options.sourceReplacementMode,
      snapshotManifestIdentity(local, existing),
    );
    if (sourceChanged) {
      throwIpcError(
        'UNSUPPORTED_CAPABILITY',
        'Replacing a plugin from a different source is not supported on headless Host; uninstall the conflicting plugin first',
      );
    }
    if (existing) {
      if (!options.expectedInstalledApproval) {
        throwIpcError('PRECONDITION_FAILED', 'Plugin approval state was not bound to the market update');
      }
      if (ghostInstallApprovalToken(existing.approval) !== options.expectedInstalledApproval) {
        throwIpcError('PRECONDITION_FAILED', 'Plugin approval state changed during the update');
      }
    }

    const download = await deps.api.download(plugin.id, plugin.currentRelease.id);
    assertSameOwner(owner);
    assertEndpointUnchanged(serverRoot);
    options.assertCurrent?.();
    if (
      download.sha256 !== plugin.currentRelease.sha256 ||
      download.sizeBytes !== plugin.currentRelease.sizeBytes ||
      !downloadIdentityMatchesPlugin(download, pluginInput)
    ) {
      throwIpcError('PRECONDITION_FAILED', 'Plugin release metadata changed');
    }
    const expiresAt = Date.parse(download.expiresAt);
    if (!Number.isFinite(expiresAt) || expiresAt <= nowFn()) {
      throwIpcError('GHOST_DOWNLOAD_AUTHORIZATION_EXPIRED', 'Plugin download authorization expired');
    }

    const tempDir = deps.tempDir?.() ?? os.tmpdir();
    const tempPath = path.join(tempDir, `cindy-plugin-${plugin.id}-${crypto.randomUUID()}.cindy`);
    try {
      const urlOptions = developmentPluginObjectUrlOptions(serverRoot, allowDevObjectOrigin());
      await downloadVerifiedPluginCore(download.url, download, tempPath, {
        urlOptions,
        request: deps.downloadRequest,
        downloader: deps.downloader,
      });
      assertSameOwner(owner);
      assertEndpointUnchanged(serverRoot);
      options.assertCurrent?.();

      const inspected = await deps.runtime.manager.inspect(tempPath, 'stored-release');
      assertSameOwner(owner);
      if ('rejection' in inspected) {
        throwIpcError('GHOST_FILE_INVALID', inspected.rejection.reason);
      }
      if (
        inspected.canonicalManifest.id !== plugin.ghostId ||
        inspected.canonicalManifest.version !== plugin.currentRelease.version ||
        inspected.packageSha256 !== plugin.currentRelease.sha256
      ) {
        throwIpcError('GHOST_FILE_INVALID', 'Downloaded Plugin package identity changed');
      }

      const freshLocal = readLocalInstallSnapshotSync();
      const consentInstalled = snapshotGhost(freshLocal, plugin);
      const consentPolicy: GhostInstallConsentPolicy =
        options.consentPolicy.mode === 'prompt'
          ? {
              ...options.consentPolicy,
              trust: inspected.trust.level,
              ...(sourceChanged ? { force: true, freshGrant: true, originSourceChanged: true as const } : {}),
            }
          : { mode: 'automatic' };

      const consent: GhostInstallConsentDecision = await obtainGhostInstallConsent(
        consentPolicy,
        consentInstalled,
        inspected.manifest,
        inspected.packageSha256,
      );
      assertSameOwner(owner);
      options.assertCurrent?.();

      const marketNamespace = hasDeliveryNamespace(plugin) ? plugin.namespace : null;
      const { ghost: installed } = await deps.runtime.installOrUpdateMarketPackage({
        file: tempPath,
        ghostId: plugin.ghostId,
        version: plugin.currentRelease.version,
        pluginId: plugin.id,
        namespace: marketNamespace,
        expectedPackageSha256: plugin.currentRelease.sha256,
        consent,
        sourceChanged,
        expectedInstalledApproval: options.expectedInstalledApproval,
        officialCindyGithub: plugin.ghostId === 'cindy-github' && plugin.scope === 'public' && plugin.namespace == null,
        pendingMarketRecord: {
          scope: plugin.scope,
          organizationId: plugin.organizationId ?? null,
          source: 'market',
          installed: true,
          sha256: plugin.currentRelease.sha256,
        },
        beforeRuntimeStopInLock: options.beforeRuntimeStopInLock,
        beforeCommitInLock: options.beforeCommitInLock,
        assertCurrent: () => {
          assertSameOwner(owner);
          assertEndpointUnchanged(serverRoot);
          options.assertCurrent?.();
        },
        afterCommitInLock: async (_committed, evidence) => {
          const manifestIdentity: InstalledMarketManifestIdentity = {
            manifest: evidence.canonicalManifest,
            rawManifestSha256: evidence.rawManifestSha256,
            legacyManifestDigest: evidence.legacyManifestDigest,
            legacyManifestDigests: [],
          };
          await withLedgerMutation(owner, () => {
            const next = recordFrom(plugin, manifestIdentity, serverRoot);
            deps.runtime.identity.ledger.upsertInstallation(next);
          });
        },
      });
      return installed;
    } finally {
      await fs.rm(tempPath, { force: true }).catch(() => undefined);
    }
  };

  let idleCoordinator: PluginIdleUpgradeCoordinator<PendingIdleUpgradeEntry> | null = null;

  const isPluginOrHostBusy = (runtimeId: string): boolean =>
    deps.runtime.isPluginBusy(runtimeId) ||
    countRunningPluginEngineTurns(runtimeId) > 0 ||
    deps.hasRunningTurns();

  const applySingleAutomaticUpgrade = async (
    summary: VisiblePluginSummary,
    owner: HostPluginMarketOwner,
    serverRoot: string,
    local: LocalInstallSnapshot,
    trigger: PluginIdleUpgradeTrigger,
    onRateLimited?: (info: PluginMarketRateLimitEvent) => void,
  ): Promise<'updated' | 'skipped' | 'deferred-idle' | 'rate-limited' | 'failed'> => {
    const binding = serverMarketBinding(summary, local, owner);
    const { target, ghost, record, installState } = binding;
    const retryKey = retryKeyFor(owner, summary.id);
    const releaseKey = summary.currentRelease.id;

    if (
      !ghost ||
      !record ||
      (record.source !== 'market' && record.source !== 'legacy-adopted') ||
      installState !== 'update-available' ||
      (compareCindyVersions(summary.currentRelease.version, ghost.manifest.version) ?? 0) <= 0
    ) {
      idleCoordinator?.resolve(retryKey);
      return 'skipped';
    }
    if (record.serverRoot && normalizeMarketBaseUrl(record.serverRoot) !== serverRoot) {
      idleCoordinator?.resolve(retryKey);
      return 'skipped';
    }
    if (
      ghost.approval.state !== 'approved' ||
      shouldDeferAutomaticUpgrade(retryKey, releaseKey) ||
      isAutomaticUpgradeHeldForConsent(retryKey, releaseKey, releaseKey) ||
      !deps.runtime.isAvailableForSession(summary.ghostId)
    ) {
      idleCoordinator?.resolve(retryKey);
      return 'skipped';
    }

    const runtimeId = installedGhostStoragePart(ghost);
    const statefulPlugin = isStatefulPluginForIdleUpdate(ghost.manifest);
    if (idleCoordinator) {
      const reason = await idleCoordinator.evaluateAsync({ runtimeId, statefulPlugin }, trigger);
      if (reason !== null) {
        idleCoordinator.defer({
          key: retryKey,
          ownerKey: ownerKey(owner),
          owner,
          runtimeId,
          statefulPlugin,
          pluginId: summary.id,
          summary,
        });
        log.debug?.('automatic Plugin update deferred until idle', {
          pluginId: summary.id,
          releaseId: releaseKey,
          reason,
          trigger,
        });
        return 'deferred-idle';
      }
    } else if (isPluginOrHostBusy(runtimeId)) {
      return 'deferred-idle';
    }

    try {
      let updatedGhost: InstalledGhost | null = null;
      await withMutation(summary.id, async () => {
        assertSameOwner(owner);
        assertEndpointUnchanged(serverRoot);
        const freshLocal = readLocalInstallSnapshotSync();
        const fresh = serverMarketBinding(summary, freshLocal, owner);
        if (
          !fresh.ghost ||
          !fresh.record ||
          (fresh.record.source !== 'market' && fresh.record.source !== 'legacy-adopted') ||
          fresh.installState !== 'update-available' ||
          (compareCindyVersions(summary.currentRelease.version, fresh.ghost.manifest.version) ?? 0) <= 0
        ) {
          return;
        }
        if (fresh.ghost.approval.state !== 'approved') {
          log.warn('automatic Plugin update skipped for unapproved install', {
            pluginId: summary.id,
            approvalState: fresh.ghost.approval.state,
          });
          return;
        }
        if (isPluginOrHostBusy(runtimeId)) {
          throw new SilentUpgradeBusyError('Plugin or host runtime is busy');
        }
        const detail = await deps.api.detail(summary.id);
        assertSameOwner(owner);
        assertEndpointUnchanged(serverRoot);
        assertDetailMatchesSummary(summary, detail);
        const assertIdleInLock = () => {
          assertSameOwner(owner);
          assertEndpointUnchanged(serverRoot);
          if (isPluginOrHostBusy(runtimeId)) {
            throw new SilentUpgradeBusyError('Plugin or host runtime became busy before upgrade commit');
          }
        };
        updatedGhost = await downloadAndCommitPackage(detail, owner, serverRoot, {
          consentPolicy: { mode: 'automatic' },
          sourceReplacementMode: 'preserve-existing-source',
          expectedInstalled: true,
          expectedInstalledApproval: ghostInstallApprovalToken(fresh.ghost.approval),
          beforeCommitInLock: assertIdleInLock,
          beforeRuntimeStopInLock: assertIdleInLock,
        });
      });

      clearAutomaticUpgradeFailure(retryKey, releaseKey);
      automaticUpgradeConsentHolds.delete(retryKey);
      idleCoordinator?.resolve(retryKey);
      if (updatedGhost) {
        log.info('automatic Plugin update applied', {
          pluginId: summary.id,
          ghostId: summary.ghostId,
          previousVersion: ghost.manifest.version,
          nextVersion: (updatedGhost as InstalledGhost).manifest.version,
        });
        await Promise.resolve(deps.onPluginUpdated?.(updatedGhost)).catch((error) => {
          log.warn('post-update hook failed', {
            pluginId: summary.id,
            error: error instanceof Error ? error.message : String(error),
          });
        });
        return 'updated';
      }
      return 'skipped';
    } catch (error) {
      const rateLimit = recordCaughtRateLimit(owner, error, serverRoot);
      if (rateLimit) {
        onRateLimited?.(rateLimit);
        return 'rate-limited';
      }
      if (isGhostInstallConsentRequiredError(error)) {
        holdAutomaticUpgradeForConsent(retryKey, releaseKey, releaseKey);
        idleCoordinator?.resolve(retryKey);
        log.info('automatic Plugin update awaits user confirmation of new permissions', {
          pluginId: summary.id,
          releaseId: releaseKey,
          addedPermissions: error.facts.kind === 'update' ? error.facts.added.map((item) => item.key) : [],
        });
        return 'skipped';
      }
      if (error instanceof SilentUpgradeBusyError) {
        idleCoordinator?.defer({
          key: retryKey,
          ownerKey: ownerKey(owner),
          owner,
          runtimeId,
          statefulPlugin,
          pluginId: summary.id,
          summary,
        });
        return 'deferred-idle';
      }
      idleCoordinator?.resolve(retryKey);
      const retry = recordAutomaticUpgradeFailure(retryKey, releaseKey);
      log.warn('automatic Plugin update failed', {
        pluginId: summary.id,
        releaseId: releaseKey,
        failures: retry.failures,
        retryAfter: new Date(retry.retryAfter).toISOString(),
        error: error instanceof Error ? error.message : String(error),
      });
      return 'failed';
    }
  };

  const drainIdleUpgrades = async (entries: readonly PendingIdleUpgradeEntry[]): Promise<void> => {
    for (const entry of entries) {
      if (!canCaptureOwner()) return;
      const serverRoot = normalizedEndpoint();
      if (!serverRoot) return;
      let owner: HostPluginMarketOwner;
      try {
        owner = captureOwner();
      } catch {
        return;
      }
      if (ownerKey(owner) !== entry.ownerKey) {
        idleCoordinator?.notifyOwnerChanged();
        return;
      }
      const activeCooldown = rateLimits.getActiveCooldown(rateLimitOwnerKey(owner), serverRoot);
      if (activeCooldown !== null) continue;
      let local: LocalInstallSnapshot;
      try {
        local = await readLocalInstallSnapshotAsync(owner);
      } catch {
        return;
      }
      const currentState = serverMarketBinding(entry.summary, local, owner).installState;
      if (currentState !== 'update-available') {
        idleCoordinator?.resolve(entry.key);
        continue;
      }
      await applySingleAutomaticUpgrade(
        entry.summary,
        owner,
        serverRoot,
        local,
        'idle-drain',
        deps.onRateLimited,
      );
    }
  };

  idleCoordinator = new PluginIdleUpgradeCoordinator<PendingIdleUpgradeEntry>({
    readSyncGlobalBusy: () => deps.hasRunningTurns(),
    readAsyncGlobalBusy: async () => deps.hasRunningTurns(),
    readPluginBusy: (runtimeId) => deps.runtime.isPluginBusy(runtimeId) || countRunningPluginEngineTurns(runtimeId) > 0,
    readPluginLastActivityAt: deps.idleConfig?.readPluginLastActivityAt ?? (() => null),
    readSystemIdle:
      deps.idleConfig?.readSystemIdle ??
      ((thresholdSeconds) => ({ idleState: 'idle', idleTimeSeconds: thresholdSeconds })),
    currentOwnerKey: () => (canCaptureOwner() ? ownerKey(deps.getOwner()) : null),
    drainReady: drainIdleUpgrades,
    ...(deps.idleConfig?.pollIntervalMs !== undefined ? { pollIntervalMs: deps.idleConfig.pollIntervalMs } : {}),
    ...(deps.idleConfig?.quietPeriodMs !== undefined ? { quietPeriodMs: deps.idleConfig.quietPeriodMs } : {}),
    ...(deps.idleConfig?.recentUseCooldownMs !== undefined
      ? { recentUseCooldownMs: deps.idleConfig.recentUseCooldownMs }
      : {}),
    ...(deps.idleConfig?.autonomousGraceMs !== undefined
      ? { autonomousGraceMs: deps.idleConfig.autonomousGraceMs }
      : {}),
    ...(deps.idleConfig?.resumeCooldownMs !== undefined
      ? { resumeCooldownMs: deps.idleConfig.resumeCooldownMs }
      : {}),
    ...(deps.idleConfig?.statefulSystemIdleSeconds !== undefined
      ? { statefulSystemIdleSeconds: deps.idleConfig.statefulSystemIdleSeconds }
      : {}),
    ...(deps.idleConfig?.now ? { now: deps.idleConfig.now } : {}),
    log,
  });

  const syncNow = async (
    trigger: PluginMarketRetryTrigger | PluginIdleUpgradeTrigger = 'periodic',
  ): Promise<'completed' | 'failed' | 'skipped'> => {
    if (syncInFlight) return syncInFlight;
    const run = async (): Promise<'completed' | 'failed' | 'skipped'> => {
      if (!canCaptureOwner()) return 'skipped';
      const serverRoot = normalizedEndpoint();
      if (!serverRoot) return 'skipped';
      const owner = captureOwner();
      let rateLimitEvent: PluginMarketRateLimitEvent | null = null;
      try {
        await yieldToEventLoop();
        assertSameOwner(owner);
        const local = await readLocalInstallSnapshotAsync(owner);
        const catalog = await resolveInstalledCatalog(owner, local, true);
        let refreshedLocal = local;
        let allOk = true;
        for (const summary of visiblePluginsForOwner(owner, catalog.plugins)) {
          assertSameOwner(owner);
          assertEndpointUnchanged(serverRoot);
          const outcome = await applySingleAutomaticUpgrade(
            summary,
            owner,
            serverRoot,
            refreshedLocal,
            trigger === 'owner-ready' || trigger === 'periodic' || trigger === 'resume'
              ? trigger
              : 'background',
            (info) => {
              rateLimitEvent = info;
              deps.onRateLimited?.(info);
            },
          );
          if (outcome === 'updated') {
            refreshedLocal = await readLocalInstallSnapshotAsync(owner);
          } else if (outcome === 'rate-limited') {
            allOk = false;
            break;
          } else if (outcome === 'failed') {
            allOk = false;
          }
        }
        const scope = ownerKey(owner);
        if (allOk) {
          scheduler.recordSyncCompleted(scope);
          return 'completed';
        }
        if (rateLimitEvent) {
          const event: PluginMarketRateLimitEvent = rateLimitEvent;
          scheduler.scheduleRateLimitRetry(
            scope,
            event.retryAt,
            trigger === 'owner-ready' || trigger === 'resume' ? trigger : 'periodic',
            { suppressedByCooldown: event.suppressedByCooldown },
          );
        } else {
          scheduler.recordSyncNonRateLimitOutcome(scope);
        }
        return 'failed';
      } catch (error) {
        const rateLimit = recordCaughtRateLimit(owner, error, serverRoot);
        if (rateLimit) {
          deps.onRateLimited?.(rateLimit);
          scheduler.scheduleRateLimitRetry(
            ownerKey(owner),
            rateLimit.retryAt,
            trigger === 'owner-ready' || trigger === 'resume' ? trigger : 'periodic',
            { suppressedByCooldown: rateLimit.suppressedByCooldown },
          );
        } else {
          scheduler.recordSyncNonRateLimitOutcome(ownerKey(owner));
          log.warn('plugin market background sync failed', {
            error: error instanceof Error ? error.message : String(error),
          });
        }
        return 'failed';
      }
    };
    const promise = run().finally(() => {
      if (syncInFlight === promise) syncInFlight = null;
    });
    syncInFlight = promise;
    return promise;
  };

  const scheduler = new PluginMarketBackgroundSyncScheduler({
    periodicBaseMs: deps.schedulerConfig?.periodicBaseMs ?? PLUGIN_MARKET_PERIODIC_SYNC_MS,
    periodicJitterMs: deps.schedulerConfig?.periodicJitterMs ?? PLUGIN_MARKET_PERIODIC_SYNC_JITTER_MS,
    ...(deps.schedulerConfig?.retryJitterMinMs !== undefined
      ? { retryJitterMinMs: deps.schedulerConfig.retryJitterMinMs }
      : {}),
    ...(deps.schedulerConfig?.retryJitterMaxMs !== undefined
      ? { retryJitterMaxMs: deps.schedulerConfig.retryJitterMaxMs }
      : {}),
    ...(deps.schedulerConfig?.maxRateLimitRetries !== undefined
      ? { maxRateLimitRetries: deps.schedulerConfig.maxRateLimitRetries }
      : {}),
    ...(deps.schedulerConfig?.now ? { now: deps.schedulerConfig.now } : {}),
    ...(deps.schedulerConfig?.random ? { random: deps.schedulerConfig.random } : {}),
    isScopeCurrent: (scopeKey) => canCaptureOwner() && ownerKey(deps.getOwner()) === scopeKey,
    onPeriodicSync: (minIntervalMs) => {
      if (!canCaptureOwner()) return;
      const scope = ownerKey(deps.getOwner());
      scheduler.onOwnerScopeChange(scope);
      const currentNow = nowFn();
      if (lastPeriodicSyncScope === scope && currentNow - lastPeriodicSyncAt < minIntervalMs) {
        return;
      }
      lastPeriodicSyncScope = scope;
      lastPeriodicSyncAt = currentNow;
      void syncNow('periodic');
    },
    onRetrySync: (scopeKey, retryTrigger) => {
      if (!canCaptureOwner() || ownerKey(deps.getOwner()) !== scopeKey) return;
      void syncNow(retryTrigger);
    },
  });

  const remoteMarket: NonNullable<RemotePluginManagementDeps['market']> = {
    installSource: true,

    async snapshot(legacyCatalog = false): Promise<PluginMarketSnapshot> {
      if (deps.isBoundaryPending()) {
        return {
          items: [],
          unavailableReason: 'session-switching',
          customSourceNames: [],
          unavailableCustomSourceNames: [],
        };
      }
      const serverRoot = normalizedEndpoint();
      if (!serverRoot) {
        return {
          items: [],
          unavailableReason: 'not-configured',
          customSourceNames: [],
          unavailableCustomSourceNames: [],
        };
      }
      const owner = captureOwner();
      try {
        const local = await readLocalInstallSnapshotAsync(owner);
        const catalog = await runWithPluginMarketRateLimitHooks(rateLimitHooks(owner, false), async () => {
          if (legacyCatalog) return deps.api.listAll();
          try {
            return await resolveInstalledCatalog(owner, local, false);
          } catch (error) {
            if (error instanceof PluginMarketEndpointUnsupportedError) {
              assertSameOwner(owner);
              return deps.api.listAll();
            }
            throw error;
          }
        });
        assertSameOwner(owner);
        assertEndpointUnchanged(serverRoot);
        const items = visiblePluginsForOwner(owner, catalog.plugins).map((plugin) =>
          toItem(plugin, local, owner, serverRoot),
        );
        return {
          items: withUpdateConsentHolds(items, owner),
          unavailableReason: null,
          customSourceNames: [],
          unavailableCustomSourceNames: [],
          organizationAccessError: organizationAccessErrorCode(catalog.organizationAccessError, log),
        };
      } catch (error) {
        recordCaughtRateLimit(owner, error, serverRoot);
        if (isIpcError(error)) throw error;
        log.warn('plugin market snapshot failed', {
          error: error instanceof Error ? error.message : String(error),
        });
        return {
          items: [],
          unavailableReason: 'unavailable',
          customSourceNames: [],
          unavailableCustomSourceNames: [],
        };
      }
    },

    async query(input: PluginMarketQuery = {}): Promise<PluginMarketPage> {
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throwIpcError('INVALID_PARAMS', 'Invalid Plugin market query');
      }
      if (input.query !== undefined && typeof input.query !== 'string') {
        throwIpcError('INVALID_PARAMS', 'Invalid Plugin query');
      }
      const searchText = input.query?.trim() ?? '';
      const scope = input.scope ?? 'all';
      const limit = input.limit ?? 12;
      if (
        searchText.length > 100 ||
        !['all', 'public', 'organization', 'personal', 'custom'].includes(scope) ||
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > 100 ||
        (input.excludeInstalled !== undefined && typeof input.excludeInstalled !== 'boolean') ||
        (input.counts !== undefined && typeof input.counts !== 'boolean') ||
        (input.sort !== undefined && !isPluginMarketSort(input.sort)) ||
        (input.cursor !== undefined && input.cursor !== null && (typeof input.cursor !== 'string' || input.cursor.length > 2048))
      ) {
        throwIpcError('INVALID_PARAMS', 'Invalid Plugin market query');
      }

      const owner = captureOwner();
      const serverRoot = normalizedEndpoint();
      if (!serverRoot) {
        return {
          items: [],
          nextCursor: null,
          counts: null,
          unavailableReason: 'not-configured',
          customSourceNames: [],
          unavailableCustomSourceNames: [],
          organizationAccessError: null,
        };
      }
      const local = await readLocalInstallSnapshotAsync(owner);
      if (scope === 'custom') {
        return {
          items: [],
          nextCursor: null,
          counts: !input.cursor && input.counts !== false
            ? { all: 0, public: 0, organization: 0, personal: 0, custom: 0 }
            : null,
          unavailableReason: null,
          customSourceNames: [],
          unavailableCustomSourceNames: [],
          organizationAccessError: null,
        };
      }

      let cursor = input.cursor ?? null;
      let sort = input.sort;
      const signature = crypto
        .createHash('sha256')
        .update(JSON.stringify([ownerKey(owner), searchText, scope, Boolean(input.excludeInstalled), ...(sort ? [sort] : [])]))
        .digest('hex');
      if (cursor) {
        try {
          const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
            signature?: string;
            serverCursor?: string | null;
            sort?: string;
          };
          if (
            decoded.signature !== signature ||
            (decoded.serverCursor !== null && typeof decoded.serverCursor !== 'string')
          ) {
            throw new Error('bad cursor');
          }
          cursor = decoded.serverCursor ?? null;
          sort = decoded.sort;
        } catch {
          throwIpcError('INVALID_PARAMS', 'Invalid Plugin market cursor');
        }
      }

      const includeCounts = !input.cursor && input.counts !== false;
      const items: PluginMarketItem[] = [];
      let counts: PluginMarketCounts | null = null;
      let organizationAccessError: string | null = null;
      let unavailableReason: string | null = null;
      let nextCursor: string | null = null;
      let sortFields: PluginMarketSortFields = {};

      try {
        const page = await runWithPluginMarketRateLimitHooks(rateLimitHooks(owner, false), () =>
          deps.api.catalog({
            scope,
            query: searchText || undefined,
            limit,
            cursor,
            counts: includeCounts,
            ...(sort ? { sort } : {}),
          }),
        );
        assertSameOwner(owner);
        assertEndpointUnchanged(serverRoot);
        organizationAccessError = organizationAccessErrorCode(page.organizationAccessError, log);
        const visible = visiblePluginsForOwner(owner, page.plugins);
        const isInstalled = (item: PluginMarketItem) =>
          item.installState === 'installed' || item.installState === 'update-available';
        items.push(
          ...visible
            .map((plugin) => toItem(plugin, local, owner, serverRoot))
            .filter((item) => !input.excludeInstalled || !isInstalled(item)),
        );
        if (includeCounts && page.counts) {
          const publicCounts = { ...page.counts };
          delete publicCounts.organizationAdopted;
          const queryCounts: PluginMarketCounts =
            owner.mode !== 'cloud'
              ? { ...publicCounts, all: page.counts.public, organization: 0, personal: 0, custom: 0 }
              : { ...page.counts, custom: 0, all: page.counts.all };
          counts = queryCounts;
          if (input.excludeInstalled) {
            const targets = Object.values(local.installations)
              .filter((record) => record.installed && isValidPluginResourceId(record.pluginId))
              .map((record) => ({ key: record.pluginId, pluginId: record.pluginId }));
            const dedupedTargets = [...new Map(targets.map((target) => [target.key, target])).values()];
            const deducted = new Set<string>();
            const deduct = (plugin: VisiblePluginSummary) => {
              if (!deducted.has(plugin.id) && isInstalled(toItem(plugin, local, owner, serverRoot))) {
                deducted.add(plugin.id);
                queryCounts[plugin.scope]--;
                queryCounts.all--;
                const group = pluginCatalogPublisherGroup(plugin.scope, plugin.publisherKind);
                if (group && queryCounts[group] !== undefined) queryCounts[group]--;
                if (plugin.organizationAdopted && queryCounts.organizationAdopted !== undefined) {
                  queryCounts.organizationAdopted--;
                }
              }
            };
            if (page.legacyQueryPlugins) {
              const installedIds = new Set(dedupedTargets.map((target) => target.pluginId));
              for (const plugin of page.legacyQueryPlugins) {
                if (installedIds.has(plugin.id) && (owner.mode === 'cloud' || plugin.scope === 'public')) {
                  deduct(plugin);
                }
              }
            } else {
              for (let offset = 0; offset < dedupedTargets.length; offset += 100) {
                const resolved = await deps.api.resolve(dedupedTargets.slice(offset, offset + 100), searchText || undefined);
                assertSameOwner(owner);
                for (const row of resolved.results) {
                  if (row.status === 'available' && row.matchesQuery) deduct(row.plugin);
                }
              }
            }
          }
        }
        if (page.nextCursor && page.nextCursor === cursor) {
          throwIpcError('PRECONDITION_FAILED', 'Plugin cursor did not advance');
        }
        if (sort) {
          if (cursor && sort !== page.sort) {
            throwIpcError('PLUGIN_LIST_CHANGED', 'Plugin sort cursor changed');
          }
          if (page.sort) sortFields = { sort: page.sort, ...(page.sorts ? { sorts: page.sorts } : {}) };
        } else if (page.sort && page.sort !== DEFAULT_PLUGIN_MARKET_SORT) {
          sortFields = { sort: page.sort, ...(page.sorts ? { sorts: page.sorts } : {}) };
        }
        if (page.nextCursor) {
          nextCursor = Buffer.from(
            JSON.stringify({ signature, serverCursor: page.nextCursor, sort: page.sort ?? sort }),
          ).toString('base64url');
        }
      } catch (error) {
        assertSameOwner(owner);
        recordCaughtRateLimit(owner, error, serverRoot);
        const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : null;
        if (code === 'PLUGIN_NAMESPACE_CLIENT_REQUIRED' || code === 'PLUGIN_NAMESPACE_CONFIG_REQUIRED') {
          organizationAccessError = code;
        } else if (isIpcError(error) || code === 'PLUGIN_LIST_CHANGED') {
          throw error;
        } else {
          unavailableReason = 'unavailable';
        }
        counts = null;
      }

      return {
        items: withUpdateConsentHolds(items, owner),
        ...(!unavailableReason ? sortFields : {}),
        nextCursor,
        counts,
        customSourceCounts: [],
        unavailableReason,
        customSourceNames: [],
        unavailableCustomSourceNames: [],
        organizationAccessError,
      };
    },

    async recommendations(publishers: PluginRecommendationPublishers = 'official'): Promise<PluginMarketItem[]> {
      const serverRoot = normalizedEndpoint();
      if (!serverRoot) return [];
      const owner = captureOwner();
      try {
        const response = await deps.api.recommendations(publishers);
        assertSameOwner(owner);
        assertEndpointUnchanged(serverRoot);
        const local = await readLocalInstallSnapshotAsync(owner);
        return visiblePluginsForOwner(owner, response.plugins)
          .filter((plugin) => isPluginRecommendationSource(plugin.scope, plugin.publisherKind, publishers))
          .map((plugin) => toItem(plugin, local, owner, serverRoot));
      } catch {
        return [];
      }
    },

    async detail(pluginId: string): Promise<PluginMarketDetail> {
      if (!isValidPluginResourceId(pluginId)) {
        throwIpcError('INVALID_PARAMS', 'Invalid Plugin ID');
      }
      const serverRoot = requireConfigured();
      const owner = captureOwner();
      const listed = await resolveSummary(pluginId);
      assertSameOwner(owner);
      const catalog = visiblePluginsForOwner(owner, listed.plugins);
      const requested = catalog.find((candidate) => candidate.id === pluginId);
      if (!requested && listed.organizationAccessError) {
        throwListedPluginUnavailable(listed.organizationAccessError);
      }
      let plugin: VisiblePluginDetail & { updates?: PluginMarketDetail['updates'] };
      try {
        plugin = await deps.api.detail(pluginId, {
          readmeLocale: ghostReadmeLocale(Intl.DateTimeFormat().resolvedOptions().locale),
          includeUpdates: true,
          usage: 'week',
        });
      } catch (error) {
        if (error && typeof error === 'object' && 'statusCode' in error && error.statusCode === 404) {
          throwIpcError('NOT_FOUND', 'Plugin is unavailable to the active account');
        }
        throw error;
      }
      assertSameOwner(owner);
      assertEndpointUnchanged(serverRoot);
      const summary = requested ?? catalog.find((candidate) => candidate.id === plugin.id);
      if (!summary) throwListedPluginUnavailable(listed.organizationAccessError);
      assertDetailMatchesSummary(summary, plugin);
      requirePluginVisibleForOwner(owner, plugin);
      const compatible = validateNormalizedGhostManifest(plugin.currentRelease.manifest);
      if (!compatible.ok) {
        throwIpcError('GHOST_FILE_INVALID', 'This Plugin manifest is not supported');
      }
      const local = await readLocalInstallSnapshotAsync(owner);
      const item = toItem(plugin, local, owner, serverRoot);
      const readme = toReadmeContent(plugin);
      return {
        ...item,
        manifest: compatible.manifest,
        ...(readme !== undefined ? { readme } : {}),
        updates: plugin.updates ?? [],
      };
    },

    async install(
      pluginId: string,
      options: PluginMarketInstallOptions,
      prompt: GhostInstallConsentPrompt,
      assertCurrent: () => void,
      assertScope: () => void,
      remoteOperation?: { operationId: string; controller: string },
    ): Promise<PluginMarketInstallResult> {
      assertCurrent();
      if (!isValidPluginResourceId(pluginId)) {
        throwIpcError('INVALID_PARAMS', 'Invalid Plugin ID');
      }
      const serverRoot = requireConfigured();
      const owner = captureOwner();
      const listed = await resolveSummary(pluginId);
      assertSameOwner(owner);
      const selected = visiblePluginsForOwner(owner, listed.plugins).find((candidate) => candidate.id === pluginId);
      if (!selected) throwListedPluginUnavailable(listed.organizationAccessError);
      if (!deps.runtime.isAvailableForSession(selected.ghostId)) {
        throwIpcError('PERMISSION_DENIED', 'This Plugin requires a Cindy account');
      }
      const detail = await deps.api.detail(pluginId);
      assertSameOwner(owner);
      assertDetailMatchesSummary(selected, detail);
      requirePluginVisibleForOwner(owner, detail);
      if (detail.currentRelease.id !== options.expectedReleaseId) {
        throwIpcError('PRECONDITION_FAILED', 'Plugin release changed after selection');
      }

      const installed = await withMutation(pluginId, async () => {
        const local = await readLocalInstallSnapshotAsync(owner);
        const target = organizationDeliveryTarget(detail, local, owner);
        const existing = snapshotGhost(local, target);
        const policy: HostMarketPromptConsentPolicy = {
          mode: 'prompt',
          prompt,
          initiator: 'user',
          origin: 'market',
          communityMarket: detail.scope === 'public' && detail.publisherKind === 'personal' ? true : undefined,
          force: Boolean(existing),
          target: ghostInstallTargetContext(
            local.ghosts,
            detail.ghostId,
            hasDeliveryNamespace(target) ? target.namespace : null,
            existing,
            false,
          ),
        };
        return downloadAndCommitPackage(detail, owner, serverRoot, {
          consentPolicy: policy,
          sourceReplacementMode:
            options.allowSourceReplacement === true
              ? 'user-requested-source-change'
              : 'preserve-existing-source',
          expectedInstalled: Boolean(existing),
          expectedInstalledApproval: options.expectedInstalledApproval,
          assertCurrent: () => {
            assertCurrent();
            assertScope();
          },
          beforeCommitInLock: () => {
            assertCurrent();
            assertScope();
          },
          remoteOperation,
        });
      });

      const retryKey = retryKeyFor(owner, pluginId);
      clearAutomaticUpgradeFailure(retryKey);
      automaticUpgradeConsentHolds.delete(retryKey);
      idleCoordinator?.resolveWhere((entry) => entry.pluginId === pluginId);
      deps.onConsentHoldsChanged?.();
      await Promise.resolve(deps.onPluginUpdated?.(installed)).catch((error) => {
        log.warn('post-install hook failed', {
          pluginId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
      return { ghost: installed };
    },
  };

  return {
    remoteMarket,
    syncNow,
    start(): void {
      if (disposed || started) return;
      started = true;
      if (canCaptureOwner()) scheduler.onOwnerScopeChange(ownerKey(deps.getOwner()));
      scheduler.startPeriodic();
      const delayMs = deps.initialSyncDelayMs === undefined ? DEFAULT_INITIAL_SYNC_DELAY_MS : deps.initialSyncDelayMs;
      if (delayMs !== null && delayMs >= 0) {
        initialSyncTimer = setTimeout(() => {
          initialSyncTimer = null;
          if (!disposed && canCaptureOwner()) {
            void syncNow('owner-ready');
          }
        }, delayMs);
        initialSyncTimer.unref?.();
      }
    },
    notifyOwnerChanged(): void {
      idleCoordinator?.notifyOwnerChanged();
      if (canCaptureOwner()) {
        scheduler.onOwnerScopeChange(ownerKey(deps.getOwner()));
      } else {
        scheduler.onOwnerScopeChange(null);
      }
    },
    notifyPluginEngineIdle(): void {
      if (!disposed && idleCoordinator && idleCoordinator.pendingCount() > 0) {
        void idleCoordinator.tick();
      }
    },
    notifyGlobalBusyActivity(): void {
      idleCoordinator?.notifyGlobalBusyActivity();
    },
    pendingIdleUpgradeCount(): number {
      return idleCoordinator?.pendingCount() ?? 0;
    },
    hasConsentHold(pluginId: string): boolean {
      if (!canCaptureOwner()) return false;
      return automaticUpgradeConsentHolds.has(retryKeyFor(deps.getOwner(), pluginId));
    },
    dispose(): void {
      disposed = true;
      if (initialSyncTimer) {
        clearTimeout(initialSyncTimer);
        initialSyncTimer = null;
      }
      scheduler.dispose();
      idleCoordinator?.dispose();
      idleCoordinator = null;
      automaticUpgradeRetries.clear();
      automaticUpgradeConsentHolds.clear();
    },
  };
}

export type HostPluginMarketService = ReturnType<typeof createHostPluginMarket>;
