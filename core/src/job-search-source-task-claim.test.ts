import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { JobSearchStore } from './services/job-search-store.js';
import { JobSearchService } from './services/job-search.js';
import { packageRequestHash } from './services/job-search-source-task-claim.js';
import type { JobSourcePackageRequest, JobSourceTaskLink } from './model/job-search-source-workspace.js';

const source = {
  id: 'source',
  version: 1,
  address: 'https://synthetic.example/',
  desiredOperations: ['search'] as const,
  existingConnectionId: null,
};
const key = { source: { id: source.id, version: source.version }, requestKey: 'original-request' };
const original: JobSourcePackageRequest = {
  ...key,
  address: source.address,
  operations: source.desiredOperations,
  contractVersion: 1,
  reason: 'Original requested purpose',
};
const run1 = '00000000-0000-4000-8000-000000000001',
  run2 = '00000000-0000-4000-8000-000000000002';
function fixture(t: { after(fn: () => void): void }, extra: JobSourceTaskLink[] = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'job-source-claim-'));
  const store = new JobSearchStore(dir);
  store.update('p', 0, (data) => {
    data.sourceWorkspace = {
      sources: [source],
      links: [{ kind: 'task', ...key, state: 'requested', task: null, reason: original.reason }, ...extra],
    };
  });
  store.close();
  let callbacks = 0;
  const poison = async (): Promise<never> => {
    callbacks++;
    throw new Error('No host/view/model callbacks');
  };
  const services: JobSearchService[] = [];
  const open = () => {
    const service = new JobSearchService(dir, {
      assertProject: poison,
      sources: {
        listSourceOptions: poison,
        getQualifiedJobOperation: poison,
        prepareSourcePackage: poison,
        lookupSourcePackageTask: poison,
      },
    });
    services.push(service);
    return service;
  };
  t.after(() => {
    for (const service of services) {
      try {
        service.close();
      } catch {
        /* Closed for restart. */
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const data = () => {
    const db = new DatabaseSync(path.join(dir, 'job-search.sqlite'));
    const row = db.prepare('SELECT revision,payload FROM workspaces WHERE project=?').get('p') as { revision: number; payload: string };
    db.close();
    return { revision: row.revision, data: JSON.parse(row.payload) };
  };
  return { dir, open, data, callbacks: () => callbacks, hash: packageRequestHash('p', original) };
}

test('read-only claim discovery preserves original hash and performs no issuance or callbacks', (t) => {
  const f = fixture(t),
    service = f.open();
  const before = f.data();
  const read = service.readJobSourceTaskClaim('p', key);
  assert.deepEqual(read, { state: 'unassigned', requestHash: f.hash });
  assert.equal('then' in read, false);
  assert.deepEqual(f.data(), before);
  assert.equal(f.callbacks(), 0);
  assert.notEqual(packageRequestHash('other', original), f.hash);
  assert.notEqual(packageRequestHash('p', { ...original, reason: 'Changed current draft' }), f.hash);
  assert.equal(service.readJobSourceTaskClaim('p', { ...key, requestKey: 'missing' }).state, 'unknown');
  assert.equal(service.readJobSourceTaskClaim('q', key).state, 'unknown');
});

test('durable CAS assigns one unknown RunFile ID before start; another owner and restart hold the same ID', (t) => {
  const f = fixture(t),
    one = f.open(),
    two = f.open();
  let simulatedStarts = 0;
  const first = one.claimJobSourceTask('p', { ...key, assignedRunId: run1, requestHash: f.hash });
  assert.equal(first.state, 'claimed');
  const marker = f.data().data.sourceWorkspace.links.at(-1);
  assert.equal(marker.state, 'unknown');
  assert.equal(marker.task.kind, 'harness');
  assert.equal(marker.task.id, run1);
  assert.equal(marker.task.state, 'unknown');
  if (first.state === 'claimed') simulatedStarts++;
  const after = f.data(),
    second = two.claimJobSourceTask('p', { ...key, assignedRunId: run2, requestHash: f.hash });
  assert.ok(second.state === 'held');
  assert.equal(second.task.id, run1);
  assert.deepEqual(f.data(), after);
  one.close();
  two.close();
  const restarted = f.open();
  const held = restarted.claimJobSourceTask('p', { ...key, assignedRunId: run2, requestHash: f.hash });
  assert.ok(held.state === 'held');
  assert.equal(held.task.id, run1);
  assert.equal(held.requestHash, f.hash);
  assert.ok(Object.isFrozen(held.task));
  // There is deliberately no RunFile: a crash here leaves assigned/unknown, never another claimed start.
  const discovery = restarted.readJobSourceTaskClaim('p', key);
  assert.ok(discovery.state === 'assigned');
  assert.equal(discovery.task.id, run1);
  assert.equal(simulatedStarts, 1);
  assert.equal(f.callbacks(), 0);
  const db = new DatabaseSync(path.join(f.dir, 'job-search.sqlite'));
  assert.deepEqual(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((row) => row.name),
    ['workspaces'],
  );
  assert.equal((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 7);
  db.close();
});

test('unknown outcome without assignment and wrong request hash never issue a run', (t) => {
  const f = fixture(t, [{ kind: 'task', ...key, state: 'unknown', task: null, reason: original.reason }]),
    service = f.open();
  const before = f.data();
  assert.equal(service.claimJobSourceTask('p', { ...key, assignedRunId: run1, requestHash: f.hash }).state, 'unknown');
  assert.deepEqual(f.data(), before);
  const g = fixture(t),
    other = g.open(),
    clean = g.data();
  assert.equal(other.claimJobSourceTask('p', { ...key, assignedRunId: run1, requestHash: 'd'.repeat(64) }).state, 'unknown');
  assert.deepEqual(g.data(), clean);
  assert.equal(other.claimJobSourceTask('p', { ...key, assignedRunId: '../unsafe', requestHash: g.hash }).state, 'unknown');
  assert.deepEqual(g.data(), clean);
});

test('initial issue requires latest source; an already issued historical key remains discoverable', (t) => {
  const f = fixture(t),
    service = f.open();
  assert.equal(service.claimJobSourceTask('p', { ...key, assignedRunId: run1, requestHash: f.hash }).state, 'claimed');
  const store = new JobSearchStore(f.dir);
  const snapshot = store.read('p');
  store.update('p', snapshot.revision, (data) => {
    data.sourceWorkspace = {
      ...data.sourceWorkspace,
      sources: [...data.sourceWorkspace.sources, { ...source, version: 2, address: 'https://changed.example/' }],
    };
  });
  store.close();
  const held = service.claimJobSourceTask('p', { ...key, assignedRunId: run2, requestHash: f.hash });
  assert.ok(held.state === 'held');
  assert.equal(held.task.id, run1);
  const g = fixture(t),
    fresh = g.open();
  const other = new JobSearchStore(g.dir);
  const old = other.read('p');
  other.update('p', old.revision, (data) => {
    data.sourceWorkspace = {
      ...data.sourceWorkspace,
      sources: [...data.sourceWorkspace.sources, { ...source, version: 2, address: 'https://changed.example/' }],
    };
  });
  other.close();
  const before = g.data();
  assert.equal(fresh.claimJobSourceTask('p', { ...key, assignedRunId: run1, requestHash: g.hash }).state, 'unavailable');
  assert.deepEqual(g.data(), before);
});

test('conflicting assignment history or requested purpose is unknown rather than a new task', (t) => {
  const f = fixture(t, [
      {
        kind: 'task',
        ...key,
        state: 'unknown',
        task: { kind: 'harness', id: run1, state: 'unknown', resultSha: null },
        reason: original.reason,
      },
      {
        kind: 'task',
        ...key,
        state: 'linked',
        task: { kind: 'harness', id: run2, state: 'running', resultSha: null },
        reason: original.reason,
      },
    ]),
    service = f.open();
  const before = f.data();
  assert.equal(service.readJobSourceTaskClaim('p', key).state, 'unknown');
  assert.equal(service.claimJobSourceTask('p', { ...key, assignedRunId: run2, requestHash: f.hash }).state, 'unknown');
  assert.deepEqual(f.data(), before);
  const g = fixture(t, [{ kind: 'task', ...key, state: 'requested', task: null, reason: 'Another requested purpose' }]),
    other = g.open();
  assert.equal(other.claimJobSourceTask('p', { ...key, assignedRunId: run1, requestHash: g.hash }).state, 'unknown');
});
