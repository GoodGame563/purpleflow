import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { SqliteBackgroundJournal } from './background/store.js';
import { backgroundDigest } from './background/authority.js';
import { createLocalOwnerPort } from './windows-receipts.js';
import type { BackgroundSnapshot } from './model/background.js';

// Synthetic owned-stop receipts exercise journal/lookup binding only; no native helper is run here.
test('schema8 abandoned unfinished pass retains committed cursor and records through resume and reopen', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'background-abandon-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let journal = new SqliteBackgroundJournal(dir);
  journal.close();
  const legacy = new DatabaseSync(path.join(dir, 'background.sqlite'));
  legacy.exec('DROP TABLE graph_pass_abandonments; DROP TABLE background_stream_heads; PRAGMA user_version=6');
  legacy.close();
  journal = new SqliteBackgroundJournal(dir);
  const db = new DatabaseSync(path.join(dir, 'background.sqlite'));
  try {
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 8);
    const body = {
      project: 'C:/synthetic/abandon-project',
      request: 'Synthetic journal fixture',
      workflow: { version: 2 as const, name: 'Pages', stages: [], edges: [] },
      baseSha: 'a'.repeat(40),
    };
    const snapshot: BackgroundSnapshot = { ...body, digest: backgroundDigest(body) };
    const schedule = { id: 'abandon-fixture', revision: 1, enabled: true, firstDue: 0, periodMs: 60000, timeZone: 'UTC' };
    journal.bindings.bind(schedule, null, snapshot);
    let claim = journal.bindings.claimCurrent(schedule.id, 1, 0, 'manual')!;
    const stream = JSON.stringify([snapshot.project, 'source', 'account', 'stream']);
    const execution = 'issued-page-execution';
    const pass = journal.pages.openPass(claim, execution, stream);
    journal.pages.commitPage(claim, execution, 1, stream, pass.passId, null, {
      records: [{ id: 'one', version: '1', value: { n: 1 } }],
      nextCursor: '1',
      done: false,
    });
    journal.close();
    db.exec('DROP TABLE graph_pass_abandonments; DROP TABLE background_stream_heads; PRAGMA user_version=6');
    journal = new SqliteBackgroundJournal(dir);
    assert.equal(db.prepare('SELECT pass_id FROM background_stream_heads WHERE stream=?').get(stream)?.pass_id, pass.passId);
    assert.equal(db.prepare('SELECT cursor FROM streams WHERE stream=?').get(stream)?.cursor, '1');
    assert.equal(db.prepare('SELECT count(*) AS n FROM records').get()?.n, 1);
    claim = journal.bindings.adoptAfterReview(claim);
    const owner = createLocalOwnerPort(dir, randomUUID(), {
      exe: process.execPath,
      sha256: createHash('sha256').update(fs.readFileSync(process.execPath)).digest('hex'),
    });
    const prepared = owner.prepare();
    const stop = { ref: prepared.target.ref, owner };
    assert.throws(() => journal.pages.abandonPass(claim, execution, stream, pass.passId, stop), /unverified/);
    assert.equal(journal.pages.openPass(claim, execution, stream).passId, pass.passId);
    fs.writeFileSync(
      path.join(prepared.target.root, prepared.target.ref.attemptId + '.json'),
      JSON.stringify({ version: 1, ...prepared.target.ref, localStop: 'verified' }),
    );
    assert.throws(
      () => journal.pages.abandonPass(claim, 'other-execution', stream, pass.passId, stop),
      /Abandonment does not match current claim and unfinished pass/,
    );
    assert.throws(
      () => journal.pages.abandonPass(claim, execution, stream, 'other-pass', stop),
      /Abandoned pass changed or a newer pass owns the stream/,
    );
    assert.deepEqual(journal.pages.abandonPass(claim, execution, stream, pass.passId, stop), { outcome: 'abandoned', cursor: '1' });
    const reordered = { ownerId: stop.ref.ownerId, attemptId: stop.ref.attemptId, profileId: stop.ref.profileId };
    assert.deepEqual(journal.pages.abandonPass(claim, execution, stream, pass.passId, { ref: reordered, owner }), {
      outcome: 'abandoned',
      cursor: '1',
    });

    assert.deepEqual(journal.pages.abandonPass(claim, execution, stream, pass.passId, stop), { outcome: 'abandoned', cursor: '1' });
    assert.equal(db.prepare('SELECT done FROM import_passes WHERE pass_id=?').get(pass.passId)?.done, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM graph_page_receipts WHERE done=1').get()?.n, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM current_imports').get()?.n, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM records').get()?.n, 1);
    const secondPrepared = owner.prepare();
    const secondStop = { ref: secondPrepared.target.ref, owner };
    fs.writeFileSync(
      path.join(secondPrepared.target.root, secondPrepared.target.ref.attemptId + '.json'),
      JSON.stringify({ version: 1, ...secondPrepared.target.ref, localStop: 'verified' }),
    );
    assert.throws(() => journal.pages.abandonPass(claim, execution, stream, pass.passId, secondStop), /changed|newer/);
    const sameClaimNewPass = journal.pages.openPass(claim, 'same-claim-new-execution', stream);
    assert.equal(sameClaimNewPass.cursor, '1');
    assert.throws(() => journal.pages.abandonPass(claim, execution, stream, pass.passId, stop), /newer/);
    assert.equal(db.prepare('SELECT pass_id FROM current_imports WHERE stream=?').get(stream)?.pass_id, sameClaimNewPass.passId);
    journal.pages.abandonPass(claim, 'same-claim-new-execution', stream, sameClaimNewPass.passId, secondStop);
    assert.throws(() => journal.pages.abandonPass(claim, execution, stream, pass.passId, stop), /newer/);
    journal.close();
    db.prepare('UPDATE streams SET cursor=? WHERE stream=?').run('wrong-cursor', stream);
    const wrongCheckpoint = fs.readFileSync(path.join(dir, 'background.sqlite'));
    assert.throws(() => new SqliteBackgroundJournal(dir), /Abandoned unfinished pass binding or cursor is corrupt/);
    assert.deepEqual(fs.readFileSync(path.join(dir, 'background.sqlite')), wrongCheckpoint);
    db.prepare('UPDATE streams SET cursor=? WHERE stream=?').run('1', stream);
    journal = new SqliteBackgroundJournal(dir);
    const adopted = journal.bindings.adoptAfterReview(claim);

    journal.finish(adopted.runId, 'paused');
    journal.resumeSchedule(schedule.id, 1);
    const next = journal.bindings.claimCurrent(schedule.id, 1, 1, 'manual')!;
    const nextPass = journal.pages.openPass(next, 'new-execution', stream);
    assert.notEqual(nextPass.passId, pass.passId);
    assert.equal(nextPass.cursor, '1');
    assert.throws(() => journal.pages.abandonPass(claim, execution, stream, pass.passId, stop), /Stale background claim/);
    assert.equal(db.prepare('SELECT pass_id FROM current_imports WHERE stream=?').get(stream)?.pass_id, nextPass.passId);
    const receipt = journal.pages.commitPage(next, 'new-execution', 1, stream, nextPass.passId, '1', {
      records: [
        { id: 'one', version: '1', value: { n: 1 } },
        { id: 'two', version: '1', value: { n: 2 } },
      ],
      nextCursor: '2',
      done: true,
    });
    assert.equal(receipt.insertedCount, 1);
    journal.finish(next.runId, 'passed');
    assert.equal(db.prepare('SELECT cursor FROM streams WHERE stream=?').get(stream)?.cursor, '2');
    assert.equal(db.prepare('SELECT count(*) AS n FROM records').get()?.n, 2);
    journal.close();
    journal = new SqliteBackgroundJournal(dir);
    journal.close();
    journal = new SqliteBackgroundJournal(dir);
    assert.equal(db.prepare('SELECT outcome FROM graph_pass_abandonments WHERE run_id=?').get(claim.runId)?.outcome, 'abandoned');
    assert.equal(db.prepare('SELECT count(*) AS n FROM records').get()?.n, 2);
    journal.close();
    db.prepare('UPDATE graph_pass_abandonments SET cursor=? WHERE run_id=?').run('corrupt-cursor', claim.runId);
    const bytes = fs.readFileSync(path.join(dir, 'background.sqlite'));
    assert.throws(() => new SqliteBackgroundJournal(dir), /Abandoned unfinished pass binding or cursor is corrupt/);
    assert.deepEqual(fs.readFileSync(path.join(dir, 'background.sqlite')), bytes);
  } finally {
    journal.close();
    db.close();
  }
});

test('schema8 missing abandonment table fails closed without repairing or changing profile bytes', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'background-abandon-missing-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  new SqliteBackgroundJournal(dir).close();
  const file = path.join(dir, 'background.sqlite');
  const db = new DatabaseSync(file);
  db.exec('DROP TABLE graph_pass_abandonments');
  db.close();
  const before = fs.readFileSync(file);
  assert.throws(() => new SqliteBackgroundJournal(dir), /abandonment table is incomplete/);
  assert.deepEqual(fs.readFileSync(file), before);
});

test('schema8 current import requires its exact stream head, missing or foreign head stays corrupt', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'background-head-corrupt-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const j = new SqliteBackgroundJournal(dir);
  const body = {
    project: 'C:/synthetic/head-project',
    request: 'Head integrity',
    workflow: { version: 2 as const, name: 'Pages', stages: [], edges: [] },
    baseSha: 'a'.repeat(40),
  };
  j.bindings.bind({ id: 'head-fixture', revision: 1, enabled: true, firstDue: 0, periodMs: 60000, timeZone: 'UTC' }, null, {
    ...body,
    digest: backgroundDigest(body),
  });
  const claim = j.bindings.claimCurrent('head-fixture', 1, 0, 'manual')!;
  const one = JSON.stringify([body.project, 'source', 'account', 'one']),
    two = JSON.stringify([body.project, 'source', 'account', 'two']);
  const p1 = j.pages.openPass(claim, 'head-one', one),
    p2 = j.pages.openPass(claim, 'head-two', two);
  j.close();
  const db = new DatabaseSync(path.join(dir, 'background.sqlite'));
  try {
    db.prepare('DELETE FROM background_stream_heads WHERE stream=?').run(one);
    let before = fs.readFileSync(path.join(dir, 'background.sqlite'));
    assert.throws(() => new SqliteBackgroundJournal(dir), /no matching stream head/);
    assert.deepEqual(fs.readFileSync(path.join(dir, 'background.sqlite')), before);
    db.exec('PRAGMA foreign_keys=OFF'); // Deliberate persisted corruption, never a production migration.
    db.prepare('INSERT INTO background_stream_heads(stream,pass_id) VALUES(?,?)').run(one, p2.passId);
    before = fs.readFileSync(path.join(dir, 'background.sqlite'));
    assert.throws(() => new SqliteBackgroundJournal(dir), /stream head foreign key/);
    assert.deepEqual(fs.readFileSync(path.join(dir, 'background.sqlite')), before);
    assert.notEqual(p1.passId, p2.passId);
  } finally {
    db.close();
  }
});

test('unissued abandonment cannot erase committed data and rejects false proof or late pass writes', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'background-unissued-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let journal = new SqliteBackgroundJournal(dir);
  const db = new DatabaseSync(path.join(dir, 'background.sqlite'));
  try {
    const body = {
      project: 'C:/synthetic/unissued-project',
      request: 'No command',
      workflow: { version: 2 as const, name: 'Pages', stages: [], edges: [] },
      baseSha: 'b'.repeat(40),
    };
    const snapshot = { ...body, digest: backgroundDigest(body) };
    journal.bindings.bind({ id: 'unissued', revision: 1, enabled: true, firstDue: 0, periodMs: 60000, timeZone: 'UTC' }, null, snapshot);
    const claim = journal.bindings.claimCurrent('unissued', 1, 0, 'manual')!;
    const stream = JSON.stringify([body.project, 's', 'a', 'records']);
    const first = journal.pages.openPass(claim, 'first', stream);
    journal.pages.commitPage(claim, 'first', 1, stream, first.passId, null, {
      records: [{ id: 'one', version: '1', value: 1 }],
      nextCursor: '1',
      done: false,
    });
    assert.throws(() => journal.pages.abandonUnissuedPass(claim, 'first', stream, first.passId, () => true), /not proven unissued/);
    assert.equal(db.prepare('SELECT cursor FROM streams WHERE stream=?').get(stream)?.cursor, '1');
    assert.equal(db.prepare('SELECT count(*) AS n FROM records').get()?.n, 1);
    // Existing owned-stop path is still required for this committed prefix.
    const owner = createLocalOwnerPort(dir, randomUUID(), {
      exe: process.execPath,
      sha256: createHash('sha256').update(fs.readFileSync(process.execPath)).digest('hex'),
    });
    const prepared = owner.prepare();
    fs.writeFileSync(
      path.join(prepared.target.root, prepared.target.ref.attemptId + '.json'),
      JSON.stringify({ version: 1, ...prepared.target.ref, localStop: 'verified' }),
    );
    journal.pages.abandonPass(claim, 'first', stream, first.passId, { ref: prepared.target.ref, owner });
    const next = journal.pages.openPass(claim, 'next', stream);
    assert.equal(next.cursor, '1');
    assert.throws(() => journal.pages.abandonUnissuedPass(claim, 'next', stream, next.passId, () => false), /not proven unissued/);
    assert.equal(db.prepare('SELECT pass_id FROM current_imports WHERE stream=?').get(stream)?.pass_id, next.passId);
    assert.deepEqual(
      journal.pages.abandonUnissuedPass(claim, 'next', stream, next.passId, () => true),
      { outcome: 'abandoned', cursor: '1' },
    );
    assert.equal(
      db.prepare('SELECT stop_ref_json FROM graph_pass_abandonments WHERE execution_id=?').get('next')?.stop_ref_json,
      '{"unissued":true}',
    );
    assert.equal(db.prepare('SELECT cursor FROM streams WHERE stream=?').get(stream)?.cursor, '1');
    assert.equal(db.prepare('SELECT count(*) AS n FROM records').get()?.n, 1);
    assert.equal(db.prepare('SELECT count(*) AS n FROM graph_page_receipts').get()?.n, 1);
    assert.throws(() => journal.pages.openPass(claim, 'next', stream), /current|abandon|unfinished/i);
    assert.throws(
      () => journal.pages.commitPage(claim, 'next', 1, stream, next.passId, '1', { records: [], nextCursor: null, done: true }),
      /current|abandon|unfinished/i,
    );
    journal.close();
    journal = new SqliteBackgroundJournal(dir);
    assert.equal(db.prepare('SELECT count(*) AS n FROM current_imports').get()?.n, 0);
    assert.equal(db.prepare('SELECT cursor FROM streams WHERE stream=?').get(stream)?.cursor, '1');
  } finally {
    journal.close();
    db.close();
  }
});
