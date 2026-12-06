import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { AdapterContext, AdapterManifest, AdapterOperationRow, ValueSchema } from './model/adapters.js';
import { AdapterService, AdapterServiceError, type AdapterServiceConnection, type AdapterServicePorts } from './adapters/service.js';
import { AdapterPolicyStore } from './adapters/policy.js';
import { AdapterTransportError } from './adapters/transport.js';

const connectionId = '4f44fbc2-f6c4-48b5-a605-bda2a89a4403';
const owner: AdapterContext = { project: 'recovery-project', source: 'owner', principalId: 'owner' };
const input = { text: 'Точный сохранённый запрос' };
const call = { connectionId, revision: 'r1', operation: 'reply', input, intent: 'recovery-control' };
const schema: ValueSchema = { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false };

/** Local controlled endpoint and injected transport; this does not qualify the OS executor or GUI. */
function fixture(t: test.TestContext, mode: 'automatic' | 'ask' = 'automatic', status = true) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-recovery-'));
  const profile = path.join(root, 'profile');
  fs.mkdirSync(profile);
  const effectsFile = path.join(root, 'effects.json');
  const manifest: AdapterManifest = {
    protocol: 1,
    id: 'recovery-control',
    version: '1.0.0',
    title: 'Recovery control',
    runtime: 'node',
    entry: 'control.cjs',
    files: ['control.cjs'],
    args: [],
    dependencies: [],
    secretNames: [],
    config: { type: 'object', properties: {}, required: [], additionalProperties: false },
    operations: [
      {
        id: 'reply',
        title: 'Reply',
        access: 'write',
        capability: 'site.reply',
        input: schema,
        output: schema,
        secrets: { preflight: [], execute: [], status: [] },
        timeoutMs: 1000,
        retry: { intervalMs: 0, limit: 0 },
        status,
        events: ['sent', 'accepted', 'started'],
        idempotency: 'key',
        cancelOperation: null,
        artifacts: [],
      },
    ],
  };
  let secretCalls = 0;
  let statusCalls = 0;
  let executeCalls = 0;
  let statusReply: 'pending' | 'unknown' | 'failure' = 'pending';
  const connection: AdapterServiceConnection = {
    preview: {
      manifest,
      directory: root,
      dataDir: profile,
      runtimePath: process.execPath,
      fileHashes: [],
      runtimeHash: 'runtime',
      digest: 'digest',
    },
    revision: 'r1',
    destination: 'control-site',
    config: {},
    digest: 'digest',
    epoch: 'epoch-1',
    rights: [{ connectionId, revision: 'r1', destination: 'control-site', operation: 'reply', capability: 'site.reply', mode }],
    trusted: true,
    revoked: false,
    secrets: async () => {
      secretCalls++;
      return {};
    },
  };
  new AdapterPolicyStore(profile).write(owner.project, { version: 1, epoch: 1, git: {}, trade: [] });
  const timers = new Map<number, () => void>();
  let nextTimer = 0;
  const invoke: NonNullable<AdapterServicePorts['invoke']> = async (_preview, request, _group, onEvent, beforeSpawn) => {
    beforeSpawn();
    const envelope = { protocol: 1 as const, method: request.method, key: request.key, operation: request.operation };
    if (request.method === 'preflight')
      return { ...envelope, state: 'ready', checked: ['connection'], facts: { destination: 'control-site', capability: 'site.reply' } };
    if (request.method === 'status') {
      statusCalls++;
      if (statusReply === 'failure') throw new AdapterTransportError('EXIT');
      return { ...envelope, state: statusReply, externalId: 'control-42' };
    }
    executeCalls++;
    fs.writeFileSync(effectsFile, JSON.stringify({ key: request.key, externalId: 'control-42', count: executeCalls }));
    for (const kind of ['sent', 'accepted', 'started'] as const) {
      const notice = { id: `control-${kind}`, key: request.key, kind, externalId: 'control-42' };
      onEvent(notice);
      onEvent(notice);
    }
    return { ...envelope, state: 'pending', externalId: 'control-42' };
  };
  const services: AdapterService[] = [];
  const open = () => {
    const service = new AdapterService(profile, {
      authorizedHost: true,
      resolve: async () => connection,
      authorizeSpawn: () => undefined,
      invoke,
      invokeVerified: invoke,
      clock: {
        now: () => Date.now(),
        setTimeout(callback) {
          const id = ++nextTimer;
          timers.set(id, callback);
          return id;
        },
        clearTimeout(handle) {
          timers.delete(handle as number);
        },
      },
    });
    services.push(service);
    return service;
  };
  t.after(async () => {
    for (const service of services) await service.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const tick = () => {
    const due = [...timers.values()];
    timers.clear();
    for (const callback of due) callback();
  };
  return {
    open,
    connection,
    manifest,
    tick,
    statusReply: (reply: typeof statusReply) => {
      statusReply = reply;
    },
    counts: () => ({ secretCalls, statusCalls, executeCalls }),
    effect: () => JSON.parse(fs.readFileSync(effectsFile, 'utf8')) as { key: string; externalId: string; count: number },
  };
}

async function untilRow(service: AdapterService, key: string, predicate: (row: AdapterOperationRow) => boolean) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const row = await service.get(owner, key);
    if (predicate(row)) return row;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.fail('recovery did not reach the controlled transition');
}

test('sent, accepted and started remain distinct and deduplicated after reopening the actual journal', async (t) => {
  const f = fixture(t);
  const first = f.open();
  const pending = await first.submit(owner, call);
  assert.equal(pending.state, 'pending');
  await first.close();
  const reopened = f.open();
  const row = await reopened.get(owner, pending.key);
  assert.deepEqual(
    row.events?.map((event) => event.kind),
    ['sent', 'accepted', 'started'],
  );
  assert.equal(new Set(row.events?.map((event) => event.id)).size, 3);
  assert.ok(row.events?.every((event) => Number.isFinite(Date.parse(event.at))));
  assert.ok(row.events?.every((event) => Object.keys(event).sort().join(',') === 'at,externalId,id,kind'));
  assert.equal(row.externalId, 'control-42');
  assert.deepEqual(f.effect(), { key: pending.key, externalId: 'control-42', count: 1 });
  await assert.rejects(reopened.get({ ...owner, project: 'other-project' }, pending.key), /ACCESS/);
});

test('restart after revoking the connection marks a pending write unknown without resolving secrets or dispatching', async (t) => {
  const f = fixture(t);
  const first = f.open();
  const pending = await first.submit(owner, call);
  await first.close();
  f.connection.revoked = true;
  const before = f.counts();
  const reopened = f.open();
  await reopened.recover();
  f.tick();
  const row = await untilRow(reopened, pending.key, (row) => row.code === 'STATUS_ACCESS');
  assert.equal(row.state, 'unknown');
  assert.equal(row.key, pending.key);
  assert.equal(row.externalId, 'control-42');
  assert.deepEqual(f.counts(), before);
  await assert.rejects(reopened.retry(owner, row.key, row.seq), /ACCESS/);
  assert.deepEqual(f.counts(), before);
  assert.equal(f.effect().count, 1);
});

test('unsupported saved status and unavailable current status retain unknown rather than a pending promise', async (t) => {
  for (const savedStatus of [false, true]) {
    const f = fixture(t, 'automatic', savedStatus);
    const first = f.open();
    const pending = await first.submit(owner, { ...call, intent: `unsupported-${savedStatus}` });
    await first.close();
    f.manifest.operations[0]!.status = false;
    const before = f.counts();
    const reopened = f.open();
    await reopened.recover();
    f.tick();
    const row = await untilRow(reopened, pending.key, (row) => row.code === 'STATUS_UNAVAILABLE');
    assert.equal(row.state, 'unknown');
    assert.equal(row.externalId, 'control-42');
    assert.deepEqual(f.counts(), before);
  }
});

test('a working status response can remain pending and never replays the accepted operation', async (t) => {
  const f = fixture(t);
  const first = f.open();
  const pending = await first.submit(owner, call);
  await first.close();
  const reopened = f.open();
  await reopened.recover();
  f.tick();
  const row = await untilRow(reopened, pending.key, () => f.counts().statusCalls === 1);
  assert.equal(row.state, 'pending');
  assert.equal(row.externalId, 'control-42');
  assert.equal(f.counts().executeCalls, 1);
  assert.equal(f.effect().count, 1);
});

test('status transport failure keeps the outcome unknown and denies an unproven write retry', async (t) => {
  const f = fixture(t);
  const first = f.open();
  const pending = await first.submit(owner, call);
  await first.close();
  f.statusReply('failure');
  const reopened = f.open();
  await assert.rejects(
    reopened.reconcile(owner, pending.key),
    (error: unknown) => error instanceof AdapterTransportError && error.code === 'EXIT',
  );
  const row = await reopened.get(owner, pending.key);
  assert.equal(row.state, 'unknown');
  assert.equal(row.output, undefined);
  assert.equal(row.externalId, 'control-42');
  await assert.rejects(reopened.retry(owner, row.key, row.seq), /RETRY_UNSAFE/);
  assert.equal(f.counts().executeCalls, 1);
  assert.equal(f.effect().count, 1);
  f.statusReply('pending');
  const confirmedPending = await reopened.reconcile(owner, row.key);
  assert.equal(confirmedPending.state, 'pending');
  assert.equal(confirmedPending.code, undefined, 'a successful fresh status must clear the stale unknown diagnostic');
  assert.equal(f.counts().executeCalls, 1);
});

test('the exact Ask survives reopening and only a current owner key and sequence can resolve it', async (t) => {
  const f = fixture(t, 'ask');
  const first = f.open();
  const ask = await first.submit(owner, call);
  assert.equal(ask.state, 'ask');
  await first.close();
  const reopened = f.open();
  const restored = await reopened.get(owner, ask.key);
  assert.equal(restored.state, 'ask');
  assert.equal(restored.seq, ask.seq);
  assert.deepEqual(restored.call, ask.call);
  assert.equal(restored.key, ask.key);
  assert.deepEqual(restored.context, owner);
  await assert.rejects(
    reopened.decide(owner, ask.key, ask.seq + 1, true),
    (error: unknown) => error instanceof AdapterServiceError && error.code === 'SEQUENCE',
  );
  assert.equal(f.counts().executeCalls, 0);
  assert.equal((await reopened.decide(owner, ask.key, ask.seq, false)).state, 'denied');
  assert.equal(f.counts().executeCalls, 0);
});
