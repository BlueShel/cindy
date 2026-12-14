import assert from 'node:assert/strict';
import test from 'node:test';

import { createHostCodexModelBackfill } from './codex-model-backfill.ts';

test('cold start backfills empty Codex models once authenticated and broadcasts update', async () => {
  let hasModels = false;
  let refreshCalls = 0;
  let appliedBroadcasts = 0;
  const infoLogs: string[] = [];

  const backfill = createHostCodexModelBackfill({
    isCurrent: () => true,
    hasCodexLogin: () => true,
    hasCodexModels: () => hasModels,
    refreshLive: async () => {
      refreshCalls += 1;
      hasModels = true;
      return true;
    },
    onApplied: () => {
      appliedBroadcasts += 1;
    },
    log: {
      info: (msg: unknown) => { infoLogs.push(String(msg)); },
      warn: () => {},
    },
  });

  const first = await backfill.request();
  assert.equal(first, 'applied');
  assert.equal(refreshCalls, 1);
  assert.equal(appliedBroadcasts, 1);
  assert.ok(infoLogs.some((msg) => msg.includes('startup codex model backfill')));

  const second = await backfill.request();
  assert.equal(second, 'skipped-has-models');
  assert.equal(refreshCalls, 1);
  assert.equal(appliedBroadcasts, 1);
});

test('cold start skips backfill when Codex OAuth login is absent', async () => {
  let refreshCalls = 0;
  let appliedBroadcasts = 0;

  const backfill = createHostCodexModelBackfill({
    isCurrent: () => true,
    hasCodexLogin: () => false,
    hasCodexModels: () => false,
    refreshLive: async () => {
      refreshCalls += 1;
      return true;
    },
    onApplied: () => {
      appliedBroadcasts += 1;
    },
    log: { info: () => {}, warn: () => {} },
  });

  const outcome = await backfill.request();
  assert.equal(outcome, 'skipped-unauthed');
  assert.equal(refreshCalls, 0);
  assert.equal(appliedBroadcasts, 0);
});

test('mid-flight reset drops stale backfill broadcast on auth or owner boundary change', async () => {
  let resolveRefresh!: (applied: boolean) => void;
  let appliedBroadcasts = 0;
  const warnLogs: string[] = [];

  const backfill = createHostCodexModelBackfill({
    isCurrent: () => true,
    hasCodexLogin: () => true,
    hasCodexModels: () => false,
    refreshLive: () =>
      new Promise<boolean>((resolve) => {
        resolveRefresh = resolve;
      }),
    onApplied: () => {
      appliedBroadcasts += 1;
    },
    log: {
      info: () => {},
      warn: (msg: unknown) => { warnLogs.push(String(msg)); },
    },
  });

  const pending = backfill.request();
  await Promise.resolve();
  await Promise.resolve();

  backfill.reset();
  resolveRefresh(true);
  await pending;

  assert.equal(appliedBroadcasts, 0);
  assert.ok(warnLogs.some((msg) => msg.includes('auth boundary changed mid-flight')));
});

function createFakeTimers() {
  let nextId = 1;
  const pending = new Map<number, { fn: () => void; ms: number }>();
  return {
    pending,
    timers: {
      setTimeout: (fn: () => void, ms: number) => {
        const id = nextId++;
        pending.set(id, { fn, ms });
        return id;
      },
      clearTimeout: (handle: unknown) => {
        pending.delete(handle as number);
      },
    },
    /** Fires the earliest pending timer with the given delay. */
    fire(ms: number) {
      for (const [id, entry] of pending) {
        if (entry.ms !== ms) continue;
        pending.delete(id);
        entry.fn();
        return true;
      }
      return false;
    },
  };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

test('failed or timed-out startup backfill retries with backoff until applied', async () => {
  const fake = createFakeTimers();
  let hasModels = false;
  let refreshCalls = 0;
  let appliedBroadcasts = 0;

  const backfill = createHostCodexModelBackfill({
    isCurrent: () => true,
    hasCodexLogin: () => true,
    hasCodexModels: () => hasModels,
    refreshLive: async () => {
      refreshCalls += 1;
      if (refreshCalls === 1) throw new Error('codex app-server model refresh timed out after 20000ms');
      if (refreshCalls === 2) return false;
      hasModels = true;
      return true;
    },
    onApplied: () => {
      appliedBroadcasts += 1;
    },
    log: { info: () => {}, warn: () => {} },
    retryDelaysMs: [10, 20, 30],
    recheckIntervalMs: 1000,
    timers: fake.timers,
  });

  assert.equal(await backfill.request(), 'error');
  assert.ok(fake.fire(10));
  await flush();
  assert.equal(refreshCalls, 2);
  assert.ok(fake.fire(20));
  await flush();
  assert.equal(refreshCalls, 3);
  assert.equal(appliedBroadcasts, 1);
  assert.equal(hasModels, true);
  assert.equal(fake.fire(30), false, 'no further retry after success');
});

test('retries stop when the runtime is no longer current', async () => {
  const fake = createFakeTimers();
  let current = true;
  let refreshCalls = 0;

  const backfill = createHostCodexModelBackfill({
    isCurrent: () => current,
    hasCodexLogin: () => true,
    hasCodexModels: () => false,
    refreshLive: async () => {
      refreshCalls += 1;
      return false;
    },
    onApplied: () => {},
    log: { info: () => {}, warn: () => {} },
    retryDelaysMs: [10],
    recheckIntervalMs: 1000,
    timers: fake.timers,
  });

  assert.equal(await backfill.request(), 'not-applied');
  current = false;
  assert.ok(fake.fire(10));
  await flush();
  assert.equal(refreshCalls, 1);
  assert.ok(fake.fire(1000));
  await flush();
  assert.equal(refreshCalls, 1);
  assert.equal(fake.pending.size, 0, 'recheck does not reschedule once stale');
});

test('periodic recheck re-runs an exhausted backfill while models stay empty', async () => {
  const fake = createFakeTimers();
  let hasModels = false;
  let shouldApply = false;
  let refreshCalls = 0;

  const backfill = createHostCodexModelBackfill({
    isCurrent: () => true,
    hasCodexLogin: () => true,
    hasCodexModels: () => hasModels,
    refreshLive: async () => {
      refreshCalls += 1;
      if (!shouldApply) return false;
      hasModels = true;
      return true;
    },
    onApplied: () => {},
    log: { info: () => {}, warn: () => {} },
    retryDelaysMs: [],
    recheckIntervalMs: 1000,
    timers: fake.timers,
  });

  assert.equal(await backfill.request(), 'not-applied');
  assert.equal(await backfill.request(), 'skipped-exhausted');
  shouldApply = true;
  assert.ok(fake.fire(1000));
  await flush();
  assert.equal(refreshCalls, 2);
  assert.equal(hasModels, true);
  assert.ok(fake.fire(1000), 'recheck keeps running');
  await flush();
  assert.equal(refreshCalls, 2, 'no refresh once models are present');
});

test('post-login reset clears exhaustion and retries backfill cleanly', async () => {
  let loggedIn = true;
  let shouldApply = false;
  let hasModels = false;
  let refreshCalls = 0;
  let appliedBroadcasts = 0;

  const backfill = createHostCodexModelBackfill({
    isCurrent: () => true,
    hasCodexLogin: () => loggedIn,
    hasCodexModels: () => hasModels,
    refreshLive: async () => {
      refreshCalls += 1;
      if (!shouldApply) return false;
      hasModels = true;
      return true;
    },
    onApplied: () => {
      appliedBroadcasts += 1;
    },
    log: { info: () => {}, warn: () => {} },
    maxLiveAttempts: 1,
  });

  assert.equal(await backfill.request(), 'not-applied');
  assert.equal(await backfill.request(), 'skipped-exhausted');
  assert.equal(refreshCalls, 1);

  loggedIn = false;
  backfill.reset();
  assert.equal(await backfill.request(), 'skipped-unauthed');

  loggedIn = true;
  shouldApply = true;
  backfill.reset();
  assert.equal(await backfill.request(), 'applied');
  assert.equal(refreshCalls, 2);
  assert.equal(appliedBroadcasts, 1);
});
