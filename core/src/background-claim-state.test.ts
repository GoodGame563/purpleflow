import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { SqliteBackgroundJournal } from './background/store.js';
import { backgroundDigest } from './background/authority.js';

test('private graph claim marker is exact, durable and never silently adopts an old generation', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'background-claim-phase-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let journal = new SqliteBackgroundJournal(dir);
  try {
    const body = {
      project: 'C:/synthetic/claim-phase',
      request: 'Claim marker fixture',
      workflow: { version: 2 as const, name: 'Marker', stages: [], edges: [] },
      baseSha: 'a'.repeat(40),
    };
    journal.bindings.bind({ id: 'claim-marker', revision: 1, enabled: true, firstDue: 0, periodMs: 60000, timeZone: 'UTC' }, null, {
      ...body,
      digest: backgroundDigest(body),
    });
    const original = journal.bindings.claimCurrent('claim-marker', 1, 0, 'manual')!;

    assert.equal(journal.bindings.claimState(original), 'claimed');
    for (const wrong of [
      { ...original, slot: 1 },
      { ...original, revision: 2 },
      { ...original, generation: 'other-generation' },
      { ...original, runId: 'other-run' },
    ]) {
      assert.throws(() => journal.bindings.claimState(wrong), /exact active binding/);
      assert.throws(() => journal.bindings.markClaimIssued(wrong), /exact active binding/);
    }
    assert.equal(journal.bindings.claimState(original), 'claimed');
    journal.bindings.markClaimIssued(original);
    assert.equal(journal.bindings.claimState(original), 'issued');
    journal.bindings.markClaimIssued(original);
    assert.equal(journal.bindings.claimState(original), 'issued');
    journal.close();
    journal = new SqliteBackgroundJournal(dir);
    assert.equal(journal.bindings.claimState(original), 'issued', 'read does not adopt or restart the issued graph');
    assert.throws(() => journal.bindings.markClaimIssued(original), /exact active binding/);
    const current = journal.bindings.adoptAfterReview(original);
    assert.notEqual(current.generation, original.generation);
    assert.throws(() => journal.bindings.claimState(original), /exact active binding/);
    journal.bindings.markClaimIssued(current);
    assert.equal(journal.bindings.claimState(current), 'issued');
    const db = new DatabaseSync(path.join(dir, 'background.sqlite'));
    try {
      db.prepare("UPDATE claim_bindings SET state='quarantined' WHERE run_id=?").run(current.runId);
      assert.throws(() => journal.bindings.markClaimIssued(current), /terminal or quarantined/);
      db.prepare("UPDATE claim_bindings SET state='issued' WHERE run_id=?").run(current.runId);
      db.prepare('UPDATE claim_bindings SET snapshot_digest=? WHERE run_id=?').run('b'.repeat(64), current.runId);
      assert.throws(() => journal.bindings.claimState(current), /exact active binding/);
      assert.throws(() => journal.bindings.markClaimIssued(current), /exact active binding/);
      db.prepare('UPDATE claim_bindings SET snapshot_digest=? WHERE run_id=?').run(backgroundDigest(body), current.runId);
    } finally {
      db.close();
    }
    journal.finish(current.runId, 'paused');
    assert.throws(() => journal.bindings.claimState(current), /exact active binding/);
    assert.throws(() => journal.bindings.markClaimIssued(current), /exact active binding/);
  } finally {
    journal.close();
  }
});

test('pre-claim pause is revision-CAS only and preserves due, enabled, pending and history without a fake claim', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'background-preclaim-pause-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const j = new SqliteBackgroundJournal(dir);
  try {
    const body = {
      project: 'C:/synthetic/pause-project',
      request: 'Pause fixture',
      workflow: { version: 2 as const, name: 'Marker', stages: [], edges: [] },
      baseSha: 'a'.repeat(40),
    };
    j.bindings.bind({ id: 'pause-fixture', revision: 1, enabled: true, firstDue: 0, periodMs: 60000, timeZone: 'UTC' }, null, {
      ...body,
      digest: backgroundDigest(body),
    });
    const before = j.bindings.states()[0];
    assert.throws(() => j.pauseSchedule('pause-fixture', 2), /cannot be paused/);
    j.pauseSchedule('pause-fixture', 1);
    assert.deepEqual({ ...j.bindings.states()[0], paused: false }, before);
    assert.equal(j.bindings.claimCurrent('pause-fixture', 1, 180000, 'timer'), null);
    assert.equal(j.bindings.states()[0].nextDue, before.nextDue);
    assert.deepEqual(j.bindings.activeClaims(), []);
    j.resumeSchedule('pause-fixture', 1);
    const active = j.bindings.claimCurrent('pause-fixture', 1, 180000, 'timer')!;
    assert.throws(() => j.pauseSchedule('pause-fixture', 1), /while active/);
    assert.equal(j.bindings.activeClaims()[0].runId, active.runId);
  } finally {
    j.close();
  }
});
