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
