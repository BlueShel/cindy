import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import test from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { PLUGIN_API_SCHEMA_VERSION } from '@cindy/plugin-protocol';
import { AgentNetSocket } from '@cindy/agent-net';
import { approveJoin, createJoinRequest, createPrivateNetwork, generateIdentity, startAgentNetRelay } from '@cindy/agent-net-relay';
import { AgentNetClient, submitJoin } from '@cindy/agent-net-relay/client';
import {
  DeviceLinkClient, FILE_PEER_CHANNEL, FILE_PEER_RUNTIME_SOURCE, PROTOCOL_VERSION, PLUGIN_COLLECTION,
  REMOTE_RESOURCE_GET_CHANNEL, REMOTE_RESOURCE_INVOKE_CHANNEL, REMOTE_RESOURCE_LIST_CHANNEL,
  REMOTE_RESOURCE_MANIFEST_CHANNEL, REMOTE_RESOURCE_PROTOCOL_VERSION, uploadPeerAttachment,
} from '@cindy/device-link';
import { chromium } from 'playwright-core';
import { createHostDeviceLink } from '../device-link.ts';
import { createHostGhostManager } from '../plugins-installed.ts';
import { createHostPluginRuntime } from './runtime.ts';
import { createSnapshotProcess } from '../snapshot-process.mjs';
import { configureGhostSnapshotProcess } from '../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.ts';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { chromiumUnavailable, testChromiumExecutable } from '../test-support/hook-plugin-fixture.mjs';
import { writeTestCindyPackage } from '../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.ts';
import { ghostInstallApprovalToken } from '../../../desktop/src/shared/ghost.ts';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.ts';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.ts';
import { PluginMarketApi } from '../../../desktop/src/main/plugin-market/api.ts';
import { developmentPluginObjectUrlOptions } from '../../../desktop/src/main/plugin-market/downloadCore.ts';
import { createHostPluginMarket } from './plugin-market.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { pluginTaskRequests, sessions } from '../../../desktop/src/main/localDb/schema.ts';

const clientOptions = { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: ['plugin-capabilities'] };
const resource = id => ({ collectionId: PLUGIN_COLLECTION, kind: 'plugin', id });
const manifestFor = (id, version = '1.0.0') => ({
  schemaVersion: 3, minCindyVersion: '0.0.0', id, name: id, version, entry: 'main.js',
});
async function until(read, ready = Boolean) {
  const deadline = Date.now() + 6_000;
  do {
    const snapshot = await read();
    if (ready(snapshot)) return snapshot;
    await nextTurn();
  } while (Date.now() < deadline);
  assert.fail('Timed out waiting for fixture state');
}

test('Host serves plugin management to certified controllers and binds package consent to its issuer', {
  timeout: 50_000,
}, async t => {
  const cleanup = lifoCleanup(t);
  const profile = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-remote-plugins-')));
  cleanup.after(() => fs.rm(profile, { recursive: true, force: true }));
  const hostIdentity = generateIdentity('plugin-host');
  const { root, bootstrap } = createPrivateNetwork('Plugin management fixture', hostIdentity);
  const ownerId = bootstrap.ownerCertificate.subject;
  configureHostOwner({ userDataDir: profile, ownerId });
  cleanup.after(() => commitVolatileAppSession('signed-out', null, true));
  const relay = await startAgentNetRelay({ dataDir: path.join(profile, 'relay'), bootstrap });
  cleanup.after(() => relay.close());
  const module = await WebAssembly.compile(await fs.readFile(
    new URL('../../../../packages/agent-net-core/prebuilt/core.wasm', import.meta.url),
  ));
  const hostApi = new AgentNetClient(relay.url, hostIdentity, bootstrap.ownerCertificate, bootstrap.rootPublicKey);
  const firstRelayClose = new Map();
  const openSocket = (api, label) => AgentNetSocket.open({
    client: api, userId: ownerId, module, udp: false, lanDiscovery: false,
    onRelayClosed: (code, serverReason, localReason) => {
      if (!firstRelayClose.has(label)) firstRelayClose.set(label, { code, serverReason, localReason });
    },
  });
  async function enroll(name) {
    const member = generateIdentity(name);
    const { joinCode } = await hostApi.request('POST', '/join-codes');
    const join = createJoinRequest(member, bootstrap.networkId, joinCode, name, 'fixture-secret');
    await submitJoin(relay.url, join);
    const cert = approveJoin(root, join, 'fixture-secret', ownerId);
    await hostApi.request('POST', '/join-requests/' + join.requestId + '/approve', { certificate: cert });
    return new AgentNetClient(relay.url, member, cert, bootstrap.rootPublicKey);
  }
  const desktopApi = await enroll('plugin-desktop');
  const phoneApi = await enroll('plugin-phone');
  const sqlite = new Database(':memory:');
  for (const table of [sessions, pluginTaskRequests]) {
    sqlite.exec(`CREATE TABLE "${getTableName(table)}" (${Object.values(getTableColumns(table)).map(column => `"${column.name}" ${column.getSQLType()}`).join(',')})`);
  }
  sqlite.exec('CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const db = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) });
  setCurrentDbClient(db, ownerId);
  cleanup.after(() => { clearCurrentDbClient(db); sqlite.close(); });
  let snapshotWorkers = 0;
  configureGhostSnapshotProcess(parent => { snapshotWorkers++; return createSnapshotProcess(parent); });
  const emit = new Set();
  const seenCleanup = [];
  let blockedCredentialCleanup;
  let runtime;
  const manager = createHostGhostManager({
    userDataDir: profile, ownerId, log: console,
    onChanged: ghosts => { for (const send of emit) send({ type: 'plugin_push', channel: 'ghosts:changed', payload: { ghosts } }); },
    onUninstallSourceState: async (id, context) => {
      seenCleanup.push(id);
      if (id === blockedCredentialCleanup) throw new Error('Fixture credential removal unavailable');
      return runtime.cleanupUninstalledSource(id, context);
    },
  });
  cleanup.after(() => manager.disposeNotificationIndex());
  for (const id of ['legacy-active', 'legacy-off']) {
    const directory = ownerScopedPath(profile, ownerId, 'cindy-brain', id);
    const commands = path.join(directory, 'skills', 'sample');
    await fs.mkdir(commands, { recursive: true });
    await fs.writeFile(path.join(directory, 'ghost.json'), JSON.stringify({
      schemaVersion: 2, id, name: id, version: '1.0.0', kind: 'chip',
      entry: 'main.js', slots: ['tool', 'skill'], tools: [{ name: 'run', description: 'Synthetic' }],
      skill: { items: [{ dir: 'skills/sample', name: 'sample', description: 'Fixture' }] },
    }));
    await fs.writeFile(path.join(directory, 'main.js'), '// test fixture\n');
    await fs.writeFile(path.join(commands, 'SKILL.md'), '---\nname: sample\ndescription: Fixture\n---\n\nContents\n');
    if (id === 'legacy-off') await fs.writeFile(path.join(directory, '.disabled'), '');
  }
  const migrated = await manager.migrateLegacyApprovalsOnce();
  assert.deepEqual(migrated.migrated.sort(), ['legacy-active', 'legacy-off'], JSON.stringify(migrated));
  const legacy = await manager.listAsync();
  assert.deepEqual(legacy.map(g => [g.manifest.id, g.enabled, g.approval.state]), [
    ['legacy-active', true, 'approved'], ['legacy-off', false, 'approved'],
  ]);
  assert.ok(await manager.verifyApprovedSkillSnapshot(legacy[0]));
  assert.ok(legacy[0].approvedSkillRoot);
  const executablePath = testChromiumExecutable();
  runtime = await createHostPluginRuntime({
    profileDir: profile, ownerId, manager,
    assets: { bridgeSource: '', nodeWorker: null, libraryWorker: null, executablePath, close: async () => {} },
    credentials: { read: () => null, write: () => {}, remove: () => {} },
    getLoginEmail: () => null, getSession: () => undefined, invalidateFileConfirmations() {}, requestFileConfirmation: async () => false,
    modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }),
    publish: () => {},
  });
  cleanup.after(() => runtime.close());
  const host = createHostDeviceLink({
    profileDir: profile, version: 'test', worktree: createHostWorktreeLifecycle(profile),
    sessionInTurn: () => false, getWsUrl: () => 'ws://127.0.0.1',
    getToken: async () => 'local-test', canRegister: () => true,
    createWebSocket: () => openSocket(hostApi, 'host'),
    invoke: async () => ({ status: 200, body: {} }),
    subscribe: listener => { emit.add(listener); return () => emit.delete(listener); },
    createRuntimeSession: async () => ({}), closeRuntimeSession: async () => {},
    disableShareAvailability: async () => {},
    remotePlugins: { runtime, ...(executablePath ? { transfer: { executablePath, iceServers: async () => [] } } : {}) },
  });
  cleanup.after(() => host.stop());
  await host.setEnabled(true);
  await until(() => host.state().status === 'online');

  async function controller(api, name, platform) {
    const target = hostIdentity.deviceId;
    let suppress = () => false;
    let socketForLink;
    const client = new DeviceLinkClient({
      getWsUrl: () => 'ws://127.0.0.1', getToken: async () => 'local-test',
      getHello: () => ({ deviceName: name, platform, appVersion: 'test', remoteControlEnabled: false, busy: false }),
      createWebSocket: async () => {
        const socket = await openSocket(api, name);
        socketForLink = socket;
        const emit = socket.emit;
        socket.emit = function(event, ...args) {
          if (event === 'message' && suppress(JSON.parse(args[0].toString()))) return false;
          return emit.call(this, event, ...args);
        };
        return socket;
      },
    });
    cleanup.after(() => client.stop());
    client.start();
    await client.waitUntilOnline(4_000);
    try { await socketForLink.dial(target); }
    catch (cause) {
      const rawCode = cause && typeof cause === 'object' && 'code' in cause ? String(cause.code) : 'none';
      const code = /^[A-Z0-9_]{1,80}$/.test(rawCode) ? rawCode : 'OTHER';
      const rawMessage = cause instanceof Error ? cause.message : String(cause);
      const message = rawMessage.slice(0, 256).replace(/[\r\n]/g, ' ')
        .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b|\b[a-f\d]{32,}\b|\b(?:https?|wss?):\/\/\S+/gi, '[redacted]');
      const peer = socketForLink.peerSnapshot(target);
      throw new Error(`${name} signed link failed: code=${code} message=${message}; ` +
        `stage=transport-handshake relayConnected=${socketForLink.relayConnected()} ` +
        `relayRoute=${socketForLink.relayRoute()?.via ?? 'none'} ` +
        `rosterKnown=${socketForLink.knowsPeer(target)} certificatePresent=${Boolean(socketForLink.certificateFor(target))} ` +
        `dialing=${socketForLink.isDialing(target)} peerPath=${peer?.path ?? 'none'} ` +
        `relayCloses=${JSON.stringify(Object.fromEntries(firstRelayClose))} ` +
        'stun=not-attempted candidates=websocket-relay-only', { cause });
    }
    await client.openLink(target, { controllerName: name, protocolVersion: PROTOCOL_VERSION, appVersion: 'test' }, 5_000);
    const invoke = (channel, arg) => client.invoke(target, { channel, args: [arg] });
    const management = (action, input, id) => invoke(REMOTE_RESOURCE_INVOKE_CHANNEL, {
      collectionId: PLUGIN_COLLECTION, actionId: 'management:' + action, client: clientOptions, input,
      ...(id ? { resourceRef: resource(id) } : {}),
    });
    return { invoke, management, suppress: fn => { suppress = fn; } };
  }
  const desk = await controller(desktopApi, 'plugin-desktop', 'darwin');
  const phone = await controller(phoneApi, 'plugin-phone', 'ios');
  const read = async (controller, name, input, id) => {
    const response = await controller.management(name, input, id);
    assert.equal(response.ok, true, JSON.stringify(response.error));
    return response.result.result;
  };
  const caps = await phone.invoke(REMOTE_RESOURCE_MANIFEST_CHANNEL, { client: clientOptions });
  assert.ok(caps.ok && caps.result.collections.some(c => c.id === 'plugins' &&
    c.actions.some(a => a.id === 'management:snapshot')));
  const snapshot = await read(desk, 'snapshot', { read: 'installed' });
  assert.deepEqual(snapshot.ghosts.map(({ instanceKey, enabled, approval, dir }) => [instanceKey, enabled, approval, dir]),
    legacy.map(({ instanceKey, enabled, approval }) => [instanceKey, enabled, approval, '']));
  const listed = await phone.invoke(REMOTE_RESOURCE_LIST_CHANNEL, { collectionId: PLUGIN_COLLECTION, client: clientOptions });
  assert.deepEqual(listed.result.items.map(item => item.ref.id), legacy.map(g => g.instanceKey));
  const detail = await phone.invoke(REMOTE_RESOURCE_GET_CHANNEL, { ref: resource(legacy[0].instanceKey), client: clientOptions });
  assert.ok(detail.ok && !detail.result.actions.some(a => a.id.startsWith('open:')));
  const first = snapshot.ghosts[0];
  const approval = ghostInstallApprovalToken(first.approval);
  const wrong = await phone.management('begin', { kind: 'enable', operationId: randomUUID(), expectedInstalledApproval: approval }, legacy[1].instanceKey);
  assert.equal(wrong.ok, false);
  assert.equal((await manager.listAsync())[1].enabled, false);
  const disableId = randomUUID();
  const workersBeforeDisable = snapshotWorkers;
  await read(phone, 'begin', { kind: 'disable', operationId: disableId, expectedInstalledApproval: approval }, first.instanceKey);
  assert.equal((await until(() => read(phone, 'operation', { operationId: disableId }), result => result.phase !== 'running')).phase, 'succeeded');
  assert.equal((await manager.listAsync())[0].enabled, false);
  assert.equal(snapshotWorkers, workersBeforeDisable, 'disabling must not launch a Skill snapshot worker');
  assert.ok(await manager.verifyApprovedSkillSnapshot((await manager.listAsync())[0]), 'disabling retains the approved Skill bytes');

  for (const { instanceKey } of legacy) {
    const taskId = 'background-' + instanceKey;
    sqlite.prepare("INSERT INTO sessions(id,source,status,hidden_at) VALUES (?, 'plugin', 'active', 1)").run(taskId);
    sqlite.prepare("INSERT INTO plugin_task_requests(id,plugin_id,operation,payload,revision) VALUES (?, ?, 'create', '{}', 1)")
      .run(taskId, instanceKey);
  }
  const operationId = randomUUID();
  assert.equal((await read(desk, 'snapshot', { read: 'capabilities' })).agentPluginUninstall, true);
  const uninstall = { kind: 'agent-write', operationId, agentRequest: {
    kind: 'uninstall', target: { ghostId: first.manifest.id, instanceId: first.instanceKey },
  } };
  const pending = await read(desk, 'begin', uninstall);
  assert.equal(pending.phase, 'confirmation');
  assert.equal(pending.uninstallTarget.instance_id, first.instanceKey);
  assert.equal(seenCleanup.length, 0, 'uninstall waits for scoped confirmation');
  const answer = { operationId, requestId: pending.writeConfirmationId, confirmed: true };
  assert.equal((await phone.management('answer', answer)).ok, false);
  let lost = false;
  desk.suppress(frame => {
    if (frame.kind !== 'invoke-result') return false;
    lost = true;
    return true;
  });
  void desk.management('answer', answer).catch(() => {});
  await until(() => lost);
  desk.suppress(() => false);
  const verdict = await until(() => read(desk, 'operation', { operationId }), result => result.phase !== 'running');
  assert.equal(verdict.phase, 'succeeded', JSON.stringify(verdict));
  assert.equal(verdict.value.status, 'uninstalled');
  assert.deepEqual(await read(desk, 'begin', uninstall), verdict);
  assert.equal((await phone.management('operation', { operationId })).ok, false);
  assert.deepEqual((await manager.listAsync()).map(g => g.instanceKey), [legacy[1].instanceKey]);
  assert.deepEqual(seenCleanup, [first.instanceKey]);
  const taskRows = sqlite.prepare('SELECT sessions.hidden_at, plugin_task_requests.payload FROM sessions JOIN plugin_task_requests ON sessions.id = plugin_task_requests.id ORDER BY sessions.id').all();
  assert.deepEqual(taskRows.map(row => [row.hidden_at, JSON.parse(row.payload).ownershipRevoked ?? false]),
    [[null, true], [1, false]]);


  await t.test('accepts a real package data channel, rejects another controller’s approval and revokes a pending install', {
    skip: !executablePath && chromiumUnavailable,
  }, async subtest => {
    const close = lifoCleanup(subtest);
    const browser = await chromium.launch({ executablePath, headless: true, chromiumSandbox: true, timeout: 10_000 });
    close.after(() => browser.close());
    const page = await browser.newPage();
    await page.addScriptTag({ content: FILE_PEER_RUNTIME_SOURCE });
    const sender = await page.evaluateHandle('CindyFilePeerRuntime.createFilePeerRuntime({})');
    async function upload(controller, version) {
      const file = await writeTestCindyPackage(path.join(profile, 'synthetic.cindy'), manifestFor('managed-file-test', version));
      const bytes = await fs.readFile(file);
      const local = randomUUID();
      const sdp = await sender.evaluate((runtime, id) => runtime.offer(id, [], true), local);
      const opened = await controller.invoke(FILE_PEER_CHANNEL, { action: 'offer', sdp, purpose: 'plugin-package' });
      assert.equal(opened.ok, true, JSON.stringify(opened.error));
      const remote = opened.result.connection;
      try {
        await sender.evaluate((runtime, input) => runtime.answer(input.local, input.sdp), { local, sdp: opened.result.sdp });
        return await uploadPeerAttachment({ size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') },
          async (offset, length) => bytes.subarray(offset, offset + length).toString('base64'),
          async request => {
            const payload = JSON.stringify({ channel: FILE_PEER_CHANNEL, args: [{ action: 'attachment', connection: remote, request }] });
            const raw = await sender.evaluate((runtime, input) => runtime.invoke(input.local, input.payload), { local, payload });
            const reply = JSON.parse(raw);
            assert.equal(reply.ok, true);
            return reply.result;
          }, () => {});
      } finally {
        await sender.evaluate((runtime, id) => runtime.close(id), local);
        await controller.invoke(FILE_PEER_CHANNEL, { action: 'close', connection: remote });
      }
    }
    const file = await upload(desk, '1.0.0');
    const openInstall = async (controller, attachment) => {
      const id = randomUUID();
      await read(controller, 'begin', { kind: 'install-file', operationId: id, attachment });
      return until(() => read(controller, 'operation', { operationId: id }), result => result.phase !== 'running');
    };
    const foreignFile = await openInstall(phone, file);
    assert.equal(foreignFile.phase, 'failed');
    assert.equal(foreignFile.errorCode, 'GHOST_FILE_INVALID');
    const pending = await openInstall(desk, file);
    assert.equal(pending.phase, 'confirmation', JSON.stringify(pending));
    const answer = { operationId: pending.operationId, requestId: pending.consent.requestId, confirmed: true };
    assert.equal((await phone.management('answer', answer)).ok, false);
    assert.equal((await read(desk, 'operation', { operationId: pending.operationId })).phase, 'confirmation');
    await read(desk, 'answer', answer);
    assert.equal((await until(() => read(desk, 'operation', { operationId: pending.operationId }), result => result.phase !== 'running')).phase, 'succeeded');
    const installed = (await manager.listAsync()).find(g => g.manifest.id === 'managed-file-test');
    assert.ok(installed?.enabled && installed.namespace === 'local' && installed.approval.state === 'approved');

    const cancelled = await openInstall(phone, await upload(phone, '1.1.0'));
    assert.equal(cancelled.phase, 'confirmation');
    await read(phone, 'cancel', { operationId: cancelled.operationId });
    assert.equal((await until(() => read(phone, 'operation', { operationId: cancelled.operationId }), result =>
      result.phase !== 'running' && result.phase !== 'confirmation')).phase, 'cancelled');
    const stale = await openInstall(phone, await upload(phone, '1.2.0'));
    assert.equal(stale.phase, 'confirmation');
    await host.revoke('plugin-phone');
    const afterRevoke = await phone.management('answer', {
      operationId: stale.operationId, requestId: stale.consent.requestId, confirmed: true,
    }).catch(() => ({ ok: false }));
    assert.equal(afterRevoke.ok, false);
    const current = await read(desk, 'snapshot', { read: 'installed' });
    assert.equal(current.ghosts.find(g => g.instanceKey === installed.instanceKey)?.manifest.version, '1.0.0');

    const update = await openInstall(desk, await upload(desk, '1.3.0'));
    assert.equal(update.phase, 'confirmation', JSON.stringify(update));
    await read(desk, 'answer', { operationId: update.operationId, requestId: update.consent.requestId, confirmed: true });
    const updated = await until(() => read(desk, 'operation', { operationId: update.operationId }), result => result.phase !== 'running');
    assert.equal(updated.phase, 'succeeded', JSON.stringify(updated));
    const replacement = (await manager.listAsync()).find(g => g.instanceKey === installed.instanceKey);
    assert.equal(replacement?.manifest.version, '1.3.0');
    assert.notDeepEqual(replacement.approval, installed.approval);
    blockedCredentialCleanup = installed.instanceKey;
    const removeId = randomUUID();
    await read(desk, 'begin', { kind: 'uninstall', operationId: removeId,
      expectedInstalledApproval: ghostInstallApprovalToken(replacement.approval) }, installed.instanceKey);
    const removed = await until(() => read(desk, 'operation', { operationId: removeId }), result => result.phase !== 'running');
    assert.equal(removed.phase, 'failed', JSON.stringify(removed));
    assert.ok((await fs.stat(replacement.dir)).isDirectory());
    const blocked = await openInstall(desk, await upload(desk, '1.4.0'));
    assert.equal(blocked.phase, 'failed', JSON.stringify(blocked));
    assert.equal(blocked.errorCode, 'GHOST_REINSTALL_STARTUP_CLEANUP_PENDING');
    blockedCredentialCleanup = undefined;
    await manager.retryInterruptedMutationsAfterDbReady();
    await assert.rejects(fs.stat(replacement.dir), { code: 'ENOENT' });
    assert.deepEqual((await manager.listAsync()).map(g => g.instanceKey), [legacy[1].instanceKey]);
  });
  await host.revoke('plugin-phone');
  const revoked = await phone.management('snapshot', { read: 'installed' }).catch(() => ({ ok: false }));
  assert.equal(revoked.ok, false);
  assert.equal((await desk.management('snapshot', { read: 'installed' })).ok, true);
});

test('Host exposes official plugin market capabilities, detail, and interactive install over Device Link', {
  timeout: 50_000,
}, async t => {
  const cleanup = lifoCleanup(t);
  const profile = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-remote-market-')));
  cleanup.after(() => fs.rm(profile, { recursive: true, force: true }));
  const hostIdentity = generateIdentity('plugin-market-host');
  const { root, bootstrap } = createPrivateNetwork('Plugin market fixture', hostIdentity);
  const ownerId = bootstrap.ownerCertificate.subject;
  configureHostOwner({ userDataDir: profile, ownerId });
  cleanup.after(() => commitVolatileAppSession('signed-out', null, true));
  const relay = await startAgentNetRelay({ dataDir: path.join(profile, 'relay'), bootstrap });
  cleanup.after(() => relay.close());
  const module = await WebAssembly.compile(await fs.readFile(
    new URL('../../../../packages/agent-net-core/prebuilt/core.wasm', import.meta.url),
  ));
  const hostApi = new AgentNetClient(relay.url, hostIdentity, bootstrap.ownerCertificate, bootstrap.rootPublicKey);
  const openSocket = (api) => AgentNetSocket.open({
    client: api, userId: ownerId, module, udp: false, lanDiscovery: false,
  });
  const desktopMember = generateIdentity('plugin-market-desktop');
  const { joinCode } = await hostApi.request('POST', '/join-codes');
  const join = createJoinRequest(desktopMember, bootstrap.networkId, joinCode, 'plugin-market-desktop', 'fixture-secret');
  await submitJoin(relay.url, join);
  const cert = approveJoin(root, join, 'fixture-secret', ownerId);
  await hostApi.request('POST', '/join-requests/' + join.requestId + '/approve', { certificate: cert });
  const desktopApi = new AgentNetClient(relay.url, desktopMember, cert, bootstrap.rootPublicKey);

  configureGhostSnapshotProcess(parent => createSnapshotProcess(parent));
  const manager = createHostGhostManager({ userDataDir: profile, ownerId, log: console });
  cleanup.after(() => manager.disposeNotificationIndex());
  const runtime = await createHostPluginRuntime({
    profileDir: profile, ownerId, manager,
    assets: { bridgeSource: '', nodeWorker: null, libraryWorker: null, executablePath: null, close: async () => {} },
    credentials: { read: () => null, write: () => {}, remove: () => {} },
    getLoginEmail: () => null, getSession: () => undefined, invalidateFileConfirmations() {}, requestFileConfirmation: async () => false,
    modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }),
    publish: () => {},
  });
  cleanup.after(() => runtime.close());

  const pluginId = 'cremotemarket000000000001';
  const releaseId = 'rel-remote-100';
  const manifest = {
    schemaVersion: 3, minCindyVersion: '0.0.0', id: 'remote-official-plugin', name: 'Remote Official Plugin',
    version: '1.0.0', description: 'Remote market test', author: 'Cindy Official', entry: 'main.js',
    readme: { en: 'README.md' },
  };
  const pkgPath = await writeTestCindyPackage(path.join(profile, 'remote-official.cindy'), manifest, {
    'main.js': '// ok\n',
    'README.md': '# Remote Official Plugin\n\nOver Device Link.\n',
  });
  const pkgBytes = await fs.readFile(pkgPath);
  const pkgSha256 = createHash('sha256').update(pkgBytes).digest('hex');

  let baseUrl = '';
  const summaryPayload = () => ({
    id: pluginId,
    ghostId: manifest.id,
    name: manifest.name,
    description: manifest.description,
    author: manifest.author,
    publisherKind: 'official',
    scope: 'public',
    namespace: null,
    organizationId: null,
    defaultInstall: false,
    currentRelease: {
      id: releaseId,
      version: manifest.version,
      sha256: pkgSha256,
      sizeBytes: pkgBytes.length,
      publishedAt: '2026-12-10T00:00:00.000Z',
      icon: null,
    },
  });
  const marketServer = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? '/', baseUrl);
    if (reqUrl.pathname === '/dev-local/object') {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(pkgBytes.length) });
      res.end(pkgBytes);
      return;
    }
    const json = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const chunks = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const bodyText = Buffer.concat(chunks).toString('utf8');
    if (req.method === 'GET' && reqUrl.pathname === '/api/plugins/catalog') {
      return json(200, {
        schemaVersion: PLUGIN_API_SCHEMA_VERSION,
        plugins: [summaryPayload()],
        nextCursor: null,
        currentOrganization: null,
        counts: { all: 1, public: 1, organization: 0, personal: 0, official: 1, community: 0 },
      });
    }
    if (req.method === 'POST' && reqUrl.pathname === '/api/plugins/resolve') {
      const parsed = JSON.parse(bodyText || '{}');
      return json(200, {
        schemaVersion: PLUGIN_API_SCHEMA_VERSION,
        results: (parsed.targets ?? []).map(target => (
          target.pluginId === pluginId || target.ghostId === manifest.id
            ? { key: target.key, status: 'available', plugin: summaryPayload(), matchesQuery: true }
            : { key: target.key, status: 'unavailable' }
        )),
        removals: [],
        currentOrganization: null,
      });
    }
    if (req.method === 'GET' && reqUrl.pathname === `/api/plugins/${pluginId}`) {
      return json(200, {
        schemaVersion: PLUGIN_API_SCHEMA_VERSION,
        plugin: {
          ...summaryPayload(),
          currentRelease: { ...summaryPayload().currentRelease, manifest: { ...manifest, namespace: null } },
          ...(reqUrl.searchParams.has('readmeLocale')
            ? { readme: { path: 'README.md', markdown: '# Remote Official Plugin\n\nOver Device Link.\n', images: [] } }
            : {}),
        },
        ...(reqUrl.searchParams.get('includeUpdates') === 'true' ? { updates: [] } : {}),
      });
    }
    if (req.method === 'GET' && reqUrl.pathname === `/api/plugins/${pluginId}/releases/${releaseId}/download`) {
      return json(200, {
        pluginId,
        releaseId,
        ghostId: manifest.id,
        namespace: null,
        url: `${baseUrl}/dev-local/object?releaseId=${releaseId}`,
        sizeBytes: pkgBytes.length,
        sha256: pkgSha256,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
    }
    json(404, { code: 'NOT_FOUND', message: 'Unhandled route' });
  });
  await new Promise(resolve => marketServer.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${marketServer.address().port}`;
  cleanup.after(() => new Promise((resolve, reject) => marketServer.close(err => (err ? reject(err) : resolve()))));

  const api = new PluginMarketApi(
    async (apiPath, options) => {
      options.beforeHop?.(baseUrl);
      const response = await fetch(`${baseUrl}${apiPath}`, {
        method: options.method ?? 'GET',
        headers: options.body !== undefined ? { 'content-type': 'application/json' } : undefined,
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      });
      const data = await response.json();
      if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status}`), { statusCode: response.status, ...data });
      return data;
    },
    () => '1.0.0',
    () => baseUrl,
    Date.now,
    undefined,
    () => developmentPluginObjectUrlOptions(baseUrl, true),
  );
  const stamp = getActiveDataOwnerPushStamp();
  const market = createHostPluginMarket({
    api,
    endpoint: () => baseUrl,
    runtime,
    getOwner: () => ({ mode: 'cloud', dataOwnerId: ownerId, generation: stamp.ownerGeneration }),
    getUser: () => ({ id: ownerId, name: 'Remote Tester', email: 'remote@example.com', avatar: null, membershipKind: 'free' }),
    isBoundaryPending: () => false,
    isProfileHeld: () => false,
    hasRunningTurns: () => false,
    downloadRequest: async (url, init) => ({ response: await fetch(url, init) }),
    allowDevelopmentObjectOrigin: true,
    initialSyncDelayMs: null,
  });
  cleanup.after(() => market.dispose());

  const host = createHostDeviceLink({
    profileDir: profile, version: 'test', worktree: createHostWorktreeLifecycle(profile),
    sessionInTurn: () => false, getWsUrl: () => 'ws://127.0.0.1',
    getToken: async () => 'local-test', canRegister: () => true,
    createWebSocket: () => openSocket(hostApi),
    invoke: async () => ({ status: 200, body: {} }),
    subscribe: () => () => {},
    createRuntimeSession: async () => ({}), closeRuntimeSession: async () => {},
    disableShareAvailability: async () => {},
    remotePlugins: { runtime, market: market.remoteMarket },
  });
  cleanup.after(() => host.stop());
  await host.setEnabled(true);
  await until(() => host.state().status === 'online');

  const client = new DeviceLinkClient({
    getWsUrl: () => 'ws://127.0.0.1', getToken: async () => 'local-test',
    getHello: () => ({ deviceName: 'plugin-market-desktop', platform: 'darwin', appVersion: 'test', remoteControlEnabled: false, busy: false }),
    createWebSocket: () => openSocket(desktopApi),
  });
  cleanup.after(() => client.stop());
  client.start();
  await client.waitUntilOnline(4_000);
  await client.openLink(hostIdentity.deviceId, { controllerName: 'plugin-market-desktop', protocolVersion: PROTOCOL_VERSION, appVersion: 'test' }, 5_000);

  const callManagement = async (action, input) => {
    const response = await client.invoke(hostIdentity.deviceId, {
      channel: REMOTE_RESOURCE_INVOKE_CHANNEL,
      args: [{ collectionId: PLUGIN_COLLECTION, actionId: `management:${action}`, client: clientOptions, input }],
    });
    assert.equal(response.ok, true, JSON.stringify(response.error));
    return response.result.result;
  };

  const caps = await callManagement('snapshot', { read: 'capabilities' });
  assert.equal(caps.catalogPaging, true);
  assert.equal(caps.installSource, true);

  const installedSnap = await callManagement('snapshot', { read: 'installed' });
  assert.equal(installedSnap.market.unavailableReason, null);
  assert.equal(installedSnap.installSource, true);

  const catalogPage = await callManagement('snapshot', { read: 'catalog', query: { scope: 'public' } });
  assert.equal(catalogPage.unavailableReason, null);
  assert.equal(catalogPage.items.find(item => item.pluginId === pluginId)?.installState, 'not-installed');

  const marketDetail = await callManagement('market-detail', { pluginId });
  assert.equal(marketDetail.pluginId, pluginId);
  assert.ok(marketDetail.readme?.markdown.includes('Over Device Link.'));

  const operationId = randomUUID();
  await callManagement('begin', { kind: 'install', operationId, pluginId, expectedReleaseId: releaseId });
  const pending = await until(() => callManagement('operation', { operationId }), result => result.phase !== 'running');
  assert.equal(pending.phase, 'confirmation', JSON.stringify(pending));
  assert.equal(pending.consent.facts.kind, 'install');

  await callManagement('answer', { operationId, requestId: pending.consent.requestId, confirmed: true });
  const finished = await until(() => callManagement('operation', { operationId }), result => result.phase !== 'running');
  assert.equal(finished.phase, 'succeeded', JSON.stringify(finished));

  const installed = (await manager.listAsync()).find(g => g.manifest.id === manifest.id && g.namespace === null);
  assert.ok(installed && installed.manifest.version === '1.0.0');
  const ledgerRecord = Object.values(runtime.identity.ledger.read().installations).find(r => r.pluginId === pluginId);
  assert.equal(ledgerRecord?.source, 'market');
});
