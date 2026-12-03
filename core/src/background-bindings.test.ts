import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, test } from 'node:test';
import { SqliteBackgroundJournal } from './background/store.js';
import type { BackgroundBindings, BackgroundSchedule, BackgroundSnapshot } from './model/background.js';
import type { HarnessGraph } from './model/harness.js';

type Snapshot = BackgroundSnapshot;
type Bindings = BackgroundBindings;

const journals: SqliteBackgroundJournal[] = [];

function journal(): SqliteBackgroundJournal {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-bindings-'));
  const value = new SqliteBackgroundJournal(dir);
  journals.push(value);
  return value;
}

function bindings(value: SqliteBackgroundJournal): Bindings {
  return (value as unknown as { bindings: Bindings }).bindings;
}

function db(value: SqliteBackgroundJournal): DatabaseSync {
  return (value as unknown as { db: DatabaseSync }).db;
}

function schedule(overrides: Partial<BackgroundSchedule> = {}): BackgroundSchedule {
  return {
    id: 'schedule-a',
    revision: 1,
    enabled: true,
    firstDue: 60_000,
    periodMs: 60_000,
    timeZone: 'UTC',
    ...overrides,
  };
}

function snapshot(overrides: Partial<Omit<Snapshot, 'digest'>> = {}): Snapshot {
  const body = {
    project: 'C:/fixtures/project',
    request: 'Run the local checks',
    workflow: { version: 2, name: 'Local', stages: [], edges: [] } as HarnessGraph,
    baseSha: 'a'.repeat(40),
    ...overrides,
  };
  const canonical = canonicalJson(body);
  return { ...body, digest: createHash('sha256').update(canonical).digest('hex') };
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(',')}}`;
}

afterEach(() => {
  for (const value of journals.splice(0)) value.close();
});

test('bindings snapshots are immutable per revision and claims require the expected revision', () => {
  const j = journal();
  const b = bindings(j);
  const snap = snapshot();
  const initial = schedule();
  b.bind(initial, null, snap);

  const claim = b.claimCurrent(initial.id, initial.revision, 660_001, 'timer')!;
  assert.equal(claim.slot, 660_000);
  assert.equal(b.claimCurrent(initial.id, initial.revision, 660_001, 'timer'), null);

  const edited = { ...initial, revision: 2, timeZone: 'Europe/Moscow' };
  b.bind(edited, 1, snap);
  assert.throws(() => b.claimCurrent(edited.id, 1, 660_001, 'manual'), /revision|stale/i);
  assert.deepEqual(b.snapshot(initial.id, 1), snap);
  assert.deepEqual(b.snapshot(initial.id, 2), snap);
  assert.deepEqual(b.activeClaims(), [claim]);
  assert.equal(b.states()[0].activeRunId, claim.runId);
  assert.equal(b.states()[0].reason, null);
  assert.throws(
    () => b.bind({ ...edited, revision: 3 }, 2, snapshot({ project: 'C:/fixtures/other-project' })),
    /project identity is immutable/i,
  );
  const tampered = { ...snap, request: 'Changed request' };
  assert.throws(() => b.bind({ ...edited, revision: 3 }, 2, tampered), /digest/i);
  assert.deepEqual(b.snapshot(initial.id, 2), snap);
  assert.equal(b.states()[0].schedule.revision, 2);
});

test('legacy schedules without snapshots remain visible for setup and cannot be claimed', () => {
  const j = journal();
  const b = bindings(j);
  j.addSchedule(schedule());

  assert.equal(b.states()[0].reason, 'snapshot_required');
  assert.equal(b.claimCurrent('schedule-a', 1, 660_001, 'timer'), null);
  assert.equal(b.claimCurrent('schedule-a', 1, 660_001, 'manual'), null);
  assert.equal(db(j).prepare('SELECT count(*) AS count FROM claims').get()?.count, 0);
});

test('binding a schedule and immutable snapshot rolls back together', () => {
  const j = journal();
  const b = bindings(j);
  db(j).exec(`CREATE TRIGGER reject_snapshot BEFORE INSERT ON schedule_snapshots
    BEGIN SELECT RAISE(ABORT,'injected snapshot failure'); END`);

  assert.throws(() => b.bind(schedule(), null, snapshot()), /injected snapshot failure/i);
  assert.deepEqual(b.states(), []);
  assert.equal(db(j).prepare('SELECT count(*) AS count FROM schedule_snapshots').get()?.count, 0);
});

test('claim creation rolls back if its snapshot binding cannot be recorded', () => {
  const j = journal();
  const b = bindings(j);
  b.bind(schedule(), null, snapshot());
  db(j).exec(`CREATE TRIGGER reject_claim_binding BEFORE INSERT ON claim_bindings
    BEGIN SELECT RAISE(ABORT,'injected claim binding failure'); END`);

  assert.throws(() => b.claimCurrent('schedule-a', 1, 660_001, 'timer'), /injected claim binding failure/i);
  assert.equal(b.activeClaims().length, 0);
  assert.equal(b.states()[0].activeRunId, null);
  assert.equal(b.states()[0].nextDue, 60_000);
});

test('adoption after review preserves the run and slot while fencing the old generation', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-adopt-'));
  const first = new SqliteBackgroundJournal(dir);
  journals.push(first);
  const b = bindings(first);
  b.bind(schedule(), null, snapshot());
  const old = b.claimCurrent('schedule-a', 1, 60_000, 'timer')!;
  first.close();
  journals.splice(journals.indexOf(first), 1);

  const recovered = new SqliteBackgroundJournal(dir);
  journals.push(recovered);
  const adopted = bindings(recovered).adoptAfterReview(old);
  assert.equal(adopted.runId, old.runId);
  assert.equal(adopted.slot, old.slot);
  assert.equal(adopted.revision, old.revision);
  assert.notEqual(adopted.generation, old.generation);
  assert.deepEqual(bindings(recovered).activeClaims(), [adopted]);
  assert.throws(() => bindings(recovered).adoptAfterReview(old), /stale|claim|generation/i);
});
