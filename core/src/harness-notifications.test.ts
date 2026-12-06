import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { DatabaseSync } from 'node:sqlite';
import { SqliteBackgroundJournal } from './background/store.js';
import type { HarnessRun } from './model/harness.js';
import { synchronizeHarnessParticipation } from './services/harness-participation-projection.js';
import { harnessExecutionRef } from './services/harness-execution-ref.js';
import { assertNotificationSchema, createHarnessNotificationStore, migrateNotificationSchema } from './background/notification-delivery.js';
import {
  HarnessNotifications,
  type HarnessNotificationEnvelope,
  type HarnessNotificationTransport,
} from './services/harness-notifications.js';

const hash = 'a'.repeat(64),
  project = 'notification-test-project';
function fixture(t: { after(fn: () => void): void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-notifications-'));
  let journal = new SqliteBackgroundJournal(dir);
  const db = () => (journal as unknown as { db: DatabaseSync }).db;
  const transaction = <T>(work: () => T): T => {
    db().exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      db().exec('COMMIT');
      return result;
    } catch (error) {
      db().exec('ROLLBACK');
      throw error;
    }
  };
  const generation = () => (journal as unknown as { assertCurrentGeneration(): string }).assertCurrentGeneration();
  const migrate = () => transaction(() => migrateNotificationSchema(db()));
  const store = () => createHarnessNotificationStore(db(), transaction, generation);
  t.after(() => {
    journal.close();
    const resolved = path.resolve(dir),
      intended = path.resolve(os.tmpdir());
    assert.ok(resolved.startsWith(intended + path.sep));
    fs.rmSync(resolved, { recursive: true, force: true });
  });
  const request = journal.participation.observe(
    { project, kind: 'adapter', id: 'source' },
    1,
    {
      link: { runId: 'run', cycle: 1, stageId: 'stage', executionId: 'execution', attempt: 1 },
      scheduleId: null,
      reason: 'ask',
      bindingDigest: hash,
      policyHash: null,
      expiresAt: null,
    },
    0,
  )!;
  return {
    dir,
    db,
    journal: () => journal,
    transaction,
    migrate,
    store,
    request,
    reopen() {
      journal.close();
      journal = new SqliteBackgroundJournal(dir);
      migrate();
      return journal;
    },
  };
}
const config = { center: true, windows: true, telegramEnabled: false, telegramConnectionId: null };

test('migration preserves all queued keys, exact request authority and foreign keys; reopening is idempotent', (t) => {
  const f = fixture(t),
    before = f.journal().participation.list(project, 0);
  f.migrate();
  f.migrate();
  assert.deepEqual(f.journal().participation.list(project, 1), before);
  assert.equal(f.store().list(project).length, 3);
  assert.deepEqual(f.db().prepare('PRAGMA foreign_key_check').all(), []);
  const reopened = f.reopen();
  assert.deepEqual(reopened.participation.list(project, 2), before);
  assert.equal(
    f
      .store()
      .list(project)
      .every((row) => row.state === 'queued' && row.attempt === 0),
    true,
  );
});

test('migration failure rolls back table replacement without dropping queued requests', (t) => {
  const f = fixture(t);
  assert.throws(
    () =>
      f.transaction(() => {
        migrateNotificationSchema(f.db());
        throw new Error('injected failure');
      }),
    /injected failure/,
  );
  const columns = f
    .db()
    .prepare('PRAGMA table_info(participation_deliveries)')
    .all()
    .map((row) => row.name);
  assert.deepEqual(columns, ['request_id', 'channel', 'state']);
  assert.equal(f.journal().participation.list(project, 1)[0].state, 'open');
});

test('opening a current schema rejects missing notification tables without silently recreating them', (t) => {
  const f = fixture(t);
  f.migrate();
  assertNotificationSchema(f.db());
  f.db().exec('DROP TABLE notification_settings');
  assert.throws(() => assertNotificationSchema(f.db()), /explicit repair/);
  assert.equal(f.db().prepare("SELECT name FROM sqlite_master WHERE name='notification_settings'").get(), undefined);
  assert.equal(f.journal().participation.list(project, 1)[0].state, 'open');
});

test('disabled and unconfigured channels preserve the same open request and cannot resume it', async (t) => {
  const f = fixture(t);
  f.migrate();
  const store = f.store();
  let sends = 0;
  const service = new HarnessNotifications(
    f.journal().participation,
    store,
    {
      available: async () => true,
      send: async () => {
        sends++;
        return 'delivered';
      },
    },
    () => 10,
  );
  await service.deliver(f.request.ref, 'windows');
  service.configure(project, 0, { ...config, windows: false, telegramEnabled: true });
  await service.deliver(f.request.ref, 'telegram');
  const view = service.view(project);
  assert.equal(view.deliveries.find((row) => row.channel === 'windows')?.state, 'disabled');
  assert.equal(view.deliveries.find((row) => row.channel === 'telegram')?.state, 'unconfigured');
  assert.equal(view.requests[0].state, 'open');
  assert.equal(view.requests[0].decisions.length, 0);
  assert.equal(sends, 0);
  assert.deepEqual(service.open(f.request.ref).blocker.link, f.request.blocker.link);
});

test('concurrent dispatch performs one transport call and getters/configuration/navigation never send', async (t) => {
  const f = fixture(t);
  f.migrate();
  const store = f.store(),
    envelopes: HarnessNotificationEnvelope[] = [];
  const service = new HarnessNotifications(
    f.journal().participation,
    store,
    {
      available: async () => true,
      send: async (envelope) => {
        envelopes.push(envelope);
        return 'delivered';
      },
    },
    () => 10,
  );
  service.configure(project, 0, config);
  service.view(project);
  service.open(f.request.ref);
  assert.equal(envelopes.length, 0);
  await Promise.all([service.deliver(f.request.ref, 'windows'), service.deliver(f.request.ref, 'windows')]);
  await service.deliver(f.request.ref, 'windows');
  assert.equal(envelopes.length, 1);
  assert.deepEqual(envelopes[0], {
    channel: 'windows',
    connectionId: null,
    requestId: f.request.ref.id,
    requestVersion: 1,
    text: 'Harness: требуется ваше участие. Откройте центр запросов.',
  });
  assert.equal(store.list(project).find((row) => row.channel === 'windows')?.attempt, 1);
  assert.equal(service.view(project).requests[0].state, 'open');
});

test('transport rejection/exception exposes only a fixed safe code and never becomes an owner answer', async (t) => {
  for (const outcome of ['failed', 'throw'] as const) {
    const f = fixture(t);
    f.migrate();
    const store = f.store();
    const transport: HarnessNotificationTransport = {
      available: async () => true,
      send: async () => {
        if (outcome === 'throw') throw new Error('SECRET token=user@example.org');
        return 'failed';
      },
    };
    const service = new HarnessNotifications(f.journal().participation, store, transport, () => 10);
    service.configure(project, 0, config);
    await service.deliver(f.request.ref, 'windows');
    const view = service.view(project),
      delivery = view.deliveries.find((row) => row.channel === 'windows')!;
    assert.equal(delivery.state, outcome === 'throw' ? 'unknown' : 'failed');
    assert.equal(delivery.code, outcome === 'throw' ? 'DELIVERY_INTERRUPTED' : 'DELIVERY_FAILED');
    assert.equal(view.requests[0].state, 'open');
    assert.equal(view.requests[0].decisions.length, 0);
    assert.ok(!JSON.stringify(view).includes('SECRET'));
    assert.ok(!JSON.stringify(view).includes('user@example.org'));
  }
});

test('restart during sending records unknown, rejects the old generation and never resends', async (t) => {
  const f = fixture(t);
  f.migrate();
  const store = f.store();
  store.configure(project, 0, config);
  const lease = store.reserve(f.request.ref, 'windows', 1, 5)!;
  f.reopen();
  const recovered = f.store();
  recovered.recover(100);
  assert.throws(() => recovered.settle(lease, 'delivered', 101), /generation changed/);
  let sends = 0;
  const service = new HarnessNotifications(
    f.journal().participation,
    recovered,
    {
      available: async () => true,
      send: async () => {
        sends++;
        return 'delivered';
      },
    },
    () => 102,
  );
  await service.deliver(f.request.ref, 'windows', true);
  assert.equal(sends, 0);
  assert.equal(service.view(project).requests[0].state, 'open');
  assert.equal(recovered.list(project).find((row) => row.channel === 'windows')?.state, 'unknown');
});

test('configuration and request changes while availability is awaited deny dispatch', async (t) => {
  const f = fixture(t);
  f.migrate();
  const store = f.store();
  store.configure(project, 0, config);
  let sends = 0;
  const service = new HarnessNotifications(
    f.journal().participation,
    store,
    {
      available: async () => {
        store.configure(project, 1, { ...config, windows: false });
        return true;
      },
      send: async () => {
        sends++;
        return 'delivered';
      },
    },
    () => 10,
  );
  await assert.rejects(service.deliver(f.request.ref, 'windows'), /Stale notification configuration/);
  assert.equal(sends, 0);
  const decision = f.journal().participation.reserve(f.request.ref, 'owner', null, 'deny', 11);
  f.journal().participation.settle(decision, 'notApplied', 12);
  await assert.rejects(service.deliver(f.request.ref, 'windows'), /request changed/);
  assert.equal(sends, 0);
});

test('configuration schema rejects extra secret fields and stale writes; center receipt is independent of request state', async (t) => {
  const f = fixture(t);
  f.migrate();
  const store = f.store();
  assert.throws(() => store.configure(project, 0, { ...config, token: 'SECRET' } as typeof config), /Invalid notification configuration/);
  store.configure(project, 0, config);
  assert.throws(() => store.configure(project, 0, config), /Stale notification configuration/);
  const service = new HarnessNotifications(
    f.journal().participation,
    store,
    {
      available: async () => false,
      send: async () => {
        throw new Error('must not send');
      },
    },
    () => 10,
  );
  await service.deliver(f.request.ref, 'center');
  assert.equal(service.view(project).deliveries.find((row) => row.channel === 'center')?.state, 'delivered');
  assert.equal(service.view(project).requests[0].state, 'open');
  assert.equal(service.view(project).requests[0].decisions.length, 0);
});

test('ordinary run projection creates one exact question, resolves only from source transition, and renews after a changed question', (t) => {
  const f = fixture(t);
  f.migrate();
  const store = f.store();
  const value = {
    id: 'ordinary-run',
    projectPath: project,
    request: 'fixture',
    cycle: 1,
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    workflow: {
      version: 1,
      name: 'fixture',
      stages: [
        {
          id: 'executor',
          title: 'Executor',
          role: 'executor',
          kind: 'program',
          command: process.execPath,
          args: [],
          isolation: 'trusted-host',
          timeoutMs: 1000,
        },
      ],
    },
    status: 'waiting',
    attempts: [
      {
        cycle: 1,
        instructionSnapshot: 'snapshot',
        stages: [
          {
            stageId: 'executor',
            executionId: 'ordinary-execution',
            status: 'waiting',
            instructionGate: { state: 'waiting', question: 'question1' },
            artifacts: [],
            tools: [],
          },
        ],
      },
    ],
  } as HarnessRun;
  synchronizeHarnessParticipation(value, f.journal().participation, store, 1);
  synchronizeHarnessParticipation(value, f.journal().participation, store, 2);
  const first = f
    .journal()
    .participation.list(project, 2)
    .find((row) => row.source.id === 'ordinary-run:ordinary-execution')!;
  assert.equal(first.state, 'open');
  assert.equal(first.ref.sourceSeq, 1);
  assert.deepEqual(first.blocker.link, {
    runId: 'ordinary-run',
    cycle: 1,
    stageId: 'executor',
    executionId: 'ordinary-execution',
    attempt: 1,
  });
  value.attempts[0].stages[0].status = 'running';
  value.status = 'running';
  synchronizeHarnessParticipation(value, f.journal().participation, store, 3);
  synchronizeHarnessParticipation(value, f.journal().participation, store, 4);
  assert.equal(
    f
      .journal()
      .participation.list(project, 4)
      .find((row) => row.ref.id === first.ref.id)?.state,
    'resolved',
  );
  value.attempts[0].stages[0].status = 'waiting';
  value.attempts[0].stages[0].instructionGate!.question = 'question2';
  value.status = 'waiting';
  synchronizeHarnessParticipation(value, f.journal().participation, store, 5);
  const next = f
    .journal()
    .participation.list(project, 5)
    .find((row) => row.state === 'open' && row.source.id === 'ordinary-run:ordinary-execution')!;
  assert.notEqual(next.ref.id, first.ref.id);
  assert.equal(next.ref.sourceSeq, 3);
  assert.equal(next.decisions.length, 0);
});

test('a failed attempt still requires explicit retry after availability or enabled state changes', async (t) => {
  const f = fixture(t);
  f.migrate();
  const store = f.store();
  let available = true,
    calls = 0;
  const service = new HarnessNotifications(
    f.journal().participation,
    store,
    { available: async () => available, send: async () => (++calls === 1 ? 'failed' : 'delivered') },
    () => 10,
  );
  service.configure(project, 0, config);
  await service.deliver(f.request.ref, 'windows');
  available = false;
  await service.deliver(f.request.ref, 'windows');
  available = true;
  await service.deliver(f.request.ref, 'windows');
  service.configure(project, 1, { ...config, windows: false });
  await service.deliver(f.request.ref, 'windows');
  service.configure(project, 2, config);
  await service.deliver(f.request.ref, 'windows');
  assert.equal(calls, 1);
  assert.equal(store.list(project).find((row) => row.channel === 'windows')?.state, 'failed');
  await service.deliver(f.request.ref, 'windows', true);
  assert.equal(calls, 2);
  assert.equal(store.list(project).find((row) => row.channel === 'windows')?.state, 'delivered');
});

test('deadline is checked at reservation after awaited availability and no expired request is sent', async (t) => {
  const f = fixture(t);
  f.migrate();
  const store = f.store();
  store.configure(project, 0, config);
  let now = 1,
    calls = 0;
  const request = f
    .journal()
    .participation.observe({ project, kind: 'adapter', id: 'deadline' }, 1, { ...f.request.blocker, expiresAt: 5 }, 0)!;
  const service = new HarnessNotifications(
    f.journal().participation,
    store,
    {
      available: async () => {
        now = 6;
        return true;
      },
      send: async () => {
        calls++;
        return 'delivered';
      },
    },
    () => now,
  );
  await assert.rejects(service.deliver(request.ref, 'windows'), /expired/);
  assert.equal(calls, 0);
  assert.equal(store.list(project).find((row) => row.requestId === request.ref.id && row.channel === 'windows')?.attempt, 0);
  assert.equal(service.view(project).requests.find((row) => row.ref.id === request.ref.id)?.state, 'expired');
});

test('legacy linear waiting has a stable navigation reference without modifying history and old cycles close their blockers', (t) => {
  const f = fixture(t);
  f.migrate();
  let store = f.store();
  const value = {
    id: 'legacy',
    projectPath: project,
    request: 'fixture',
    cycle: 1,
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    status: 'waiting',
    workflow: {
      version: 1,
      name: 'external',
      stages: [
        {
          id: 'ext',
          kind: 'external',
          title: 'External',
          role: 'reviewer',
          timeoutMs: 1000,
          profile: { model: 'fixture', effort: '', instructions: '', skills: [], tools: [] },
        },
      ],
    },
    attempts: [{ cycle: 1, stages: [{ stageId: 'ext', status: 'waiting', tools: [], artifacts: [] }] }],
  } as HarnessRun;
  const before = JSON.stringify(value),
    reference = harnessExecutionRef(value, 1, 0);
  assert.ok(reference);
  synchronizeHarnessParticipation(value, f.journal().participation, store, 1);
  const first = f
    .journal()
    .participation.list(project, 1)
    .find((row) => row.source.id === `legacy:${reference}`)!;
  assert.equal(first.blocker.link?.executionId, reference);
  assert.equal(first.state, 'open');
  assert.equal(JSON.stringify(value), before);
  f.reopen();
  store = f.store();
  synchronizeHarnessParticipation(value, f.journal().participation, store, 2);
  assert.equal(
    f
      .journal()
      .participation.list(project, 2)
      .find((row) => row.ref.id === first.ref.id)?.state,
    'open',
  );
  value.cycle = 2;
  value.status = 'passed';
  value.attempts.push({ cycle: 2, stages: [{ stageId: 'ext', status: 'passed', tools: [], artifacts: [] }] });
  synchronizeHarnessParticipation(value, f.journal().participation, store, 3);
  assert.equal(
    f
      .journal()
      .participation.list(project, 3)
      .find((row) => row.ref.id === first.ref.id)?.state,
    'resolved',
  );
  assert.equal(value.attempts[0].stages[0].status, 'waiting');
  const ambiguous = structuredClone(value);
  ambiguous.attempts.push(structuredClone(ambiguous.attempts[0]));
  assert.equal(harnessExecutionRef(ambiguous, 1, 0), null);
});
