import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { AdapterContext, AdapterManifest, AdapterNotice, AdapterPreview, AdapterRequest } from './model/adapters.js';
import {
  AdapterService,
  AdapterServiceError,
  type AdapterServiceClock,
  type AdapterServiceConnection,
  type AdapterServicePorts,
} from './adapters/service.js';
import { AdapterPolicyStore, type ProjectAdapterPolicy } from './adapters/policy.js';
import { AdapterTransportError } from './adapters/transport.js';
import { AdapterJournal, AdapterJournalError } from './adapters/journal.js';
import type { AdapterJournalRecord } from './adapters/journal.js';
import { canonical } from './adapters/schema.js';
import type { AdapterControlProbe } from './adapters/control-probe.js';

const id = '4f44fbc2-f6c4-48b5-a605-bda2a89a4403';
const owner: AdapterContext = { project: 'project-a', source: 'owner', principalId: 'owner' };
const schema = { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false } as const;
class TestClock implements AdapterServiceClock {
  private nextId = 0;
  private readonly timers = new Map<number, { at: number; callback: () => void }>();
  constructor(private current: number) {}
  now(): number {
    return this.current;
  }
  setTimeout(callback: () => void, delayMs: number): number {
    const id = ++this.nextId;
    this.timers.set(id, { at: this.current + delayMs, callback });
    return id;
  }
  clearTimeout(handle: unknown): void {
    if (typeof handle === 'number') this.timers.delete(handle);
  }
  advanceTo(target: number): void {
    if (target < this.current) throw new Error('test clock cannot move backwards');
    this.current = target;
    const due = [...this.timers.entries()].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at);
    for (const [id, timer] of due) {
      this.timers.delete(id);
      timer.callback();
    }
  }
  pending(): number {
    return this.timers.size;
  }
}
async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (condition()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.ok(condition(), 'expected transition did not reach its test barrier');
}
function manifest(): AdapterManifest {
  return {
    protocol: 1,
    id: 'reply-package',
    version: '1.0.0',
    title: 'Reply',
    runtime: 'node',
    entry: 'index.cjs',
    files: ['index.cjs'],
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
        input: schema as never,
        output: schema as never,
        secrets: { preflight: [], execute: [], status: [] },
        timeoutMs: 1000,
        retry: { intervalMs: 0, limit: 3 },
        status: true,
        events: ['sent', 'accepted'],
        idempotency: 'key',
        cancelOperation: null,
        artifacts: ['receipt'],
      },
    ],
  };
}
function fixture(
  t: test.TestContext,
  mode: 'ask' | 'automatic',
  failAfterSpawn = false,
  verified = true,
  failPreflightOnce = false,
  unknownAfterSpawn = false,
  statusAbsent = false,
  trustedRetry = false,
  failStatus = false,
  statusSuccess = false,
) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-service-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const preview: AdapterPreview = {
    manifest: manifest(),
    directory: profile,
    dataDir: profile,
    runtimePath: process.execPath,
    fileHashes: [],
    runtimeHash: 'runtime-hash',
    digest: 'digest-1',
    installedPath: path.join(profile, 'installed'),
  };
  const connection: AdapterServiceConnection = {
    preview,
    revision: 'r1',
    destination: 'site-a',
    config: {},
    digest: 'digest-1',
    epoch: 'epoch-1',
    rights: [{ connectionId: id, revision: 'r1', destination: 'site-a', operation: 'reply', capability: 'site.reply', mode }],
    trusted: true,
    revoked: false,
    secrets: async () => ({}),
  };
  new AdapterPolicyStore(profile).write(owner.project, {
    version: 1,
    epoch: 1,
    git: {},
    trade: [],
  });
  let effects = 0;
  let preflights = 0;
  let transportCalls = 0;
  let secretCalls = 0;
  let preflightFailurePending = failPreflightOnce;
  let statusCalls = 0;
  const executeKeys: string[] = [];
  const preflightControl: { wait?: () => Promise<void> } = {};
  connection.secrets = async () => {
    secretCalls++;
    return {};
  };
  const invoke = async (
    _preview: AdapterPreview,
    request: AdapterRequest,
    _group: string,
    _onEvent: (n: AdapterNotice) => void,
    beforeSpawn: () => void,
  ) => {
    transportCalls++;
    if (request.method === 'preflight') {
      preflights++;
      await preflightControl.wait?.();
      if (preflightFailurePending) {
        preflightFailurePending = false;
        throw new AdapterTransportError('EXIT');
      }
      return {
        protocol: 1,
        method: 'preflight',
        key: request.key,
        operation: request.operation,
        state: 'ready',
        checked: ['runtime', 'config', 'connection'],
        facts: { destination: 'site-a', capability: 'site.reply' },
      } as never;
    }
    beforeSpawn();
    if (request.method === 'execute') {
      effects++;
      executeKeys.push(request.key);
      if (failAfterSpawn) throw new AdapterTransportError('TIMEOUT', 'unverified');
      if (unknownAfterSpawn && effects === 1)
        return { protocol: 1, method: 'execute', key: request.key, operation: request.operation, state: 'unknown' } as never;
      _onEvent({ id: 'notice-1', key: request.key, kind: 'sent', externalId: 'external-1' });
      return {
        protocol: 1,
        method: 'execute',
        key: request.key,
        operation: request.operation,
        state: 'succeeded',
        externalId: 'external-1',
        output: { text: 'sent' },
        artifacts: { receipt: 'sent' },
      } as never;
    }
    statusCalls++;
    if (failStatus) throw new AdapterTransportError('EXIT');
    if (statusSuccess)
      return {
        protocol: 1,
        method: 'status',
        key: request.key,
        operation: request.operation,
        state: 'succeeded',
        output: { text: 'sent' },
        artifacts: { receipt: 'sent' },
        externalId: 'external-1',
      } as never;
    return {
      protocol: 1,
      method: 'status',
      key: request.key,
      operation: request.operation,
      state: statusAbsent ? 'absent' : 'unknown',
    } as never;
  };
  const ports = {
    authorizedHost: true,
    resolve: async () => connection,
    authorizeSpawn: () => undefined,
    invoke,
    ...(verified ? { invokeVerified: invoke } : {}),
    ...(trustedRetry
      ? {
          trustedRetry: {
            allows: (details: { connectionId: string; packageId: string; digest: string; destination: string; operation: string }) =>
              details.connectionId === id &&
              details.packageId === 'reply-package' &&
              details.digest === 'digest-1' &&
              details.destination === 'site-a' &&
              details.operation === 'reply',
            confirmsAbsent: (_details: unknown, reply: { state: string }) => reply.state === 'absent',
          },
        }
      : {}),
  };
  const createService = (overrides: Partial<AdapterServicePorts> = {}) => new AdapterService(profile, { ...ports, ...overrides });
  const service = createService();
  t.after(() => service.close());
  return {
    service,
    createService,
    setPreflightBarrier: (wait: () => Promise<void>) => (preflightControl.wait = wait),
    profile,
    connection,
    invoke,
    effects: () => effects,
    preflights: () => preflights,
    transportCalls: () => transportCalls,
    secretCalls: () => secretCalls,
    statusCalls: () => statusCalls,
    executeKeys: () => [...executeKeys],
    preview,
  };
}

test('host control probe association precedes intent dedup, stays private and survives Ask/restart without raw adoption', async (t) => {
  const f = fixture(t, 'ask');
  await f.service.close();
  const probe: AdapterControlProbe = {
    version: 1,
    kind: 'job-control-apply',
    sourceId: randomUUID(),
    sourceVersion: 1,
    optionId: 'a'.repeat(64),
    pinsHash: 'b'.repeat(64),
  };
  let current = true;
  const ports: NonNullable<AdapterServicePorts['jobTargets']> = {
    entry: (ctx, _call, association) => {
      if (!current || ctx.source !== 'owner' || canonical(association as never) !== canonical(probe as never))
        throw new Error('PRIVATE_SOURCE_PATH');
    },
    resolve: () => 'c'.repeat(64),
    legacy: () => null,
  };
  let service = f.createService({ jobTargets: ports });
  const call = jobCall('reserved-control-probe');
  await assert.rejects(service.submit(owner, call), { code: 'JOB_TARGET_UNAVAILABLE' });
  assert.equal((await service.list(owner)).length, 0, 'Raw entry cannot occupy the reserved intent');
  const row = await service.submitControlProbe(owner, call, probe);
  assert.equal(row.state, 'ask');
  assert.equal(JSON.stringify(row).includes('controlProbe'), false);
  assert.equal(JSON.stringify(row).includes(probe.pinsHash), false);
  assert.deepEqual(service.readNativeWriteProof(owner, row.key).controlProbe, probe);
  await assert.rejects(service.submit(owner, call), { code: 'JOB_TARGET_UNAVAILABLE' });
  assert.equal(f.effects(), 0);
  await service.close();
  service = f.createService({ jobTargets: ports });
  t.after(() => service.close());
  assert.equal((await service.submitControlProbe(owner, call, probe)).key, row.key);
  await assert.rejects(service.submitControlProbe(owner, call, { ...probe, sourceVersion: 2 }), { code: 'JOB_TARGET_UNAVAILABLE' });
  const journal = (service as unknown as { journal: AdapterJournal }).journal;
  const saved = journal.get(row.key);
  assert.deepEqual(saved.controlProbe, probe);
  saved.controlProbe!.pinsHash = 'd'.repeat(64);
  assert.throws(() => journal.save(saved), { code: 'JOURNAL_CORRUPT' });
  current = false;
  const denied = await service.decide(owner, row.key, row.seq, true);
  assert.equal(denied.code, 'JOB_TARGET_UNAVAILABLE');
  assert.equal(journal.get(row.key).consent?.consumed, false);
  assert.equal(f.effects(), 0);
});

test('a generic row cannot be retrofitted with a probe and a probe cannot exist without a qualified target', async (t) => {
  const f = fixture(t, 'ask');
  const row = await f.service.submit(owner, jobCall('generic-probe-no-retrofit'));
  const probe: AdapterControlProbe = {
    version: 1,
    kind: 'job-control-apply',
    sourceId: randomUUID(),
    sourceVersion: 1,
    optionId: 'a'.repeat(64),
    pinsHash: 'b'.repeat(64),
  };
  const journal = (f.service as unknown as { journal: AdapterJournal }).journal;
  const record = journal.get(row.key);
  record.controlProbe = probe;
  assert.throws(() => journal.save(record), { code: 'JOURNAL_CORRUPT' });
  await f.service.close();
  const service = f.createService({ jobTargets: { entry: () => undefined, resolve: () => null, legacy: () => null } });
  t.after(() => service.close());
  await assert.rejects(
    service.submitControlProbe(owner, { ...jobCall('unqualified-control'), input: { text: 'distinct control' } }, probe),
    { code: 'JOB_TARGET_UNAVAILABLE' },
  );
  await assert.rejects(service.submitControlProbe(owner, jobCall('generic-probe-no-retrofit'), probe), { code: 'INTENT_CONFLICT' });
  assert.equal((await service.list(owner)).length, 1);
});

test('rejected async job entry fails closed without an unhandled rejection, journal create or spent consent', async (t) => {
  const f = fixture(t, 'ask');
  await f.service.close();
  let rejectAsync = true;
  const service = f.createService({
    jobTargets: {
      entry: () => (rejectAsync ? Promise.reject(new Error('PRIVATE_HOST_PATH')) : undefined),
      resolve: () => 'a'.repeat(64),
      legacy: () => null,
    },
  });
  t.after(() => service.close());
  await assert.rejects(service.submit(owner, jobCall('async-entry-before-create')), { code: 'JOB_TARGET_UNAVAILABLE' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await service.list(owner)).length, 0);
  assert.equal(f.transportCalls(), 0);
  assert.equal(f.secretCalls(), 0);
  rejectAsync = false;
  const row = await service.submit(owner, jobCall('async-entry-before-consent'));
  assert.equal(row.state, 'ask');
  rejectAsync = true;
  const result = await service.decide(owner, row.key, row.seq, true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(result.code, 'JOB_TARGET_UNAVAILABLE');
  assert.equal(JSON.stringify(result).includes('PRIVATE_'), false);
  assert.equal((service as unknown as { journal: AdapterJournal }).journal.get(row.key).consent?.consumed, false);
  assert.equal(f.effects(), 0);
});

test('owner Stop rejects a stale or concurrently superseded sequence without a second cancellation', async (t) => {
  const f = fixture(t, 'ask');
  await f.service.close();
  let cancellations = 0;
  const service = f.createService({
    cancel: async () => {
      cancellations++;
    },
  });
  t.after(() => service.close());
  const row = await service.submit(owner, jobCall('stop-sequence-control'));
  await assert.rejects(service.stop(owner, row.key, row.seq - 1), { code: 'SEQUENCE' });
  assert.equal((await service.get(owner, row.key)).seq, row.seq);
  assert.equal(cancellations, 0);
  const first = service.stop(owner, row.key, row.seq);
  const superseded = service.stop(owner, row.key, row.seq);
  const stopped = await first;
  await assert.rejects(superseded, { code: 'SEQUENCE' });
  assert.equal(stopped.state, 'blocked');
  assert.equal(stopped.code, 'STOPPED_BEFORE_SEND');
  assert.equal(cancellations, 1);
  await service.stop(owner, row.key);
  assert.equal(cancellations, 2, 'The trusted internal stop-by-key path remains available');
});

test('exhausted status recovery rechecks local availability without secrets or a new external attempt', async (t) => {
  for (const change of ['healthy', 'revoked', 'unsupported'] as const) {
    const f = fixture(t, 'automatic');
    await f.service.close();
    f.preview.manifest.operations[0].retry.limit = 0;
    const pending: NonNullable<AdapterServicePorts['invoke']> = async (preview, request, group, onEvent, beforeSpawn) => {
      if (request.method === 'execute' || request.method === 'status') {
        beforeSpawn();
        return { protocol: 1, method: request.method, key: request.key, operation: request.operation, state: 'pending' };
      }
      return f.invoke(preview, request, group, onEvent, beforeSpawn);
    };
    const service = f.createService({ invoke: pending, invokeVerified: pending });
    const row = await service.submit(owner, jobCall(`exhausted-status-${change}`));
    await service.reconcile(owner, row.key);
    const before = { secrets: f.secretCalls(), transport: f.transportCalls() };
    await service.close();
    if (change === 'revoked') f.connection.revoked = true;
    if (change === 'unsupported') f.preview.manifest.operations[0].status = false;
    const reopened = f.createService();
    t.after(() => reopened.close());
    await reopened.recover();
    const result = await reopened.get(owner, row.key);
    assert.equal(result.state, change === 'healthy' ? 'pending' : 'unknown');
    assert.equal(result.code, change === 'healthy' ? undefined : change === 'revoked' ? 'STATUS_ACCESS' : 'STATUS_UNAVAILABLE');
    assert.deepEqual({ secrets: f.secretCalls(), transport: f.transportCalls() }, before);
    assert.equal((reopened as unknown as { journal: AdapterJournal }).journal.get(row.key).retryState?.status.count, 1);
  }
});

test('ordinary write preparation is bound to the exact active attempt before final admission and remains private', async (t) => {
  const f = fixture(t, 'automatic');
  await f.service.close();
  const ref = { profileId: randomUUID(), attemptId: randomUUID(), ownerId: randomUUID() };
  let observed = 0;
  const service = f.createService({
    invokeVerified: async (preview, request, group, events, admission, _owner, _owned, prepared) => {
      if (request.method === 'execute') {
        assert.ok(prepared);
        prepared(ref);
        observed++;
        const current = JSON.parse(fs.readFileSync(path.join(f.profile, 'adapters', 'operations', `${request.key}.json`), 'utf8'));
        const attempt = current.attempts.find((item: { id: string }) => item.id === current.activeAttemptId);
        assert.deepEqual(attempt.nativeWriteRef, ref);
        assert.equal(attempt.mayHaveSent, false);
      } else assert.equal(prepared, undefined);
      return f.invoke(preview, request, group, events, admission);
    },
  });
  t.after(() => service.close());
  const row = await service.submit(owner, {
    connectionId: id,
    revision: 'r1',
    operation: 'reply',
    input: { text: 'hello' },
    intent: 'native-ref',
  });
  assert.equal(row.state, 'succeeded');
  assert.equal(observed, 1);
  assert.equal(JSON.stringify(row).includes('nativeWriteRef'), false);
  assert.equal(JSON.stringify(row).includes(ref.attemptId), false);
  const proof = service.readNativeWriteProof(owner, row.key);
  assert.equal(proof.issuedCount, 1);
  assert.equal(proof.certain, true);
  assert.equal(proof.quiet, true);
  assert.deepEqual(proof.executedRef, ref);
  assert.ok(proof.executedAt);
  assert.throws(() => service.readQuiescence(owner, row.key), /ACCESS/);
  assert.throws(() => service.readNativeWriteProof({ ...owner, principalId: 'other' }, row.key), /ACCESS/);
  await service.close();
  const journal = new AdapterJournal(f.profile, true);
  t.after(() => journal.close());
  for (const change of ['swap', 'remove', 'id'] as const) {
    const current = journal.get(row.key),
      attempt = current.attempts.find((item) => item.method === 'execute')!;
    if (change === 'swap') attempt.nativeWriteRef = { ...ref, ownerId: randomUUID() };
    else if (change === 'remove') delete attempt.nativeWriteRef;
    else attempt.id = randomUUID();
    assert.throws(
      () => journal.save(current),
      (error) => error instanceof AdapterJournalError && error.code === 'JOURNAL_CORRUPT',
    );
  }
});

test('safe owner failure diagnostics persist on the exact private attempt without changing unknown hold or public rows', async (t) => {
  const f = fixture(t, 'automatic');
  await f.service.close();
  const diagnostic = { version: 1, phase: 'ready', startSent: false, osCode: 'ENOENT', failure: 'OWNER_UNAVAILABLE' } as const;
  const service = f.createService({
    invokeVerified: async (preview, request, group, events, admission) => {
      if (request.method !== 'execute') return f.invoke(preview, request, group, events, admission);
      admission();
      throw new AdapterTransportError('OWNER_UNAVAILABLE', 'unverified', diagnostic);
    },
  });
  t.after(() => service.close());
  const row = await service.submit(owner, {
    connectionId: id,
    revision: 'r1',
    operation: 'reply',
    input: { text: 'synthetic' },
    intent: 'safe-owner-diagnostic',
  });
  assert.equal(row.state, 'unknown');
  assert.equal(JSON.stringify(row).includes('ownerDiagnostic'), false);
  const file = path.join(f.profile, 'adapters', 'operations', `${row.key}.json`),
    record = JSON.parse(fs.readFileSync(file, 'utf8')) as AdapterJournalRecord;
  const attempt = record.attempts.find((attempt) => attempt.method === 'execute')!;
  assert.deepEqual(attempt.ownerDiagnostic, diagnostic);
  assert.equal(attempt.mayHaveSent, true);
  assert.equal(attempt.localStop, 'unverified');
  assert.equal(record.attempts.filter((attempt) => attempt.method === 'execute').length, 1);
  await service.close();
  const journal = new AdapterJournal(f.profile, true);
  t.after(() => journal.close());
  assert.equal(journal.get(row.key).row.state, 'unknown');
  assert.deepEqual(
    journal.get(row.key).attempts.find((attempt) => attempt.id === record.attempts.find((a) => a.method === 'execute')?.id)
      ?.ownerDiagnostic,
    diagnostic,
  );
  const changed = journal.get(row.key);
  changed.attempts.find((a) => a.method === 'execute')!.ownerDiagnostic = { ...diagnostic, phase: 'running', startSent: true };
  assert.throws(() => journal.save(changed), { code: 'JOURNAL_CORRUPT' });
});

test('service deduplicates owner intent and consumes one Ask before one effect', async (t) => {
  const f = fixture(t, 'ask');
  const call = { connectionId: id, revision: 'r1', operation: 'reply', input: { text: 'hello' }, intent: 'daily-reply' };
  const [a, b] = await Promise.all([f.service.submit(owner, call), f.service.submit(owner, call)]);
  assert.equal(a.key, b.key);
  assert.equal(a.state, 'ask');
  assert.equal(f.effects(), 0);
  const done = await f.service.decide(owner, a.key, a.seq, true);
  assert.equal(done.state, 'succeeded');
  assert.deepEqual(done.artifactIds, ['receipt']);
  assert.equal(fs.readFileSync(path.join(f.profile, 'adapters', 'artifacts', done.key, 'receipt.txt'), 'utf8'), 'sent');
  assert.equal(f.effects(), 1);
  f.service.close();
  const recovered = new AdapterJournal(f.profile, true);
  const stored = recovered.get(done.key);
  assert.equal(stored.events.length, 1);
  assert.equal(stored.events[0]?.externalId, 'external-1');
  assert.equal(stored.attempts.at(-1)?.result, 'succeeded');
  recovered.close();
  await assert.rejects(f.service.decide(owner, a.key, a.seq, true), (e: unknown) => e instanceof AdapterServiceError);
});

test('unfinished Ask holds equivalent writes across restart and completed success releases the scope', async (t) => {
  const f = fixture(t, 'ask');
  const call = { connectionId: id, revision: 'r1', operation: 'reply', input: { text: 'one target' }, intent: 'ask-first' };
  const first = await f.service.submit(owner, call);
  assert.equal(first.state, 'ask');
  await f.service.close();

  const restarted = f.createService();
  t.after(() => restarted.close());
  await assert.rejects(
    restarted.submit(owner, { ...call, intent: 'ask-second' }),
    (error: unknown) => error instanceof AdapterServiceError && error.code === 'CONFLICT',
  );
  assert.equal(f.effects(), 0);
  const completed = await restarted.decide(owner, first.key, first.seq, true);
  assert.equal(completed.state, 'succeeded');
  assert.equal(f.effects(), 1);
  const next = await restarted.submit(owner, { ...call, intent: 'ask-after-success' });
  assert.equal(next.state, 'ask');
  assert.notEqual(next.key, first.key);
});

test('parallel equivalent Automatic write loses before either executor runs', async (t) => {
  const f = fixture(t, 'automatic');
  let markStarted!: () => void;
  const entered = new Promise<void>((resolve) => (markStarted = resolve));
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  f.setPreflightBarrier(async () => {
    markStarted();
    await held;
  });
  const firstRequest = f.service.submit(owner, {
    connectionId: id,
    revision: 'r1',
    operation: 'reply',
    input: { text: 'parallel-target' },
    intent: 'parallel-first',
  });
  await entered;
  await assert.rejects(
    f.service.submit(owner, {
      connectionId: id,
      revision: 'r1',
      operation: 'reply',
      input: { text: 'parallel-target' },
      intent: 'parallel-second',
    }),
    (error: unknown) => error instanceof AdapterServiceError && error.code === 'CONFLICT',
  );
  assert.equal(f.effects(), 0);
  release();
  assert.equal((await firstRequest).state, 'succeeded');
  assert.equal(f.effects(), 1);
  assert.equal(
    (
      await f.service.submit(owner, {
        connectionId: id,
        revision: 'r1',
        operation: 'reply',
        input: { text: 'parallel-target' },
        intent: 'parallel-after-success',
      })
    ).state,
    'succeeded',
  );
  assert.equal(f.effects(), 2);
});

test('pre-dispatch retry reserves its equivalent scope before waiting on preflight', async (t) => {
  const f = fixture(t, 'automatic', false, true, true);
  const call = {
    connectionId: id,
    revision: 'r1',
    operation: 'reply',
    input: { text: 'retry-reservation' },
    intent: 'retry-reservation-first',
  };
  const failed = await f.service.submit(owner, call);
  assert.equal(failed.state, 'failed');

  let markStarted!: () => void;
  const entered = new Promise<void>((resolve) => (markStarted = resolve));
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  f.setPreflightBarrier(async () => {
    markStarted();
    await held;
  });
  const retrying = f.service.retry(owner, failed.key, failed.seq);
  await entered;
  await assert.rejects(
    f.service.submit(owner, { ...call, intent: 'retry-reservation-second' }),
    (error: unknown) => error instanceof AdapterServiceError && error.code === 'CONFLICT',
  );
  assert.equal(f.effects(), 0);
  release();
  assert.equal((await retrying).state, 'succeeded');
  assert.equal(f.effects(), 1);
});

test('Ask is invalidated by a project policy epoch change until re-approved', async (t) => {
  const f = fixture(t, 'ask');
  const call = { connectionId: id, revision: 'r1', operation: 'reply', input: { text: 'epoch-bound' }, intent: 'policy-epoch' };
  const pending = await f.service.submit(owner, call);
  const policyStore = new AdapterPolicyStore(f.profile);
  const policy = policyStore.read(owner.project)!;
  policy.epoch++;
  policyStore.write(owner.project, policy);
  const refreshed = await f.service.decide(owner, pending.key, pending.seq, true);
  assert.equal(refreshed.state, 'ask');
  assert.equal(refreshed.seq, pending.seq + 1);
  assert.equal(f.effects(), 0);
  const completed = await f.service.decide(owner, refreshed.key, refreshed.seq, true);
  assert.equal(completed.state, 'succeeded');
  assert.equal(f.effects(), 1);
});

test('Ask epoch changes during execute secret resolution require a new send consent', async (t) => {
  const f = fixture(t, 'ask');
  const store = new AdapterPolicyStore(f.profile);
  let mutateDuringExecute = false;
  f.connection.secrets = async (method) => {
    if (method === 'execute' && mutateDuringExecute) {
      mutateDuringExecute = false;
      const current = store.read(owner.project)!;
      current.epoch++;
      store.write(owner.project, current);
    }
    return {};
  };
  const pending = await f.service.submit(owner, {
    connectionId: id,
    revision: 'r1',
    operation: 'reply',
    input: { text: 'secret-barrier' },
    intent: 'ask-after-secret-barrier',
  });
  mutateDuringExecute = true;
  const refreshed = await f.service.decide(owner, pending.key, pending.seq, true);
  assert.equal(refreshed.state, 'ask');
  assert.equal(refreshed.seq, pending.seq + 2);
  assert.equal(f.effects(), 0);
  await assert.rejects(
    f.service.decide(owner, pending.key, pending.seq, true),
    (e: unknown) => e instanceof AdapterServiceError && e.code === 'SEQUENCE',
  );
  const completed = await f.service.decide(owner, refreshed.key, refreshed.seq, true);
  assert.equal(completed.state, 'succeeded');
  assert.equal(f.effects(), 1);
});

test('Ask remains durable across service restart and still requires the current owner decision', async (t) => {
  const f = fixture(t, 'ask');
  const pending = await f.service.submit(owner, {
    connectionId: id,
    revision: 'r1',
    operation: 'reply',
    input: { text: 'survive restart' },
    intent: 'restart-ask',
  });
  assert.equal(pending.state, 'ask');
  f.service.close();
  const service = new AdapterService(f.profile, {
    authorizedHost: true,
    resolve: async () => f.connection,
    authorizeSpawn: () => undefined,
    invoke: f.invoke,
    invokeVerified: f.invoke,
  });
  t.after(() => service.close());
  assert.equal((await service.get(owner, pending.key)).state, 'ask');
  assert.equal(f.effects(), 0);
  assert.equal((await service.decide(owner, pending.key, pending.seq, true)).state, 'succeeded');
  assert.equal(f.effects(), 1);
});

test('stop and close gate secret-waiting work and retain the profile lock until drain', async (t) => {
  const stopped = fixture(t, 'automatic');
  let releaseSecret!: () => void;
  let enteredSecret!: () => void;
  const waitingSecret = new Promise<void>((resolve) => (enteredSecret = resolve));
  stopped.connection.secrets = async (method) => {
    if (method === 'execute') {
      enteredSecret();
      await new Promise<void>((resolve) => (releaseSecret = resolve));
    }
    return {};
  };
  const pending = stopped.service.submit(owner, {
    connectionId: id,
    revision: 'r1',
    operation: 'reply',
    input: { text: 'stop-before-spawn' },
    intent: 'stop-before-spawn',
  });
  await waitingSecret;
  const key = fs.readdirSync(path.join(stopped.profile, 'adapters', 'operations'))[0]!.slice(0, -5);
  const stoppedRow = await stopped.service.stop(owner, key);
  assert.equal(stoppedRow.code, 'STOPPED_BEFORE_SEND');
  releaseSecret();
  assert.equal((await pending).state, 'blocked');
  assert.equal(stopped.effects(), 0);
  await stopped.service.close();
  await assert.rejects(
    stopped.service.get(owner, key),
    (e: unknown) => e instanceof AdapterServiceError && e.code === 'SERVICE_UNAVAILABLE',
  );

  const closing = fixture(t, 'automatic');
  let releaseClosing!: () => void;
  let enteredClosing!: () => void;
  const closingSecret = new Promise<void>((resolve) => (enteredClosing = resolve));
  closing.connection.secrets = async (method) => {
    if (method === 'execute') {
      enteredClosing();
      await new Promise<void>((resolve) => (releaseClosing = resolve));
    }
    return {};
  };
  const running = closing.service.submit(owner, {
    connectionId: id,
    revision: 'r1',
    operation: 'reply',
    input: { text: 'close-before-spawn' },
    intent: 'close-before-spawn',
  });
  await closingSecret;
  const drained = closing.service.close();
  assert.throws(
    () => new AdapterJournal(closing.profile, true),
    (e: unknown) => e instanceof AdapterJournalError && e.code === 'PROFILE_BUSY',
  );
  releaseClosing();
  assert.notEqual((await running).state, 'succeeded');
  await drained;
  assert.equal(closing.effects(), 0);
  const nextWriter = new AdapterJournal(closing.profile, true);
  nextWriter.close();
  await assert.rejects(
    closing.service.submit(owner, {
      connectionId: id,
      revision: 'r1',
      operation: 'reply',
      input: { text: 'close-before-spawn' },
      intent: 'after-close',
    }),
  );
});

test('close during admitted preflight drains without requesting execute secrets', async (t) => {
  const f = fixture(t, 'automatic');
  let markStarted!: () => void;
  const entered = new Promise<void>((resolve) => (markStarted = resolve));
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  f.setPreflightBarrier(async () => {
    markStarted();
    await held;
  });
  const submitted = f.service.submit(owner, {
    connectionId: id,
    revision: 'r1',
    operation: 'reply',
    input: { text: 'close-preflight' },
    intent: 'close-preflight',
  });
  await entered;
  const closing = f.service.close();
  assert.throws(
    () => new AdapterJournal(f.profile, true),
    (error: unknown) => error instanceof AdapterJournalError && error.code === 'PROFILE_BUSY',
  );
  assert.equal(f.secretCalls(), 1);
  release();
  await submitted;
  await closing;
  assert.equal(f.secretCalls(), 1);
  assert.equal(f.effects(), 0);
  const reopened = new AdapterJournal(f.profile, true);
  const row = reopened.list()[0]?.row;
  assert.equal(row?.state, 'queued');
  reopened.close();
  await assert.rejects(
    f.service.submit(owner, {
      connectionId: id,
      revision: 'r1',
      operation: 'reply',
      input: { text: 'late-close-call' },
      intent: 'late-close-call',
    }),
  );
});

test('stop during held preflight stays blocked across restart and never requests execute secrets', async (t) => {
  for (const mode of ['ask', 'automatic'] as const) {
    const f = fixture(t, mode);
    let markStarted!: () => void;
    const entered = new Promise<void>((resolve) => (markStarted = resolve));
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    f.setPreflightBarrier(async () => {
      markStarted();
      await held;
    });
    const submitted = f.service.submit(owner, {
      connectionId: id,
      revision: 'r1',
      operation: 'reply',
      input: { text: `stop-preflight-${mode}` },
      intent: `stop-preflight-${mode}`,
    });
    await entered;
    const operationFile = fs.readdirSync(path.join(f.profile, 'adapters', 'operations'))[0]!;
    const operationKey = operationFile.slice(0, -5);
    const stopped = await f.service.stop(owner, operationKey);
    assert.equal(stopped.state, 'blocked');
    assert.equal(stopped.code, 'STOPPED_BEFORE_SEND');
    release();
    const lateResult = await submitted;
    assert.equal(lateResult.state, 'blocked');
    assert.equal(lateResult.code, 'STOPPED_BEFORE_SEND');
    assert.equal(f.secretCalls(), 1);
    assert.equal(f.effects(), 0);
    await f.service.close();

    const reopened = f.createService();
    t.after(() => reopened.close());
    const recovered = await reopened.get(owner, operationKey);
    assert.equal(recovered.state, 'blocked');
    assert.equal(recovered.code, 'STOPPED_BEFORE_SEND');
    assert.equal(f.secretCalls(), 1);
    assert.equal(f.effects(), 0);
  }
});

test('Automatic accepts distinct valid inputs within scope without an allowlist', async (t) => {
  const f = fixture(t, 'automatic');
  const a = await f.service.submit(owner, {
    connectionId: id,
    revision: 'r1',
    operation: 'reply',
    input: { text: 'one' },
    intent: 'reply-1',
  });
  const b = await f.service.submit(owner, {
    connectionId: id,
    revision: 'r1',
    operation: 'reply',
    input: { text: 'two' },
    intent: 'reply-2',
  });
  assert.equal(a.state, 'succeeded');
  assert.equal(b.state, 'succeeded');
  assert.equal(f.effects(), 2);
  assert.equal(f.preflights(), 2);
});

test('uncertain write is persisted as unknown and cannot be retried as a duplicate', async (t) => {
  const f = fixture(t, 'automatic', true);
  const row = await f.service.submit(owner, {
    connectionId: id,
    revision: 'r1',
    operation: 'reply',
    input: { text: 'hello' },
    intent: 'daily-reply',
  });
  assert.equal(row.state, 'unknown');
  assert.equal(row.code, 'LOCAL_STOP_UNVERIFIED');
  await assert.rejects(
    f.service.retry(owner, row.key, row.seq),
    (e: unknown) => e instanceof AdapterServiceError && e.code === 'RETRY_UNSAFE',
  );
  assert.equal(f.effects(), 1);
  const before = f.transportCalls();
  f.preview.manifest.operations[0]!.status = false;
  const reconciled = await f.service.reconcile(owner, row.key);
  assert.equal(reconciled.state, 'unknown');
  assert.equal(reconciled.code, 'LOCAL_STOP_UNVERIFIED');
  assert.equal(f.transportCalls(), before);
});

test('repair probing denies ordinary work but permits status for an exact prior key on base bytes', async (t) => {
  const f = fixture(t, 'automatic', false, true, false, true);
  const prior = await f.service.submit(owner, {
    connectionId: id,
    revision: 'r1',
    operation: 'reply',
    input: { text: 'old-key-status' },
    intent: 'old-key-status',
  });
  assert.equal(prior.state, 'unknown');
  const base = { ...f.connection, repairPending: false, repairBase: undefined, repairStatusOnly: undefined };
  f.connection.repairPending = true;
  f.connection.repairBase = base;
  const secretsBefore = f.secretCalls();
  await assert.rejects(
    f.service.submit(owner, {
      connectionId: id,
      revision: 'r1',
      operation: 'reply',
      input: { text: 'new-during-probe' },
      intent: 'new-during-probe',
    }),
    (e: unknown) => e instanceof AdapterServiceError && e.code === 'ACCESS',
  );
  assert.equal(f.secretCalls(), secretsBefore);
  assert.equal(f.effects(), 1);
  assert.equal((await f.service.reconcile(owner, prior.key)).state, 'unknown');
  assert.equal(f.statusCalls(), 1);
  assert.equal(f.executeKeys().length, 1);
});

test('status failures and successful status cannot erase send or unverified-stop risk', async (t) => {
  const uncertain = fixture(t, 'automatic', false, true, false, true, false, false, true);
  const call = { connectionId: id, revision: 'r1', operation: 'reply', input: { text: 'status failure' }, intent: 'status-risk' };
  const row = await uncertain.service.submit(owner, call);
  assert.equal(row.state, 'unknown');
  await assert.rejects(uncertain.service.reconcile(owner, row.key));
  assert.equal((await uncertain.service.get(owner, row.key)).state, 'unknown');
  await assert.rejects(
    uncertain.service.retry(owner, row.key, row.seq),
    (e: unknown) => e instanceof AdapterServiceError && e.code === 'RETRY_UNSAFE',
  );
  await assert.rejects(
    uncertain.service.submit(owner, { ...call, intent: 'status-risk-second-intent' }),
    (e: unknown) => e instanceof AdapterServiceError && e.code === 'CONFLICT',
  );
  assert.equal(uncertain.effects(), 1);

  const stopped = fixture(t, 'automatic', true);
  const interrupted = await stopped.service.submit(owner, { ...call, intent: 'stopped-risk' });
  assert.equal(interrupted.code, 'LOCAL_STOP_UNVERIFIED');
  stopped.preview.manifest.operations[0]!.status = true;
  await stopped.service.reconcile(owner, interrupted.key);
  assert.equal((await stopped.service.get(owner, interrupted.key)).state, 'unknown');
  await assert.rejects(
    stopped.service.submit(owner, { ...call, intent: 'stopped-risk-second-intent' }),
    (e: unknown) => e instanceof AdapterServiceError && e.code === 'CONFLICT',
  );
  assert.equal(stopped.effects(), 1);
});

test('uncertain writes retry only through trusted idempotency contract after exact status absent', async (t) => {
  const closed = fixture(t, 'automatic', false, true, false, true, true, false);
  const request = { connectionId: id, revision: 'r1', operation: 'reply', input: { text: 'uncertain' }, intent: 'trusted-retry' };
  const unknown = await closed.service.submit(owner, request);
  assert.equal(unknown.state, 'unknown');
  await assert.rejects(
    closed.service.retry(owner, unknown.key, unknown.seq),
    (e: unknown) => e instanceof AdapterServiceError && e.code === 'RETRY_UNSAFE',
  );
  assert.equal(closed.statusCalls(), 0);
  assert.equal(closed.effects(), 1);

  const allowed = fixture(t, 'automatic', false, true, false, true, true, true);
  const uncertain = await allowed.service.submit(owner, { ...request, intent: 'registered-retry' });
  assert.equal(uncertain.state, 'unknown');
  const settled = await allowed.service.retry(owner, uncertain.key, uncertain.seq);
  assert.equal(settled.state, 'succeeded');
  assert.equal(allowed.statusCalls(), 1);
  assert.equal(allowed.effects(), 2);
  assert.deepEqual(allowed.executeKeys(), [uncertain.key, uncertain.key]);
});

test('uncertain Ask write requires a distinct retry Ask, then exact fresh absent on the same key', async (t) => {
  const f = fixture(t, 'ask', false, true, false, true, true, true);
  const row = await f.service.submit(owner, {
    connectionId: id,
    revision: 'r1',
    operation: 'reply',
    input: { text: 'retry Ask' },
    intent: 'retry-ask',
  });
  assert.equal(row.state, 'ask');
  const first = await f.service.decide(owner, row.key, row.seq, true);
  assert.equal(first.state, 'unknown');
  assert.equal(f.effects(), 1);
  const retryAsk = await f.service.retry(owner, first.key, first.seq);
  assert.equal(retryAsk.state, 'ask');
  assert.equal(retryAsk.seq, first.seq + 1);
  assert.equal(f.statusCalls(), 0);
  assert.equal(f.effects(), 1);
  const policy = new AdapterPolicyStore(f.profile).read(owner.project)!;
  policy.epoch++;
  new AdapterPolicyStore(f.profile).write(owner.project, policy);
  const refreshed = await f.service.decide(owner, retryAsk.key, retryAsk.seq, true);
  assert.equal(refreshed.state, 'ask');
  assert.equal(f.statusCalls(), 0);
  const completed = await f.service.decide(owner, refreshed.key, refreshed.seq, true);
  assert.equal(completed.state, 'succeeded');
  assert.equal(f.statusCalls(), 1);
  assert.equal(f.effects(), 2);
  assert.deepEqual(f.executeKeys(), [row.key, row.key]);
});

test('status success uses the same durable required-artifact finalizer as execute', async (t) => {
  const f = fixture(t, 'automatic', false, true, false, true, false, false, false, true);
  f.preview.manifest.operations[0]!.retry.intervalMs = 0;
  const row = await f.service.submit(owner, {
    connectionId: id,
    revision: 'r1',
    operation: 'reply',
    input: { text: 'status artifact' },
    intent: 'status-artifact',
  });
  assert.equal(row.state, 'unknown');
  const completed = await f.service.reconcile(owner, row.key);
  assert.equal(completed.state, 'succeeded');
  assert.deepEqual(completed.artifactIds, ['receipt']);
  assert.equal(fs.readFileSync(path.join(f.profile, 'adapters', 'artifacts', row.key, 'receipt.txt'), 'utf8'), 'sent');
  assert.equal((await f.service.reconcile(owner, row.key)).artifactIds.length, 1);
  assert.equal(f.effects(), 1);

  const conflict = fixture(t, 'automatic', false, true, false, true, false, false, false, true);
  conflict.preview.manifest.operations[0]!.retry.intervalMs = 0;
  const uncertain = await conflict.service.submit(owner, {
    connectionId: id,
    revision: 'r1',
    operation: 'reply',
    input: { text: 'artifact conflict' },
    intent: 'artifact-conflict',
  });
  const artifactDir = path.join(conflict.profile, 'adapters', 'artifacts', uncertain.key);
  fs.mkdirSync(artifactDir, { recursive: true });
  fs.writeFileSync(path.join(artifactDir, 'receipt.txt'), 'different');
  const blocked = await conflict.service.reconcile(owner, uncertain.key);
  assert.equal(blocked.state, 'blocked');
  assert.equal(blocked.code, 'ARTIFACT_CONFLICT');
  assert.equal(conflict.effects(), 1);
});

test('status backoff counters survive service restart and continue exponential delay', async (t) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-status-backoff-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const clock = new TestClock(Date.UTC(2026, 11, 3, 10));
  const adapterManifest = manifest();
  adapterManifest.operations[0]!.access = 'read';
  adapterManifest.operations[0]!.retry = { intervalMs: 35, limit: 1 };
  const preview: AdapterPreview = {
    manifest: adapterManifest,
    directory: profile,
    dataDir: profile,
    runtimePath: process.execPath,
    fileHashes: [],
    runtimeHash: 'runtime-hash',
    digest: 'digest-1',
    installedPath: path.join(profile, 'installed'),
  };
  const connection: AdapterServiceConnection = {
    preview,
    revision: 'r1',
    destination: 'site-a',
    config: {},
    digest: 'digest-1',
    epoch: 'epoch-1',
    rights: [{ connectionId: id, revision: 'r1', destination: 'site-a', operation: 'reply', capability: 'site.reply', mode: 'automatic' }],
    trusted: true,
    revoked: false,
    secrets: async () => ({}),
  };
  new AdapterPolicyStore(profile).write(owner.project, { version: 1, epoch: 1, git: {}, trade: [] });
  const key = '23456789-abcd-4abc-8def-0123456789ab';
  const input = { text: 'status' };
  const record: Omit<AdapterJournalRecord, 'version'> = {
    row: {
      key,
      seq: 1,
      state: 'unknown',
      code: 'OUTCOME_UNKNOWN',
      call: { connectionId: id, revision: 'r1', operation: 'reply', input, intent: 'status-backoff' },
      context: owner,
      artifactIds: [],
    },
    inputHash: createHash('sha256').update(canonical(input), 'utf8').digest('hex'),
    config: {},
    digest: 'digest-1',
    policyEpoch: ['epoch-1'],
    events: [],
    attempts: [{ method: 'status', startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), result: 'unknown' }],
    nextAt: new Date(clock.now() + 150).toISOString(),
    access: 'read',
    destination: 'site-a',
    capability: 'site.reply',
    packageId: 'reply-package',
    retry: { intervalMs: 35, limit: 1, status: true, idempotency: 'key' },
  };
  const journal = new AdapterJournal(profile, true);
  journal.create(record);
  journal.close();
  let statusCalls = 0;
  const invoke = async (
    _preview: AdapterPreview,
    request: AdapterRequest,
    _group: string,
    _onEvent: (n: AdapterNotice) => void,
    beforeSpawn: () => void,
  ) => {
    assert.equal(request.method, 'status');
    beforeSpawn();
    statusCalls++;
    return { protocol: 1, method: 'status', key: request.key, operation: request.operation, state: 'unknown' } as never;
  };
  const createService = () =>
    new AdapterService(profile, {
      authorizedHost: true,
      resolve: async () => connection,
      authorizeSpawn: () => undefined,
      invoke,
      clock,
    });
  let service = createService();
  assert.equal((await service.reconcile(owner, key)).state, 'unknown');
  assert.equal(statusCalls, 0);
  const firstAt = clock.now() + 149;
  clock.advanceTo(firstAt);
  assert.equal((await service.reconcile(owner, key)).state, 'unknown');
  assert.equal(statusCalls, 0);
  clock.advanceTo(firstAt + 1);
  await service.reconcile(owner, key);
  assert.equal(statusCalls, 1);
  await service.close();

  const afterFirst = new AdapterJournal(profile, true);
  const persistedNextAt = afterFirst.get(key).retryState?.status.nextAt;
  afterFirst.close();
  assert.ok(persistedNextAt);
  service = createService();
  assert.equal((await service.reconcile(owner, key)).state, 'unknown');
  assert.equal(statusCalls, 1);
  await service.close();

  const secondAt = Date.parse(persistedNextAt!);
  clock.advanceTo(secondAt - 1);
  service = createService();
  assert.equal((await service.reconcile(owner, key)).state, 'unknown');
  assert.equal(statusCalls, 1);
  await service.close();
  clock.advanceTo(secondAt);
  service = createService();
  await service.reconcile(owner, key);
  assert.equal(statusCalls, 2);
  assert.equal((await service.reconcile(owner, key)).state, 'unknown');
  assert.equal(statusCalls, 2);
  await service.close();
  const latest = new AdapterJournal(profile, true);
  const stored = latest.get(key);
  latest.close();
  assert.equal(stored.retryState?.status.count, 3);
  assert.equal(stored.attempts.filter((attempt) => attempt.method === 'status').length, 3);
});

test('recover reserves read and status budgets before resolve and retries temporary resolution failures', async (t) => {
  const start = Date.UTC(2026, 11, 3, 11);
  const read = fixture(t, 'automatic');
  await read.service.close();
  read.preview.manifest.operations[0]!.access = 'read';
  read.preview.manifest.operations[0]!.retry = { intervalMs: 20, limit: 2 };
  const readKey = '23456789-abcd-4abc-8def-0123456789ab';
  const readInput = { text: 'resolve-retry-read' };
  const readRecord: Omit<AdapterJournalRecord, 'version'> = {
    row: {
      key: readKey,
      seq: 1,
      state: 'failed',
      code: 'EXIT',
      call: { connectionId: id, revision: 'r1', operation: 'reply', input: readInput, intent: 'resolve-retry-read' },
      context: owner,
      artifactIds: [],
    },
    inputHash: createHash('sha256').update(canonical(readInput), 'utf8').digest('hex'),
    config: {},
    digest: 'digest-1',
    policyEpoch: ['epoch-1'],
    events: [],
    attempts: [{ method: 'preflight', startedAt: new Date(start).toISOString(), code: 'EXIT' }],
    retryState: {
      read: { count: 1, nextAt: new Date(start + 20).toISOString(), lastCode: 'EXIT' },
      status: { count: 0 },
    },
    access: 'read',
    destination: 'site-a',
    capability: 'site.reply',
    packageId: 'reply-package',
    retry: { intervalMs: 20, limit: 2, status: true, idempotency: 'key' },
  };
  const readJournal = new AdapterJournal(read.profile, true);
  readJournal.create(readRecord);
  readJournal.close();
  const readClock = new TestClock(start);
  let readResolves = 0;
  const readService = read.createService({
    clock: readClock,
    resolve: async () => {
      readResolves++;
      const current = JSON.parse(
        fs.readFileSync(path.join(read.profile, 'adapters', 'operations', `${readKey}.json`), 'utf8'),
      ) as AdapterJournalRecord;
      assert.equal(current.retryState?.read.count, readResolves + 1);
      if (readResolves === 1) throw new AdapterTransportError('EXIT');
      return read.connection;
    },
  });
  await readService.recover();
  assert.equal(readClock.pending(), 1);
  readClock.advanceTo(start + 19);
  assert.equal(readResolves, 0);
  readClock.advanceTo(start + 20);
  await waitFor(() => readResolves === 1 && readClock.pending() === 1);
  const readAfterResolveFailure = JSON.parse(
    fs.readFileSync(path.join(read.profile, 'adapters', 'operations', `${readKey}.json`), 'utf8'),
  ) as AdapterJournalRecord;
  assert.equal(readAfterResolveFailure.row.state, 'failed');
  assert.equal(readAfterResolveFailure.row.code, 'EXIT');
  assert.equal(readAfterResolveFailure.retryState?.read.count, 2);
  assert.equal(readAfterResolveFailure.retryState?.read.lastCode, 'EXIT');
  const readNextAt = Date.parse(readAfterResolveFailure.retryState!.read.nextAt!);
  assert.equal(readNextAt, start + 60);
  readClock.advanceTo(readNextAt - 1);
  assert.equal(readResolves, 1);
  readClock.advanceTo(readNextAt);
  await waitFor(() => read.effects() === 1);
  assert.equal(readResolves, 2);
  const readSucceeded = await readService.get(owner, readKey);
  assert.equal(readSucceeded.state, 'succeeded');
  const readFinal = JSON.parse(
    fs.readFileSync(path.join(read.profile, 'adapters', 'operations', `${readKey}.json`), 'utf8'),
  ) as AdapterJournalRecord;
  assert.equal(readFinal.retryState?.read.count, 3);
  assert.equal(read.effects(), 1);
  assert.equal(readClock.pending(), 0);
  await readService.close();

  const status = fixture(t, 'automatic');
  await status.service.close();
  const statusKey = '3456789a-bcde-4abc-8def-0123456789ab';
  const statusInput = { text: 'resolve-retry-status' };
  const statusRecord: Omit<AdapterJournalRecord, 'version'> = {
    row: {
      key: statusKey,
      seq: 1,
      state: 'unknown',
      code: 'OUTCOME_UNKNOWN',
      call: { connectionId: id, revision: 'r1', operation: 'reply', input: statusInput, intent: 'resolve-retry-status' },
      context: owner,
      artifactIds: [],
    },
    inputHash: createHash('sha256').update(canonical(statusInput), 'utf8').digest('hex'),
    config: {},
    digest: 'digest-1',
    policyEpoch: ['epoch-1'],
    events: [],
    attempts: [
      {
        id: 'previous-send',
        method: 'execute',
        startedAt: new Date(start - 100).toISOString(),
        endedAt: new Date(start - 50).toISOString(),
        mayHaveSent: true,
        sendOrdinal: 1,
        result: 'unknown',
      },
    ],
    retryState: {
      read: { count: 0 },
      status: { count: 1, nextAt: new Date(start + 20).toISOString() },
    },
    access: 'write',
    destination: 'site-a',
    capability: 'site.reply',
    packageId: 'reply-package',
    retry: { intervalMs: 20, limit: 2, status: true, idempotency: 'key' },
  };
  const statusJournal = new AdapterJournal(status.profile, true);
  statusJournal.create(statusRecord);
  statusJournal.close();
  const statusClock = new TestClock(start);
  let statusResolves = 0;
  const statusService = status.createService({
    clock: statusClock,
    resolve: async () => {
      statusResolves++;
      const current = JSON.parse(
        fs.readFileSync(path.join(status.profile, 'adapters', 'operations', `${statusKey}.json`), 'utf8'),
      ) as AdapterJournalRecord;
      assert.equal(current.retryState?.status.count, statusResolves + 1);
      if (statusResolves === 1) throw new AdapterTransportError('EXIT');
      return status.connection;
    },
  });
  await statusService.recover();
  statusClock.advanceTo(start + 20);
  await waitFor(() => statusResolves === 1 && statusClock.pending() === 1);
  const statusAfterResolveFailure = JSON.parse(
    fs.readFileSync(path.join(status.profile, 'adapters', 'operations', `${statusKey}.json`), 'utf8'),
  ) as AdapterJournalRecord;
  assert.equal(statusAfterResolveFailure.row.state, 'unknown');
  assert.equal(statusAfterResolveFailure.retryState?.status.count, 2);
  assert.equal(statusAfterResolveFailure.retryState?.status.lastCode, 'EXIT');
  const statusNextAt = Date.parse(statusAfterResolveFailure.retryState!.status.nextAt!);
  assert.equal(statusNextAt, start + 60);
  statusClock.advanceTo(statusNextAt - 1);
  assert.equal(statusResolves, 1);
  statusClock.advanceTo(statusNextAt);
  await waitFor(() => status.statusCalls() === 1 && statusResolves === 2);
  assert.equal(status.effects(), 0);
  assert.equal(statusClock.pending(), 0);
  const statusFinal = JSON.parse(
    fs.readFileSync(path.join(status.profile, 'adapters', 'operations', `${statusKey}.json`), 'utf8'),
  ) as AdapterJournalRecord;
  assert.equal(statusFinal.row.state, 'unknown');
  assert.equal(statusFinal.retryState?.status.count, 3);
  assert.equal(statusFinal.attempts.filter((attempt) => attempt.method === 'execute').length, 1);
  assert.equal(statusFinal.attempts.filter((attempt) => attempt.method === 'status').length, 1);
  await statusService.close();
});

test('recover queues only bounded status checks for writes and temporary automatic retries for reads', async (t) => {
  const write = fixture(t, 'automatic', false, true, false, true);
  write.preview.manifest.operations[0]!.retry = { intervalMs: 20, limit: 0 };
  const uncertain = await write.service.submit(owner, {
    connectionId: id,
    revision: 'r1',
    operation: 'reply',
    input: { text: 'recover-status' },
    intent: 'recover-status',
  });
  assert.equal(uncertain.state, 'unknown');
  await write.service.recover();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(write.statusCalls(), 1);
  assert.equal(write.effects(), 1);
  write.service.close();

  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-read-recovery-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const readManifest = manifest();
  readManifest.operations[0]!.access = 'read';
  readManifest.operations[0]!.retry = { intervalMs: 25, limit: 1 };
  const preview: AdapterPreview = {
    manifest: readManifest,
    directory: profile,
    dataDir: profile,
    runtimePath: process.execPath,
    fileHashes: [],
    runtimeHash: 'runtime-hash',
    digest: 'read-digest',
    installedPath: path.join(profile, 'installed'),
  };
  const connection: AdapterServiceConnection = {
    preview,
    revision: 'r1',
    destination: 'site-a',
    config: {},
    digest: 'read-digest',
    epoch: 'read-epoch',
    rights: [{ connectionId: id, revision: 'r1', destination: 'site-a', operation: 'reply', capability: 'site.reply', mode: 'automatic' }],
    trusted: true,
    revoked: false,
    secrets: async () => ({}),
  };
  new AdapterPolicyStore(profile).write(owner.project, { version: 1, epoch: 1, git: {}, trade: [] });
  let executeCalls = 0;
  const invoke = async (
    _preview: AdapterPreview,
    request: AdapterRequest,
    _group: string,
    _onEvent: (n: AdapterNotice) => void,
    beforeSpawn: () => void,
  ) => {
    beforeSpawn();
    if (request.method === 'preflight')
      return {
        protocol: 1,
        method: 'preflight',
        key: request.key,
        operation: request.operation,
        state: 'ready',
        checked: ['runtime', 'config', 'connection'],
        facts: { destination: 'site-a', capability: 'site.reply' },
      } as never;
    if (request.method === 'execute') {
      executeCalls++;
      if (executeCalls === 1) throw new AdapterTransportError('EXIT');
      return {
        protocol: 1,
        method: 'execute',
        key: request.key,
        operation: request.operation,
        state: 'succeeded',
        output: { text: 'read-ok' },
        artifacts: { receipt: 'read-ok' },
      } as never;
    }
    throw new Error('status is not expected for this read fixture');
  };
  const service = new AdapterService(profile, {
    authorizedHost: true,
    resolve: async () => connection,
    authorizeSpawn: () => undefined,
    invoke,
  });
  const first = await service.submit(owner, {
    connectionId: id,
    revision: 'r1',
    operation: 'reply',
    input: { text: 'retry-read' },
    intent: 'retry-read',
  });
  assert.equal(first.state, 'failed');
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal((await service.get(owner, first.key)).state, 'succeeded');
  assert.equal(executeCalls, 2);
  service.close();
});

test('owner can re-evaluate and retry a write that failed before dispatch', async (t) => {
  const f = fixture(t, 'automatic', false, true, true);
  const row = await f.service.submit(owner, {
    connectionId: id,
    revision: 'r1',
    operation: 'reply',
    input: { text: 'safe retry' },
    intent: 'pre-dispatch-failure',
  });
  assert.equal(row.state, 'failed');
  assert.equal(f.effects(), 0);
  const retried = await f.service.retry(owner, row.key, row.seq);
  assert.equal(retried.state, 'succeeded');
  assert.equal(retried.seq, row.seq + 1);
  assert.equal(f.effects(), 1);
});

test('production write remains closed without the accepted verified executor and does not resolve secrets', async (t) => {
  const f = fixture(t, 'automatic', false, false);
  const row = await f.service.submit(owner, {
    connectionId: id,
    revision: 'r1',
    operation: 'reply',
    input: { text: 'hello' },
    intent: 'daily-reply',
  });
  assert.equal(row.state, 'blocked');
  assert.equal(row.code, 'STOP_UNVERIFIED');
  assert.equal(f.transportCalls(), 0);
  assert.equal(f.secretCalls(), 0);
  assert.equal(f.effects(), 0);
});

test('trade submit checks the scenario, amount ceiling, currency, verified facts and margin opt-in', async (t) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-trade-service-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const operation = {
    id: 'submit',
    title: 'Submit',
    access: 'write' as const,
    capability: 'trade.submit',
    input: {
      type: 'object',
      properties: {
        account: { type: 'string' },
        instrument: { type: 'string' },
        units: { type: 'string' },
        priceCeiling: { type: 'string' },
        currency: { type: 'string' },
      },
      required: ['account', 'instrument', 'units', 'priceCeiling', 'currency'],
      additionalProperties: false,
    },
    output: { type: 'object', properties: {}, required: [], additionalProperties: false },
    secrets: { preflight: [], execute: [], status: [] },
    timeoutMs: 1000,
    retry: { intervalMs: 0, limit: 3 },
    status: true,
    events: [],
    idempotency: 'key' as const,
    cancelOperation: null,
    artifacts: [],
  };
  const cancelOperation = {
    ...operation,
    id: 'cancel',
    title: 'Cancel',
    capability: 'trade.cancel',
    input: {
      type: 'object',
      properties: { account: { type: 'string' }, instrument: { type: 'string' }, orderId: { type: 'string' } },
      required: ['account', 'instrument', 'orderId'],
      additionalProperties: false,
    },
    artifacts: [],
  };
  const preview: AdapterPreview = {
    manifest: {
      protocol: 1,
      id: 'trade-fixture',
      version: '1.0.0',
      title: 'Trade fixture',
      runtime: 'node',
      entry: 'index.cjs',
      files: ['index.cjs'],
      args: [],
      dependencies: [],
      secretNames: [],
      config: { type: 'object', properties: {}, required: [], additionalProperties: false },
      operations: [operation as never, cancelOperation as never],
    },
    directory: profile,
    dataDir: profile,
    runtimePath: process.execPath,
    fileHashes: [],
    runtimeHash: 'runtime-hash',
    digest: 'trade-digest',
    installedPath: path.join(profile, 'installed'),
  };
  const connection: AdapterServiceConnection = {
    preview,
    revision: 'r1',
    destination: 'broker-a',
    config: {},
    digest: 'trade-digest',
    epoch: 'trade-epoch',
    rights: [
      { connectionId: id, revision: 'r1', destination: 'broker-a', operation: 'submit', capability: 'trade.submit', mode: 'automatic' },
      { connectionId: id, revision: 'r1', destination: 'broker-a', operation: 'cancel', capability: 'trade.cancel', mode: 'automatic' },
    ],
    trusted: true,
    revoked: false,
    secrets: async () => ({}),
  };
  const store = new AdapterPolicyStore(profile);
  const tradePolicy: ProjectAdapterPolicy = {
    version: 1,
    epoch: 1,
    git: {},
    trade: [
      {
        account: 'account-a',
        instruments: ['ABC'],
        maxOrderAmount: { value: '100.00', currency: 'USD' },
        submit: 'automatic',
        cancel: 'ask',
        marginOptIn: false,
      },
    ],
  };
  store.write(owner.project, tradePolicy);
  let factsMode: 'match' | 'missing' | 'instrument-mismatch' | 'margin' | 'short' = 'match';
  let beforeExecuteSecret: (() => void) | undefined;
  connection.secrets = async (method) => {
    if (method === 'execute' && beforeExecuteSecret) {
      const mutate = beforeExecuteSecret;
      beforeExecuteSecret = undefined;
      mutate();
    }
    return {};
  };
  let effects = 0;
  const invoke = async (
    _preview: AdapterPreview,
    request: AdapterRequest,
    _group: string,
    _onEvent: (n: AdapterNotice) => void,
    beforeSpawn: () => void,
  ) => {
    if (request.method === 'preflight') {
      return {
        protocol: 1,
        method: 'preflight',
        key: request.key,
        operation: request.operation,
        state: 'ready',
        checked: ['runtime', 'config', 'connection'],
        ...(factsMode === 'missing'
          ? {}
          : {
              facts: {
                destination: 'broker-a',
                capability: request.operation === 'cancel' ? 'trade.cancel' : 'trade.submit',
                trade:
                  request.operation === 'cancel'
                    ? { account: 'account-a', instrument: 'ABC', orderId: 'owned-order' }
                    : {
                        account: 'account-a',
                        instrument: factsMode === 'instrument-mismatch' ? 'XYZ' : 'ABC',
                        units: (request.input as { units: string }).units,
                        priceCeiling: (request.input as { priceCeiling: string }).priceCeiling,
                        currency: (request.input as { currency: string }).currency,
                        margin: factsMode === 'margin',
                        short: factsMode === 'short',
                      },
              },
            }),
      } as never;
    }
    beforeSpawn();
    effects++;
    return {
      protocol: 1,
      method: 'execute',
      key: request.key,
      operation: request.operation,
      state: 'succeeded',
      output: {},
      artifacts: {},
    } as never;
  };
  const service = new AdapterService(profile, {
    authorizedHost: true,
    resolve: async () => connection,
    authorizeSpawn: () => undefined,
    invoke,
    invokeVerified: invoke,
  });
  t.after(() => service.close());
  const submit = (intent: string, input: { account: string; instrument: string; units: string; priceCeiling: string; currency: string }) =>
    service.submit(owner, { connectionId: id, revision: 'r1', operation: 'submit', intent, input });

  const exact = await submit('exact-limit', { account: 'account-a', instrument: 'ABC', units: '10', priceCeiling: '10', currency: 'USD' });
  assert.equal(exact.state, 'succeeded');
  assert.equal(effects, 1);
  const changedLimit = { account: 'account-a', instrument: 'ABC', units: '10', priceCeiling: '10', currency: 'USD' };
  beforeExecuteSecret = () => {
    tradePolicy.epoch++;
    tradePolicy.trade[0]!.maxOrderAmount.value = '99.00';
    store.write(owner.project, tradePolicy);
  };
  assert.equal((await submit('limit-changed-during-secret', changedLimit)).state, 'blocked');
  assert.equal(effects, 1);
  tradePolicy.epoch++;
  tradePolicy.trade[0]!.maxOrderAmount.value = '100.00';
  store.write(owner.project, tradePolicy);
  beforeExecuteSecret = () => {
    tradePolicy.epoch++;
    tradePolicy.trade[0]!.maxOrderAmount.currency = 'EUR';
    store.write(owner.project, tradePolicy);
  };
  assert.equal(
    (
      await submit('currency-changed-during-secret', {
        account: 'account-a',
        instrument: 'ABC',
        units: '1',
        priceCeiling: '1',
        currency: 'USD',
      })
    ).state,
    'blocked',
  );
  assert.equal(effects, 1);
  tradePolicy.epoch++;
  tradePolicy.trade[0]!.maxOrderAmount.currency = 'USD';
  tradePolicy.trade[0]!.marginOptIn = true;
  store.write(owner.project, tradePolicy);
  factsMode = 'margin';
  beforeExecuteSecret = () => {
    tradePolicy.epoch++;
    tradePolicy.trade[0]!.marginOptIn = false;
    store.write(owner.project, tradePolicy);
  };
  assert.equal(
    (
      await submit('margin-opt-in-changed-during-secret', {
        account: 'account-a',
        instrument: 'ABC',
        units: '1',
        priceCeiling: '1',
        currency: 'USD',
      })
    ).state,
    'blocked',
  );
  assert.equal(effects, 1);
  tradePolicy.epoch++;
  tradePolicy.trade[0]!.marginOptIn = true;
  store.write(owner.project, tradePolicy);
  factsMode = 'short';
  beforeExecuteSecret = () => {
    tradePolicy.epoch++;
    tradePolicy.trade[0]!.marginOptIn = false;
    store.write(owner.project, tradePolicy);
  };
  assert.equal(
    (
      await submit('short-opt-in-changed-during-secret', {
        account: 'account-a',
        instrument: 'ABC',
        units: '1',
        priceCeiling: '1',
        currency: 'USD',
      })
    ).state,
    'blocked',
  );
  assert.equal(effects, 1);
  factsMode = 'match';
  const tooLarge = await submit('above-limit', {
    account: 'account-a',
    instrument: 'ABC',
    units: '10',
    priceCeiling: '10.01',
    currency: 'USD',
  });
  assert.equal(tooLarge.state, 'blocked');
  assert.equal(effects, 1);
  const wrongCurrency = await submit('wrong-currency', {
    account: 'account-a',
    instrument: 'ABC',
    units: '1',
    priceCeiling: '1',
    currency: 'EUR',
  });
  assert.equal(wrongCurrency.state, 'blocked');
  assert.equal(effects, 1);
  factsMode = 'instrument-mismatch';
  const wrongFactsInstrument = await submit('wrong-facts-instrument', {
    account: 'account-a',
    instrument: 'ABC',
    units: '1',
    priceCeiling: '1',
    currency: 'USD',
  });
  assert.equal(wrongFactsInstrument.state, 'blocked');
  assert.equal(effects, 1);
  factsMode = 'match';
  await assert.rejects(
    submit('wrong-account', { account: 'account-b', instrument: 'ABC', units: '1', priceCeiling: '1', currency: 'USD' }),
  );
  assert.equal(effects, 1);
  factsMode = 'missing';
  const missingFacts = await submit('missing-facts', {
    account: 'account-a',
    instrument: 'ABC',
    units: '1',
    priceCeiling: '1',
    currency: 'USD',
  });
  assert.equal(missingFacts.state, 'blocked');
  assert.equal(effects, 1);
  factsMode = 'margin';
  const margin = await submit('margin-not-opted-in', {
    account: 'account-a',
    instrument: 'ABC',
    units: '1',
    priceCeiling: '1',
    currency: 'USD',
  });
  assert.equal(margin.state, 'blocked');
  assert.equal(effects, 1);
  tradePolicy.epoch++;
  tradePolicy.trade[0]!.marginOptIn = true;
  store.write(owner.project, tradePolicy);
  const marginOptedIn = await submit('margin-opted-in', {
    account: 'account-a',
    instrument: 'ABC',
    units: '1',
    priceCeiling: '1',
    currency: 'USD',
  });
  assert.equal(marginOptedIn.state, 'succeeded');
  assert.equal(effects, 2);
  factsMode = 'short';
  tradePolicy.epoch++;
  tradePolicy.trade[0]!.marginOptIn = false;
  store.write(owner.project, tradePolicy);
  const shortNotOptedIn = await submit('short-not-opted-in', {
    account: 'account-a',
    instrument: 'ABC',
    units: '1',
    priceCeiling: '1',
    currency: 'USD',
  });
  assert.equal(shortNotOptedIn.state, 'blocked');
  assert.equal(effects, 2);
  tradePolicy.epoch++;
  tradePolicy.trade[0]!.marginOptIn = true;
  store.write(owner.project, tradePolicy);
  const shortOptedIn = await submit('short-opted-in', {
    account: 'account-a',
    instrument: 'ABC',
    units: '1',
    priceCeiling: '1',
    currency: 'USD',
  });
  assert.equal(shortOptedIn.state, 'succeeded');
  assert.equal(effects, 3);
  const canceled = await service.submit(owner, {
    connectionId: id,
    revision: 'r1',
    operation: 'cancel',
    intent: 'cancel-owned-order',
    input: { account: 'account-a', instrument: 'ABC', orderId: 'owned-order' },
  });
  assert.equal(canceled.state, 'ask');
  tradePolicy.epoch++;
  store.write(owner.project, tradePolicy);
  const staleDecision = await service.decide(owner, canceled.key, canceled.seq, true);
  assert.equal(staleDecision.state, 'ask');
  assert.equal(staleDecision.seq, canceled.seq + 1);
  assert.equal(effects, 3);
  const canceledDone = await service.decide(owner, staleDecision.key, staleDecision.seq, true);
  assert.equal(canceledDone.state, 'succeeded');
  assert.equal(effects, 4);
  const foreignCancel = await service.submit(owner, {
    connectionId: id,
    revision: 'r1',
    operation: 'cancel',
    intent: 'cancel-foreign-order',
    input: { account: 'account-a', instrument: 'ABC', orderId: 'foreign-order' },
  });
  assert.equal(foreignCancel.state, 'blocked');
  assert.equal(effects, 4);
});

const jobTarget = createHash('sha256').update('verified-provider/canonical-account/vacancy-1').digest('hex');
const jobCall = (intent: string, text = 'resume-v1') => ({ connectionId: id, revision: 'r1', operation: 'reply', input: { text }, intent });
const jobResolver: NonNullable<AdapterServicePorts['jobTargets']> = {
  resolve: () => jobTarget,
  legacy: () => 'unavailable',
};

test('qualified job target holds across resume versions, connection aliases, projects and journal restart without public disclosure', async (t) => {
  const f = fixture(t, 'automatic', false, true, false, true);
  await f.service.close();
  let service = f.createService({ jobTargets: jobResolver });
  const first = await service.submit(owner, jobCall('job-first'));
  assert.equal(first.state, 'unknown');
  assert.equal('domainTargetKey' in first, false);
  assert.equal(f.effects(), 1);
  await service.close();
  service = f.createService({ jobTargets: jobResolver });
  t.after(() => service.close());
  const alias = randomUUID();
  f.connection.rights.push({ ...f.connection.rights[0], connectionId: alias });
  new AdapterPolicyStore(f.profile).write('project-b', { version: 1, epoch: 1, git: {}, trade: [] });
  await assert.rejects(
    service.submit({ ...owner, project: 'project-b' }, { ...jobCall('job-second', 'resume-v2'), connectionId: alias }),
    (error) => error instanceof AdapterServiceError && error.code === 'JOB_TARGET_CONFLICT' && !String(error).includes(owner.project),
  );
  assert.equal(f.effects(), 1);
  assert.equal((await service.list(owner)).length, 1);
});

test('known job success holds a new material version, alias and project while its private target key is immutable', async (t) => {
  const f = fixture(t, 'automatic');
  await f.service.close();
  let service = f.createService({ jobTargets: jobResolver });
  t.after(() => service.close());
  const first = await service.submit(owner, jobCall('job-success'));
  assert.equal(first.state, 'succeeded');
  await assert.rejects(service.submit(owner, jobCall('job-new-material', 'resume-v2')), /JOB_TARGET_CONFLICT/);
  assert.equal((await service.submit(owner, jobCall('job-success'))).key, first.key, 'The same intent remains accessible');
  assert.equal((await service.reconcile(owner, first.key)).state, 'succeeded');
  const journal = (service as unknown as { journal: AdapterJournal }).journal;
  const record = journal.get(first.key);
  assert.equal(record.domainTargetKey, jobTarget);
  record.domainTargetKey = 'a'.repeat(64);
  assert.throws(
    () => journal.save(record),
    (error) => error instanceof AdapterJournalError && error.code === 'JOURNAL_CORRUPT',
  );
  assert.equal(journal.get(first.key).domainTargetKey, jobTarget);
  await service.close();
  service = f.createService({ jobTargets: jobResolver });
  const alias = randomUUID();
  f.connection.rights.push({ ...f.connection.rights[0], connectionId: alias });
  new AdapterPolicyStore(f.profile).write('project-b', { version: 1, epoch: 1, git: {}, trade: [] });
  await assert.rejects(
    service.submit({ ...owner, project: 'project-b' }, { ...jobCall('job-new-qualification', 'resume-v3'), connectionId: alias }),
    (error) => error instanceof AdapterServiceError && error.code === 'JOB_TARGET_CONFLICT' && !String(error).includes(owner.project),
  );
  assert.equal(f.effects(), 1);
});

test('known reconciled job success holds another intent while generic successful writes are not reclassified', async (t) => {
  const f = fixture(t, 'automatic', false, true, false, true, false, false, false, true);
  await f.service.close();
  const service = f.createService({ jobTargets: jobResolver });
  t.after(() => service.close());
  const first = await service.submit(owner, jobCall('pending-job'));
  assert.equal(first.state, 'unknown');
  assert.equal((await service.reconcile(owner, first.key)).state, 'succeeded');
  await assert.rejects(service.submit(owner, jobCall('after-status-new-cv', 'resume-v2')), /JOB_TARGET_CONFLICT/);
  assert.equal(f.effects(), 1);

  const ordinary = fixture(t, 'automatic');
  assert.equal((await ordinary.service.submit(owner, jobCall('ordinary-success'))).state, 'succeeded');
  await ordinary.service.close();
  const qualified = ordinary.createService({ jobTargets: jobResolver });
  t.after(() => qualified.close());
  assert.equal((await qualified.submit(owner, jobCall('first-qualified-job', 'resume-v2'))).state, 'succeeded');
  assert.equal(ordinary.effects(), 2, 'An arbitrary historical script is not invented as a qualified application');
});

test('legacy unresolved job identity cannot be skipped when a new qualified intent changes materials', async (t) => {
  const f = fixture(t, 'automatic', false, true, false, true);
  const legacy = await f.service.submit(owner, jobCall('legacy-job'));
  assert.equal(legacy.state, 'unknown');
  await f.service.close();
  const resolver = { ...jobResolver };
  const service = f.createService({ jobTargets: resolver });
  t.after(() => service.close());
  await assert.rejects(
    service.submit(owner, jobCall('after-legacy', 'resume-v2')),
    (error) => error instanceof AdapterServiceError && error.code === 'JOB_TARGET_UNAVAILABLE',
  );
  assert.equal(f.effects(), 1);
  resolver.legacy = () => {
    throw new Error('FOREIGN_PROFILE_PATH_AND_ACCOUNT');
  };
  await assert.rejects(
    service.submit(owner, jobCall('legacy-lookup-failure', 'resume-v3')),
    (error) => error instanceof AdapterServiceError && error.code === 'JOB_TARGET_UNAVAILABLE' && !String(error).includes('FOREIGN_'),
  );
  assert.equal((await service.reconcile(owner, legacy.key)).state, 'unknown', 'Existing read-only status remains available');
  assert.equal(f.effects(), 1);
  resolver.legacy = () => null; // Trusted resolver has now proved that this old row is an ordinary non-job operation.
  assert.equal((await service.submit(owner, jobCall('after-ordinary-classification', 'resume-v4'))).state, 'succeeded');
  assert.equal(f.effects(), 2);
});

test('a late qualified job hold is checked after secret resolution and before one-use consent or spawn', async (t) => {
  const f = fixture(t, 'ask');
  await f.service.close();
  const service = f.createService({ jobTargets: jobResolver });
  t.after(() => service.close());
  const asked = await service.submit(owner, jobCall('job-ask'));
  assert.equal(asked.state, 'ask');
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  f.connection.secrets = async (method) => {
    if (method === 'execute') {
      entered();
      await gate;
    }
    return {};
  };
  const approval = service.decide(owner, asked.key, asked.seq, true);
  await started;
  const journal = (service as unknown as { journal: AdapterJournal }).journal;
  const held = journal.get(asked.key);
  held.row.key = randomUUID();
  held.row.context.project = 'project-b';
  held.row.call.intent = 'foreign-pending';
  held.row.call.input = { text: 'different-resume' };
  held.inputHash = createHash('sha256').update(canonical(held.row.call.input)).digest('hex');
  held.row.state = 'unknown';
  held.attempts = [];
  delete held.activeAttemptId;
  journal.create(held);
  release();
  await approval;
  assert.equal(f.effects(), 0);
  const current = journal.get(asked.key);
  assert.equal(current.row.code, 'JOB_TARGET_CONFLICT');
  assert.equal(current.consent?.consumed, false);
});

test('job resolver exceptions are safe unavailable before journal create and after execute-secret await', async (t) => {
  const f = fixture(t, 'ask');
  await f.service.close();
  let unavailable = true;
  const resolver = {
    ...jobResolver,
    resolve: () => {
      if (unavailable) throw Object.assign(new Error('PRIVATE_PROFILE_PATH_AND_ACCOUNT'), { code: 'EIO' });
      return jobTarget;
    },
  };
  const service = f.createService({ jobTargets: resolver });
  t.after(() => service.close());
  await assert.rejects(
    service.submit(owner, jobCall('resolver-before-begin')),
    (error) => error instanceof AdapterServiceError && error.code === 'JOB_TARGET_UNAVAILABLE' && !String(error).includes('PRIVATE_'),
  );
  assert.equal((await service.list(owner)).length, 0);
  unavailable = false;
  const asked = await service.submit(owner, jobCall('resolver-final-spawn'));
  assert.equal(asked.state, 'ask');
  f.connection.secrets = async (method) => {
    if (method === 'execute') unavailable = true;
    return {};
  };
  const result = await service.decide(owner, asked.key, asked.seq, true);
  assert.equal(result.code, 'JOB_TARGET_UNAVAILABLE');
  assert.equal(JSON.stringify(result).includes('PRIVATE_'), false);
  assert.equal(f.effects(), 0);
  const record = (service as unknown as { journal: AdapterJournal }).journal.get(asked.key);
  assert.equal(record.consent?.consumed, false);
  assert.equal(
    record.attempts.some((attempt) => attempt.method === 'execute' && attempt.mayHaveSent !== false),
    false,
  );
});

test('prepared graph target refs are closed immutable attempt facts and cannot be added to legacy history', async (t) => {
  const f = fixture(t, 'automatic');
  const row = await f.service.submit(owner, jobCall('owner-ref-schema-control'));
  const journal = (f.service as unknown as { journal: AdapterJournal }).journal;
  const original = journal.get(row.key);
  const ref = { profileId: randomUUID(), attemptId: randomUUID(), ownerId: randomUUID() };
  const late = structuredClone(original);
  late.attempts.at(-1)!.ownedRef = ref;
  assert.throws(
    () => journal.save(late),
    (error) => error instanceof AdapterJournalError && error.code === 'JOURNAL_CORRUPT',
    'A legacy attempt is not retroactively bound',
  );
  const { version: _version, ...record } = structuredClone(original);
  const key = randomUUID();
  const candidate = {
    ...record,
    row: { ...record.row, key, call: { ...record.row.call, intent: 'trusted-graph-ref' } },
    attempts: [
      {
        id: randomUUID(),
        method: 'execute' as const,
        startedAt: new Date().toISOString(),
        endedAt: new Date().toISOString(),
        result: 'succeeded',
        mayHaveSent: true,
        ownedRef: ref,
      },
    ],
  };
  journal.create(candidate);
  assert.deepEqual(journal.get(key).attempts[0].ownedRef, ref);
  const changed = journal.get(key);
  changed.attempts[0].ownedRef = { ...ref, ownerId: randomUUID() };
  assert.throws(
    () => journal.save(changed),
    (error) => error instanceof AdapterJournalError && error.code === 'JOURNAL_CORRUPT',
  );
  const removed = journal.get(key);
  delete removed.attempts[0].ownedRef;
  assert.throws(
    () => journal.save(removed),
    (error) => error instanceof AdapterJournalError && error.code === 'JOURNAL_CORRUPT',
  );
  for (const ownedRef of [
    { ...ref, profileId: 'not-a-ref' },
    { ...ref, extra: 'not-authority' },
  ]) {
    const id = randomUUID();
    assert.throws(
      () =>
        journal.create({
          ...candidate,
          row: { ...candidate.row, key: id, call: { ...candidate.row.call, intent: id } },
          attempts: [{ ...candidate.attempts[0], ownedRef }],
        }),
      (error) => error instanceof AdapterJournalError && error.code === 'JOURNAL_CORRUPT',
    );
  }
  assert.equal(journal.list().length, 2, 'Invalid refs do not create rows');
});
