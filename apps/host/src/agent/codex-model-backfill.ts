import { createLogger, type Logger } from '../../../desktop/src/main/logger.js';
import {
  createCodexModelBackfillCoordinator,
  type CodexBackfillOutcome,
  type CodexModelBackfillCoordinator,
} from '../../../desktop/src/main/maker-host/codex-model-backfill.js';

export type HostCodexModelBackfill = CodexModelBackfillCoordinator;
export type HostCodexBackfillOutcome = CodexBackfillOutcome;

/** Backoff between automatic retries after a live model/list refresh fails or times out. */
export const HOST_CODEX_BACKFILL_RETRY_DELAYS_MS: readonly number[] = [15_000, 60_000, 180_000];
/** Periodic safety net: re-run the backfill when the Codex model list is still empty. */
export const HOST_CODEX_BACKFILL_RECHECK_MS = 30 * 60_000;

export interface HostCodexModelBackfillTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface HostCodexModelBackfillOptions {
  isCurrent(): boolean;
  hasCodexLogin(): boolean | Promise<boolean>;
  hasCodexModels(): boolean;
  refreshLive(): Promise<boolean>;
  onApplied(): void;
  log?: Pick<Logger, 'info' | 'warn'>;
  /** Defaults to one initial attempt plus one per retry delay. */
  maxLiveAttempts?: number;
  retryDelaysMs?: readonly number[];
  /** 0 disables the periodic empty-list recheck. */
  recheckIntervalMs?: number;
  timers?: HostCodexModelBackfillTimers;
}

const defaultTimers: HostCodexModelBackfillTimers = {
  setTimeout: (fn, ms) => {
    const handle = setTimeout(fn, ms);
    (handle as { unref?: () => void }).unref?.();
    return handle;
  },
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * Wraps the Desktop Codex model backfill coordinator for headless Host:
 * guards login probing, live refresh, and catalog broadcasts against owner/runtime changes.
 *
 * Headless Host only requests the backfill once at startup, so a single slow Codex
 * app-server cold start (e.g. right after an upgrade) used to leave the Codex model
 * list empty until the next restart. Failed or timed-out attempts are now retried with
 * backoff, and a periodic recheck re-runs the backfill while the list stays empty.
 * Timers stop on their own once `isCurrent()` turns false (owner switch / shutdown).
 */
export function createHostCodexModelBackfill(
  options: HostCodexModelBackfillOptions,
): HostCodexModelBackfill {
  const log = options.log ?? createLogger('host-codex-backfill');
  const retryDelays = options.retryDelaysMs ?? HOST_CODEX_BACKFILL_RETRY_DELAYS_MS;
  const recheckMs = options.recheckIntervalMs ?? HOST_CODEX_BACKFILL_RECHECK_MS;
  const timers = options.timers ?? defaultTimers;
  const inner = createCodexModelBackfillCoordinator(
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
    options.maxLiveAttempts ?? retryDelays.length + 1,
  );

  let retryTimer: unknown = null;
  let recheckTimer: unknown = null;
  let retryIndex = 0;
  let running = 0;

  const clearRetry = (): void => {
    if (retryTimer !== null) timers.clearTimeout(retryTimer);
    retryTimer = null;
  };

  const scheduleRetry = (): void => {
    if (retryTimer !== null || retryIndex >= retryDelays.length || !options.isCurrent()) return;
    const delay = retryDelays[retryIndex]!;
    retryIndex += 1;
    log.warn(`codex model backfill: scheduling retry ${retryIndex}/${retryDelays.length} in ${delay}ms`);
    retryTimer = timers.setTimeout(() => {
      retryTimer = null;
      if (!options.isCurrent()) return;
      void run();
    }, delay);
  };

  const run = (requestOptions?: { liveModelsApplied?: boolean }): Promise<CodexBackfillOutcome> => {
    running += 1;
    return inner
      .request(requestOptions)
      .then((outcome) => {
        if (outcome === 'not-applied' || outcome === 'error') scheduleRetry();
        else if (outcome === 'applied' || outcome === 'skipped-has-models') retryIndex = 0;
        return outcome;
      })
      .finally(() => {
        running -= 1;
      });
  };

  const scheduleRecheck = (): void => {
    if (recheckTimer !== null || recheckMs <= 0) return;
    recheckTimer = timers.setTimeout(() => {
      recheckTimer = null;
      if (!options.isCurrent()) return;
      if (!options.hasCodexModels() && retryTimer === null && running === 0) {
        log.warn('codex model backfill: model list still empty, re-running backfill');
        retryIndex = 0;
        inner.reset();
        void run().finally(scheduleRecheck);
        return;
      }
      scheduleRecheck();
    }, recheckMs);
  };

  return {
    request(requestOptions) {
      scheduleRecheck();
      return run(requestOptions);
    },
    reset() {
      clearRetry();
      retryIndex = 0;
      inner.reset();
    },
  };
}
