import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { DatabaseSync } from 'node:sqlite';
import { SqliteBackgroundJournal } from './background/store.js';
import { createHarnessNotificationStore, migrateNotificationSchema } from './background/notification-delivery.js';
import type { HarnessNotificationTransport, HarnessNotificationEnvelope } from './services/harness-notifications.js';
import { HarnessNotificationCoordinator, type HarnessNotificationCoordinatorPorts } from './services/harness-notification-coordinator.js';

const config = { center: false, windows: true, telegramEnabled: false, telegramConnectionId: null };
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
function fixture(t: { after(fn: () => Promise<void>): void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-notification-coordinator-')),
    project = path.join(dir, 'project');
  fs.mkdirSync(project);
  let journal = new SqliteBackgroundJournal(dir),
    epoch = 1,
    now = 10;
  const coordinators: HarnessNotificationCoordinator[] = [],
    releases: (() => void)[] = [];
  const database = () => (journal as unknown as { db: DatabaseSync }).db;
  const transaction = <T>(work: () => T): T => {
    const db = database();
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };
  const migrate = () => transaction(() => migrateNotificationSchema(database()));
  const store = () => {
    const owner = journal,
      db = database();
    const ownedTransaction = <T>(work: () => T): T => {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = work();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    };
    return createHarnessNotificationStore(db, ownedTransaction, () =>
      (owner as unknown as { assertCurrentGeneration(): string }).assertCurrentGeneration(),
    );
  };
  migrate();
  let currentStore = store();
  let availableCalls = 0,
    sendCalls = 0,
    factories = 0;
  const envelopes: HarnessNotificationEnvelope[] = [];
  const behavior = { available: async () => true, send: async (): Promise<'delivered' | 'failed' | 'unknown'> => 'delivered' };
  const transport: HarnessNotificationTransport = {
    available: async () => {
      availableCalls++;
      return behavior.available();
    },
    send: async (envelope) => {
      sendCalls++;
      envelopes.push(envelope);
      return behavior.send();
    },
  };
  const authority = (selected: string) => {
    const captured = epoch;
    return {
      assertCurrent() {
        if (selected !== project || captured !== epoch) throw new Error('PRIVATE authority details token=SECRET');
      },
    };
  };
  const create = (patch: Partial<HarnessNotificationCoordinatorPorts> = {}) => {
    const coordinator = new HarnessNotificationCoordinator({
      requests: journal.participation,
      store: currentStore,
      authority,
      projects: () => [project],
      transport: () => {
        factories++;
        return transport;
      },
      now: () => now,
      ...patch,
    });
    coordinators.push(coordinator);
    return coordinator;
  };
  const request = journal.participation.observe(
    { project, kind: 'graph', id: 'source' },
    1,
    {
      link: { runId: 'run', cycle: 1, stageId: 'stage', executionId: 'execution', attempt: 1 },
      scheduleId: null,
      reason: 'ask',
      bindingDigest: 'a'.repeat(64),
      policyHash: null,
      expiresAt: null,
    },
    0,
  )!;
  t.after(async () => {
    releases.forEach((release) => release());
    await Promise.all(coordinators.map((coordinator) => coordinator.close()));
    journal.close();
    const target = path.resolve(dir);
    assert.ok(target.startsWith(path.resolve(os.tmpdir()) + path.sep));
    fs.rmSync(target, { recursive: true, force: true });
  });
  return {
    project,
    request,
    create,
    behavior,
    envelopes,
    journal: () => journal,
    store: () => currentStore,
    counts: () => ({ availableCalls, sendCalls, factories }),
    revoke: () => {
      epoch++;
    },
    clock: (value: number) => {
      now = value;
    },
    state: (channel: string) => currentStore.list(project).find((row) => row.requestId === request.ref.id && row.channel === channel)!,
    reopen() {
      journal.close();
      journal = new SqliteBackgroundJournal(dir);
      migrate();
      currentStore = store();
      currentStore.recover(now);
    },
    deferred<T>(fallback: T) {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((done) => {
        resolve = done;
      });
      releases.push(() => resolve(fallback));
      return { promise, resolve };
    },
  };
}

test('view/configure/open and nextDue never construct a transport or send/answer; opaque references remain valid', async (t) => {
  const f = fixture(t),
    coordinator = f.create();
  assert.equal(coordinator.nextDue(), 10);
  assert.equal(coordinator.view(f.project).requests[0].state, 'open');
  coordinator.configure(f.project, 0, config);
  assert.equal(coordinator.open(f.project, f.request.ref).ref.id, f.request.ref.id);
  const opaque = { ...f.request, ref: { ...f.request.ref, id: 'opaque:request/one' } };
  const reader = f.create({ requests: { list: () => [opaque] } });
  assert.equal(reader.open(f.project, opaque.ref).ref.id, 'opaque:request/one');
  assert.deepEqual(f.counts(), { availableCalls: 0, sendCalls: 0, factories: 0 });
  assert.equal(f.journal().participation.list(f.project, 10)[0].decisions.length, 0);
  assert.throws(() => coordinator.open('other-project', f.request.ref), /NOTIFICATION_COORDINATOR_AUTHORITY/);
});

test('automatic dispatch rechecks disabled/unconfigured only after config revision changes', async (t) => {
  const f = fixture(t),
    coordinator = f.create();
  coordinator.configure(f.project, 0, { ...config, windows: false });
  await coordinator.tick();
  assert.equal(f.state('windows').state, 'disabled');
  assert.equal(coordinator.nextDue(), null);
  f.behavior.available = async () => false;
  coordinator.configure(f.project, 1, config);
  assert.equal(coordinator.nextDue(), 10);
  await coordinator.tick();
  assert.equal(f.state('windows').state, 'unconfigured');
  const before = f.counts();
  f.behavior.available = async () => true;
  assert.equal(coordinator.nextDue(), null);
  await coordinator.tick();
  assert.deepEqual(f.counts(), before);
  coordinator.configure(f.project, 2, config);
  await coordinator.tick();
  assert.equal(f.state('windows').state, 'delivered');
  assert.equal(f.counts().sendCalls, 1);
  coordinator.configure(f.project, 3, config);
  await coordinator.tick();
  assert.equal(f.counts().sendCalls, 1);
  assert.equal(coordinator.nextDue(), null);
});

test('failed requires explicit retry and coalesced exact work sends once', async (t) => {
  const f = fixture(t),
    coordinator = f.create();
  coordinator.configure(f.project, 0, config);
  f.behavior.send = async () => 'failed';
  const a = coordinator.tick(),
    b = coordinator.tick();
  assert.equal(a, b);
  await a;
  assert.equal(f.state('windows').state, 'failed');
  coordinator.configure(f.project, 1, config);
  await coordinator.tick();
  assert.equal(f.counts().sendCalls, 1);
  const gate = f.deferred<'delivered' | 'failed' | 'unknown'>('unknown');
  f.behavior.send = () => gate.promise;
  const first = coordinator.retry(f.project, f.request.ref, 'windows'),
    second = coordinator.retry(f.project, f.request.ref, 'windows');
  assert.equal(first, second);
  await turn();
  assert.equal(f.counts().sendCalls, 2);
  gate.resolve('delivered');
  await first;
  const before = f.counts();
  await coordinator.retry(f.project, f.request.ref, 'windows');
  assert.deepEqual(f.counts(), before);
});

test('configuration change during awaited availability rejects before reserve/send', async (t) => {
  const f = fixture(t),
    coordinator = f.create(),
    gate = f.deferred(true);
  coordinator.configure(f.project, 0, config);
  f.behavior.available = () => gate.promise;
  const pending = coordinator.retry(f.project, f.request.ref, 'windows');
  await turn();
  coordinator.configure(f.project, 1, { ...config, windows: false });
  gate.resolve(true);
  await assert.rejects(pending, /NOTIFICATION_COORDINATOR_UNAVAILABLE/);
  assert.equal(f.counts().sendCalls, 0);
  assert.equal(f.state('windows').attempt, 0);
  assert.equal(f.journal().participation.list(f.project, 10)[0].state, 'open');
});

test('automatic stale configuration is benign and latest queued work remains due for the existing timer', async (t) => {
  const f = fixture(t),
    coordinator = f.create(),
    gate = f.deferred(true);
  coordinator.configure(f.project, 0, config);
  f.behavior.available = () => gate.promise;
  const pending = coordinator.tick();
  await turn();
  coordinator.configure(f.project, 1, config);
  gate.resolve(true);
  await pending;
  assert.equal(f.counts().sendCalls, 0);
  assert.equal(f.state('windows').attempt, 0);
  assert.equal(coordinator.nextDue(), 10);
  await coordinator.tick();
  assert.equal(f.counts().sendCalls, 1);
  assert.equal(f.state('windows').configRevision, 2);
  assert.equal(coordinator.nextDue(), null);
});

test('automatic dispatch never classifies raw store errors by their text as a benign admission race', async (t) => {
  const f = fixture(t),
    store = f.store(),
    coordinator = f.create({
      store: {
        ...store,
        reserve() {
          throw new Error('Stale notification configuration');
        },
      },
    });
  coordinator.configure(f.project, 0, config);
  await assert.rejects(coordinator.tick(), /NOTIFICATION_COORDINATOR_UNAVAILABLE/);
  assert.equal(f.counts().sendCalls, 0);
  assert.equal(f.state('windows').attempt, 0);
});

test('deadline and request-version changes during availability deny transport dispatch', async (t) => {
  const f = fixture(t),
    coordinator = f.create();
  coordinator.configure(f.project, 0, config);
  const expiring = f
    .journal()
    .participation.observe({ project: f.project, kind: 'graph', id: 'deadline' }, 1, { ...f.request.blocker, expiresAt: 15 }, 0)!;
  let gate = f.deferred(true);
  f.behavior.available = () => gate.promise;
  const expired = coordinator.retry(f.project, expiring.ref, 'windows');
  await turn();
  f.clock(16);
  gate.resolve(true);
  await assert.rejects(expired, /NOTIFICATION_COORDINATOR_UNAVAILABLE/);
  assert.equal(f.counts().sendCalls, 0);
  gate = f.deferred(true);
  const stale = coordinator.retry(f.project, f.request.ref, 'windows');
  await turn();
  f.journal().participation.observe(f.request.source, 2, { ...f.request.blocker, bindingDigest: 'b'.repeat(64) }, 16);
  gate.resolve(true);
  await assert.rejects(stale, /NOTIFICATION_COORDINATOR_UNAVAILABLE/);
  assert.equal(f.counts().sendCalls, 0);
  assert.equal(f.state('windows').attempt, 0);
});

test('a deadline crossing after reserve is rechecked immediately before the passed send', async (t) => {
  const f = fixture(t),
    store = f.store(),
    coordinator = f.create({
      store: {
        ...store,
        reserve(...args) {
          const result = store.reserve(...args);
          f.clock(16);
          return result;
        },
      },
    });
  coordinator.configure(f.project, 0, config);
  const request = f
    .journal()
    .participation.observe({ project: f.project, kind: 'graph', id: 'late-deadline' }, 1, { ...f.request.blocker, expiresAt: 15 }, 0)!;
  await assert.rejects(coordinator.retry(f.project, request.ref, 'windows'), /NOTIFICATION_COORDINATOR_UNAVAILABLE/);
  assert.equal(f.counts().sendCalls, 0);
  assert.equal(
    f
      .store()
      .list(f.project)
      .find((row) => row.requestId === request.ref.id && row.channel === 'windows')?.state,
    'failed',
  );
  assert.equal(
    f
      .journal()
      .participation.list(f.project, 16)
      .find((row) => row.ref.id === request.ref.id)?.state,
    'expired',
  );
});

test('an in-flight action pins its exact opaque reference even if the caller mutates its argument', async (t) => {
  const f = fixture(t),
    coordinator = f.create(),
    gate = f.deferred(true);
  coordinator.configure(f.project, 0, config);
  f.behavior.available = () => gate.promise;
  const ref = { ...f.request.ref },
    pending = coordinator.retry(f.project, ref, 'windows');
  await turn();
  ref.version++;
  ref.bindingDigest = 'b'.repeat(64);
  assert.equal(coordinator.retry(f.project, f.request.ref, 'windows'), pending);
  gate.resolve(true);
  await pending;
  assert.equal(f.counts().sendCalls, 1);
  assert.equal(f.envelopes[0].requestVersion, 1);
});

test('the passed Telegram transport gets only the existing opaque connection and fixed notification envelope', async (t) => {
  const f = fixture(t),
    coordinator = f.create();
  coordinator.configure(f.project, 0, { ...config, windows: false, telegramEnabled: true, telegramConnectionId: 'existing-connection' });
  await coordinator.tick();
  assert.equal(f.counts().sendCalls, 1);
  assert.deepEqual(f.envelopes[0], {
    channel: 'telegram',
    connectionId: 'existing-connection',
    requestId: f.request.ref.id,
    requestVersion: 1,
    text: 'Harness: требуется ваше участие. Откройте центр запросов.',
  });
  assert.ok(!JSON.stringify(f.envelopes).includes(f.project));
  assert.equal(f.journal().participation.list(f.project, 10)[0].state, 'open');
});

test('authority revocation after availability denies issue and exposes only a fixed error', async (t) => {
  const f = fixture(t),
    coordinator = f.create(),
    gate = f.deferred(true);
  coordinator.configure(f.project, 0, config);
  f.behavior.available = () => gate.promise;
  const pending = coordinator.retry(f.project, f.request.ref, 'windows');
  await turn();
  f.revoke();
  gate.resolve(true);
  await assert.rejects(pending, (error) => {
    assert.equal((error as Error).message, 'NOTIFICATION_COORDINATOR_AUTHORITY');
    return true;
  });
  assert.equal(f.counts().sendCalls, 0);
  assert.equal(f.state('windows').attempt, 0);
  assert.equal(f.journal().participation.list(f.project, 10)[0].state, 'open');
});

test('revocation immediately before send is confirmed no-send; revocation after a possible send is unknown', async (t) => {
  const f = fixture(t),
    store = f.store();
  const coordinator = f.create({
    store: {
      ...store,
      reserve(...args) {
        const result = store.reserve(...args);
        f.revoke();
        return result;
      },
    },
  });
  coordinator.configure(f.project, 0, config);
  await assert.rejects(coordinator.retry(f.project, f.request.ref, 'windows'), /NOTIFICATION_COORDINATOR_AUTHORITY/);
  assert.equal(f.counts().sendCalls, 0);
  assert.equal(f.state('windows').state, 'failed');
  const current = f.create(),
    gate = f.deferred<'delivered' | 'failed' | 'unknown'>('unknown');
  f.behavior.send = () => gate.promise;
  const pending = current.retry(f.project, f.request.ref, 'windows');
  await turn();
  assert.equal(f.counts().sendCalls, 1);
  f.revoke();
  gate.resolve('delivered');
  await assert.rejects(pending, /NOTIFICATION_COORDINATOR_AUTHORITY/);
  assert.equal(f.state('windows').state, 'unknown');
  const reopened = f.create();
  await reopened.retry(f.project, f.request.ref, 'windows');
  assert.equal(f.counts().sendCalls, 1);
});

test('non-undefined and rejected thenable authority results are consumed and denied synchronously', async (t) => {
  const f = fixture(t);
  for (const assertCurrent of [() => false, () => Promise.reject(new Error('SECRET rejected authority'))]) {
    const coordinator = f.create({ authority: () => ({ assertCurrent }) });
    assert.throws(() => coordinator.view(f.project), /NOTIFICATION_COORDINATOR_AUTHORITY/);
    await assert.rejects(coordinator.retry(f.project, f.request.ref, 'windows'), /NOTIFICATION_COORDINATOR_AUTHORITY/);
    await turn();
  }
  assert.deepEqual(f.counts(), { availableCalls: 0, sendCalls: 0, factories: 0 });
});

test('dispatcher errors expose a fixed code rather than authority or project enumeration details', async (t) => {
  const f = fixture(t),
    coordinator = f.create({
      projects: () => {
        throw new Error('PRIVATE token=SECRET');
      },
    });
  assert.throws(
    () => coordinator.nextDue(),
    (error) => {
      assert.equal((error as Error).message, 'NOTIFICATION_COORDINATOR_UNAVAILABLE');
      return true;
    },
  );
  await assert.rejects(coordinator.tick(), (error) => {
    assert.equal((error as Error).message, 'NOTIFICATION_COORDINATOR_UNAVAILABLE');
    return true;
  });
  assert.equal(f.counts().sendCalls, 0);
  assert.equal(f.journal().participation.list(f.project, 10)[0].state, 'open');
});

test('restart recovery leaves possible send unknown and automatic/explicit paths never repeat it', async (t) => {
  const f = fixture(t),
    coordinator = f.create();
  coordinator.configure(f.project, 0, config);
  f.store().reserve(f.request.ref, 'windows', 1, 10);
  await coordinator.close();
  f.reopen();
  const restarted = f.create();
  assert.equal(f.state('windows').state, 'unknown');
  await restarted.tick();
  await restarted.retry(f.project, f.request.ref, 'windows');
  assert.equal(f.counts().sendCalls, 0);
  assert.equal(f.journal().participation.list(f.project, 10)[0].state, 'open');
});

test('close denies new admission, drains availability without issue and leaves the journal open', async (t) => {
  const f = fixture(t),
    coordinator = f.create(),
    gate = f.deferred(true);
  coordinator.configure(f.project, 0, config);
  f.behavior.available = () => gate.promise;
  const pending = coordinator.retry(f.project, f.request.ref, 'windows');
  await turn();
  let closed = false;
  const closing = coordinator.close().then(() => {
    closed = true;
  });
  await turn();
  assert.equal(closed, false);
  assert.equal(coordinator.nextDue(), null);
  assert.throws(() => coordinator.view(f.project), /NOTIFICATION_COORDINATOR_CLOSED/);
  await assert.rejects(coordinator.retry(f.project, f.request.ref, 'windows'), /NOTIFICATION_COORDINATOR_CLOSED/);
  gate.resolve(true);
  await assert.rejects(pending, /NOTIFICATION_COORDINATOR_CLOSED/);
  await closing;
  await coordinator.tick();
  assert.equal(f.state('windows').attempt, 0);
  assert.equal(f.counts().sendCalls, 0);
  assert.equal(f.store().settings(f.project).revision, 1);
});

test('close after possible send drains acknowledgement while the caller still owns an open store', async (t) => {
  const f = fixture(t),
    coordinator = f.create(),
    gate = f.deferred<'delivered' | 'failed' | 'unknown'>('unknown');
  coordinator.configure(f.project, 0, config);
  f.behavior.send = () => gate.promise;
  const pending = coordinator.retry(f.project, f.request.ref, 'windows');
  await turn();
  assert.equal(f.state('windows').state, 'sending');
  let closed = false;
  const closing = coordinator.close().then(() => {
    closed = true;
  });
  await turn();
  assert.equal(closed, false);
  gate.resolve('delivered');
  await pending;
  await closing;
  assert.equal(f.state('windows').state, 'delivered');
  assert.equal(f.store().settings(f.project).revision, 1);
  assert.equal(f.journal().participation.list(f.project, 10)[0].decisions.length, 0);
});

test('closing an automatic tick during availability drains without turning normal shutdown into a dispatcher failure', async (t) => {
  const f = fixture(t),
    coordinator = f.create(),
    gate = f.deferred(true);
  coordinator.configure(f.project, 0, config);
  f.behavior.available = () => gate.promise;
  const pending = coordinator.tick();
  await turn();
  const closing = coordinator.close();
  gate.resolve(true);
  await pending;
  await closing;
  assert.equal(f.counts().sendCalls, 0);
  assert.equal(f.state('windows').attempt, 0);
  assert.equal(f.store().settings(f.project).revision, 1);
});
