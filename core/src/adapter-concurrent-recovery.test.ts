import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { AdapterContext, AdapterManifest, AdapterOperationRow, ValueSchema } from './model/adapters.js';
import { AdapterService, type AdapterServiceConnection, type AdapterServicePorts } from './adapters/service.js';
import type { AdapterJournal, AdapterJournalRecord } from './adapters/journal.js';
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
  const open = (resolve: AdapterServicePorts['resolve'] = async () => connection, cancel?: AdapterServicePorts['cancel']) => {
    const service = new AdapterService(profile, {
      authorizedHost: true,
      resolve,
      ...(cancel ? { cancel } : {}),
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

const journalOf = (service: AdapterService) => (service as unknown as { journal: AdapterJournal }).journal;

for (const cancelAvailable of [false, true]) {
  test(
    'natural recovery order preserves a concurrent Stop with ' + (cancelAvailable ? 'cancel acknowledgement' : 'unverified local stop'),
    async (t) => {
      const f = fixture(t);
      const first = f.open();
      let target: AdapterJournalRecord | undefined;
      // Choose a real A-before-B ordering from the unchanged durable scan. No list override.
      for (let attempt = 0; attempt < 16 && !target; attempt++) {
        f.manifest.operations[0]!.status = true;
        const a = await first.submit(owner, { ...call, input: { text: 'poll ' + attempt }, intent: 'poll-' + attempt });
        await first.reconcile(owner, a.key);
        f.manifest.operations[0]!.status = false;
        await first.submit(owner, { ...call, input: { text: 'manual ' + attempt }, intent: 'manual-' + attempt });
        const rows = journalOf(first).list();
        const position = rows.findIndex((record) => record.retry.status && (record.retryState?.status.count ?? 0) >= 1);
        if (position >= 0) target = rows.slice(position + 1).find((record) => !record.retry.status);
      }
      assert.ok(target, 'the real scan must contain an exhausted A before a no-status B');
      const targetKey = target.row.key;
      const targetSeq = target.row.seq;
      const before = f.counts();
      const beforeEffect = f.effect();
      await first.close();
      f.manifest.operations[0]!.status = true;
      let entered!: () => void;
      let release!: () => void;
      const checking = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const wait = new Promise<void>((resolve) => {
        release = resolve;
      });
      let cancellations = 0;
      const reopened = f.open(
        async () => {
          entered();
          await wait;
          return f.connection;
        },
        cancelAvailable
          ? async () => {
              cancellations++;
            }
          : undefined,
      );
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('availability barrier timed out')), 5000);
      });
      const recovery = reopened.recover();
      let stopped!: AdapterOperationRow;
      let stopRecord!: AdapterJournalRecord;
      try {
        await Promise.race([checking, timeout]);
        stopped = await reopened.stop(owner, targetKey, targetSeq);
        stopRecord = journalOf(reopened).get(targetKey);
        assert.equal(stopped.seq, targetSeq + 1);
        assert.equal(stopped.code, cancelAvailable ? 'OUTCOME_UNKNOWN' : 'LOCAL_STOP_UNVERIFIED');
      } finally {
        if (timer) clearTimeout(timer);
        release();
        await recovery;
      }
      const saved = await reopened.get(owner, targetKey);
      assert.deepEqual(saved, stopped, 'recovery must skip the superseded B snapshot, including the precise Stop reason');
      assert.deepEqual(journalOf(reopened).get(targetKey), stopRecord, 'the durable Stop witness must not be rewritten');
      assert.deepEqual(f.counts(), before, 'no execute, status, or secret resolution may be added');
      assert.deepEqual(f.effect(), beforeEffect);
      assert.equal(cancellations, cancelAvailable ? 1 : 0);
    },
  );

  test(
    'availability await preserves Stop on the same operation with ' +
      (cancelAvailable ? 'cancel acknowledgement' : 'unverified local stop'),
    async (t) => {
      const f = fixture(t);
      const first = f.open();
      const pending = await first.submit(owner, call);
      await first.reconcile(owner, pending.key);
      const before = f.counts();
      await first.close();
      f.connection.revoked = true;
      let entered!: () => void;
      let release!: () => void;
      const checking = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const wait = new Promise<void>((resolve) => {
        release = resolve;
      });
      let cancellations = 0;
      const reopened = f.open(
        async () => {
          entered();
          await wait;
          return f.connection;
        },
        cancelAvailable
          ? async () => {
              cancellations++;
            }
          : undefined,
      );
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('availability barrier timed out')), 5000);
      });
      const recovery = reopened.recover();
      let stopped!: AdapterOperationRow;
      let stopRecord!: AdapterJournalRecord;
      try {
        await Promise.race([checking, timeout]);
        stopped = await reopened.stop(owner, pending.key, pending.seq);
        stopRecord = journalOf(reopened).get(pending.key);
      } finally {
        if (timer) clearTimeout(timer);
        release();
        await recovery;
      }
      assert.deepEqual(await reopened.get(owner, pending.key), stopped);
      assert.deepEqual(journalOf(reopened).get(pending.key), stopRecord);
      assert.deepEqual(f.counts(), before);
      assert.equal(cancellations, cancelAvailable ? 1 : 0);
    },
  );
}
