import { createLogger, type Logger } from '../../../desktop/src/main/logger.js';
import {
  CODEX_MODEL_BACKFILL_MAX_LIVE_ATTEMPTS,
  createCodexModelBackfillCoordinator,
  type CodexBackfillOutcome,
  type CodexModelBackfillCoordinator,
} from '../../../desktop/src/main/maker-host/codex-model-backfill.js';

export type HostCodexModelBackfill = CodexModelBackfillCoordinator;
export type HostCodexBackfillOutcome = CodexBackfillOutcome;

export interface HostCodexModelBackfillOptions {
  isCurrent(): boolean;
  hasCodexLogin(): boolean | Promise<boolean>;
  hasCodexModels(): boolean;
  refreshLive(): Promise<boolean>;
  onApplied(): void;
  log?: Pick<Logger, 'info' | 'warn'>;
  maxLiveAttempts?: number;
}

/**
 * Wraps the Desktop Codex model backfill coordinator for headless Host:
 * guards login probing, live refresh, and catalog broadcasts against owner/runtime changes.
 */
export function createHostCodexModelBackfill(
  options: HostCodexModelBackfillOptions,
): HostCodexModelBackfill {
  const log = options.log ?? createLogger('host-codex-backfill');
  return createCodexModelBackfillCoordinator(
    {
      hasCodexLogin: async () => {
        if (!options.isCurrent()) return false;
        return Boolean(await options.hasCodexLogin());
      },
      hasCodexModels: () => options.hasCodexModels(),
      refreshLive: async () => {
        if (!options.isCurrent()) return false;
        return options.refreshLive();
      },
      onApplied: () => {
        if (!options.isCurrent()) return;
        options.onApplied();
      },
      log,
    },
    options.maxLiveAttempts ?? CODEX_MODEL_BACKFILL_MAX_LIVE_ATTEMPTS,
  );
}
