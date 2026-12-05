import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createLocalOwnerPort } from './windows-receipts.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { SqliteBackgroundJournal } from './background/store.js';
import { backgroundDigest } from './background/authority.js';
import type { WirePage } from './model/background.js';

test('current reviewed claim reads exact immutable completed final receipt across generations without a new page', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'background-receipt-read-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let j = new SqliteBackgroundJournal(dir);
  const db = new DatabaseSync(path.join(dir, 'background.sqlite'));
  try {
    const body = {
      project: 'C:/synthetic/receipt-project',
      request: 'Read-only recovery proof',
      workflow: { version: 2 as const, name: 'Pages', stages: [], edges: [] },
      baseSha: 'a'.repeat(40),
    };
    j.bindings.bind({ id: 'receipt-fixture', revision: 1, enabled: true, firstDue: 0, periodMs: 60000, timeZone: 'UTC' }, null, {
      ...body,
      digest: backgroundDigest(body),
    });
    const original = j.bindings.claimCurrent('receipt-fixture', 1, 0, 'manual')!;
    const stream = JSON.stringify([body.project, 'source', 'account', 'stream']),
      execution = 'final-sql-before-json';
    const pass = j.pages.openPass(original, execution, stream);
    const wire: WirePage = { records: [{ id: 'one', version: '1', value: { n: 1 } }], nextCursor: '1', done: true };
    assert.equal(j.pages.readPageReceipt(original, execution, 1, stream, pass.passId, null, wire), null);
    assert.throws(() => j.pages.readPageReceipt(original, execution, 99, stream, pass.passId, null, wire), /coordinates/);
    assert.throws(() => j.pages.readPageReceipt(original, execution, 1, stream, pass.passId, 'wrong', wire), /coordinates/);

    const receipt = j.pages.commitPage(original, execution, 1, stream, pass.passId, null, wire);
    const oldBinding = db.prepare('SELECT * FROM claim_import_passes WHERE run_id=? AND execution_id=?').get(original.runId, execution);
    const oldPass = db.prepare('SELECT * FROM import_passes WHERE stream=? AND pass_id=?').get(stream, pass.passId);
    j.close();
    j = new SqliteBackgroundJournal(dir);
    const current = j.bindings.adoptAfterReview(original);
    assert.notEqual(current.generation, original.generation);
    assert.throws(
      () => j.pages.commitPage(current, execution, 1, stream, pass.passId, null, wire),
      /not owned/,
      'normal write/replay gate is deliberately unchanged',
    );
    const bytes = fs.readFileSync(path.join(dir, 'background.sqlite'));
    assert.deepEqual(j.pages.readPageReceipt(current, execution, 1, stream, pass.passId, null, wire), receipt);
    assert.deepEqual(fs.readFileSync(path.join(dir, 'background.sqlite')), bytes);
    assert.deepEqual(
      db.prepare('SELECT * FROM claim_import_passes WHERE run_id=? AND execution_id=?').get(original.runId, execution),
      oldBinding,
    );
    assert.deepEqual(db.prepare('SELECT * FROM import_passes WHERE stream=? AND pass_id=?').get(stream, pass.passId), oldPass);
    assert.throws(() => j.pages.readPageReceipt(original, execution, 1, stream, pass.passId, null, wire), /active binding/);
    const negativeBindings: Array<[string, string, string, string | null, WirePage]> = [
      ['other', stream, pass.passId, null, wire],
      [execution, JSON.stringify([body.project, 'source', 'account', 'other']), pass.passId, null, wire],
      [execution, stream, 'other-pass', null, wire],
      [execution, stream, pass.passId, 'wrong', wire],
      [execution, stream, pass.passId, null, { ...wire, records: [{ id: 'one', version: '1', value: { n: 2 } }] }],
    ];
    for (const [exec, scope, id, previous, page] of negativeBindings)
      assert.throws(() => j.pages.readPageReceipt(current, exec, 1, scope, id, previous, page), /binding|conflicts/);
    const next = j.pages.openPass(current, 'later-execution', stream);
    j.pages.commitPage(current, 'later-execution', 1, stream, next.passId, '1', {
      records: [{ id: 'two', version: '1', value: { n: 2 } }],
      nextCursor: '2',
      done: true,
    });
    assert.deepEqual(
      j.pages.readPageReceipt(current, execution, 1, stream, pass.passId, null, wire),
      receipt,
      'historical read does not require the old stream head or roll it back',
    );
    assert.equal(db.prepare('SELECT cursor FROM streams WHERE stream=?').get(stream)?.cursor, '2');
    assert.equal(db.prepare('SELECT count(*) AS n FROM records').get()?.n, 2);
    const abandonedStream = JSON.stringify([body.project, 'source', 'account', 'abandoned']);
    const abandoned = j.pages.openPass(current, 'abandoned-before-final', abandonedStream);
    // Synthetic durable stop receipt only; no native helper or generated program is executed.
    const owner = createLocalOwnerPort(dir, randomUUID(), {
      exe: process.execPath,
      sha256: createHash('sha256').update(fs.readFileSync(process.execPath)).digest('hex'),
    });
    const prepared = owner.prepare();
    fs.writeFileSync(
      path.join(prepared.target.root, prepared.target.ref.attemptId + '.json'),
      JSON.stringify({ version: 1, ...prepared.target.ref, localStop: 'verified' }),
    );
    j.pages.abandonPass(current, 'abandoned-before-final', abandonedStream, abandoned.passId, { ref: prepared.target.ref, owner });
    assert.throws(
      () => j.pages.readPageReceipt(current, 'abandoned-before-final', 1, abandonedStream, abandoned.passId, null, wire),
      /abandoned/,
    );
    db.prepare('DELETE FROM graph_page_receipts WHERE run_id=? AND execution_id=?').run(current.runId, execution);
    assert.throws(
      () => j.pages.readPageReceipt(current, execution, 1, stream, pass.passId, null, wire),
      /missing its exact receipt/,
      'corrupt completed pass is never null/absent',
    );
  } finally {
    j.close();
    db.close();
  }
});

test('active original claim reads nonfinal, final and abandoned prefix receipts without adoption or mutation', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'background-receipt-prefix-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let j = new SqliteBackgroundJournal(dir);
  const db = new DatabaseSync(path.join(dir, 'background.sqlite'));
  try {
    const body = {
      project: 'C:/synthetic/prefix',
      request: 'Prefix',
      workflow: { version: 2 as const, name: 'Pages', stages: [], edges: [] },
      baseSha: 'b'.repeat(40),
    };
    j.bindings.bind({ id: 'prefix', revision: 1, enabled: true, firstDue: 0, periodMs: 60000, timeZone: 'UTC' }, null, {
      ...body,
      digest: backgroundDigest(body),
    });
    const original = j.bindings.claimCurrent('prefix', 1, 0, 'manual')!;
    const stream = JSON.stringify([body.project, 'source', 'account', 'stream']);
    const pass = j.pages.openPass(original, 'prefix-pass', stream);
    const first: WirePage = { records: [{ id: 'a', version: '1', value: 1 }], nextCursor: '1', done: false };
    const final: WirePage = { records: [{ id: 'b', version: '1', value: 2 }], nextCursor: '2', done: true };
    const receipt = j.pages.commitPage(original, 'prefix-pass', 1, stream, pass.passId, null, first);
    const snapshot = () =>
      JSON.stringify(
        db
          .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
          .all()
          .map((row) => [row.name, db.prepare('SELECT * FROM "' + row.name + '" ORDER BY rowid').all()]),
      );
    let before = snapshot();
    assert.deepEqual(j.pages.readPageReceipt(original, 'prefix-pass', 1, stream, pass.passId, null, first), receipt);
    assert.equal(j.pages.readPageReceipt(original, 'prefix-pass', 2, stream, pass.passId, '1', final), null);
    assert.equal(snapshot(), before);
    const graphRow = db.prepare('SELECT * FROM graph_page_receipts WHERE run_id=? AND execution_id=?').get(original.runId, 'prefix-pass')!;
    db.prepare('DELETE FROM graph_page_receipts WHERE run_id=? AND execution_id=?').run(original.runId, 'prefix-pass');
    before = snapshot();
    assert.throws(
      () => j.pages.readPageReceipt(original, 'prefix-pass', 1, stream, pass.passId, '1', final),
      /durable|receipt/,
      'missing graph receipt cannot reset page numbering on an advanced durable checkpoint',
    );
    assert.equal(snapshot(), before);
    db.prepare(
      'INSERT INTO graph_page_receipts (' +
        Object.keys(graphRow).join(',') +
        ') VALUES (' +
        Object.keys(graphRow)
          .map(() => '?')
          .join(',') +
        ')',
    ).run(...Object.values(graphRow));
    const lowerRow = db.prepare('SELECT * FROM page_receipts WHERE stream=? AND pass_id=?').get(stream, pass.passId)!;
    db.prepare('DELETE FROM page_receipts WHERE stream=? AND pass_id=?').run(stream, pass.passId);
    before = snapshot();
    assert.throws(
      () => j.pages.readPageReceipt(original, 'prefix-pass', 1, stream, pass.passId, null, first),
      /durable|receipt/,
      'graph receipt cannot prove a page whose lower-level receipt is missing',
    );
    assert.equal(snapshot(), before);
    db.prepare(
      'INSERT INTO page_receipts (' +
        Object.keys(lowerRow).join(',') +
        ') VALUES (' +
        Object.keys(lowerRow)
          .map(() => '?')
          .join(',') +
        ')',
    ).run(...Object.values(lowerRow));
    const completedStream = JSON.stringify([body.project, 'source', 'account', 'two-page-completed']);
    const completed = j.pages.openPass(original, 'two-page-completed', completedStream);
    const completedPrefix = j.pages.commitPage(original, 'two-page-completed', 1, completedStream, completed.passId, null, first);
    const completedFinal = j.pages.commitPage(original, 'two-page-completed', 2, completedStream, completed.passId, '1', final);
    before = snapshot();
    assert.deepEqual(
      j.pages.readPageReceipt(original, 'two-page-completed', 1, completedStream, completed.passId, null, first),
      completedPrefix,
    );
    assert.deepEqual(
      j.pages.readPageReceipt(original, 'two-page-completed', 2, completedStream, completed.passId, '1', final),
      completedFinal,
    );
    assert.equal(snapshot(), before);
    j.close();
    j = new SqliteBackgroundJournal(dir);
    before = snapshot();
    const bytes = fs.readFileSync(path.join(dir, 'background.sqlite'));
    assert.deepEqual(j.pages.readPageReceipt(original, 'prefix-pass', 1, stream, pass.passId, null, first), receipt);
    assert.equal(snapshot(), before);
    assert.deepEqual(fs.readFileSync(path.join(dir, 'background.sqlite')), bytes);
    assert.deepEqual(
      j.pages.readPageReceipt(original, 'two-page-completed', 1, completedStream, completed.passId, null, first),
      completedPrefix,
    );
    assert.deepEqual(
      j.pages.readPageReceipt(original, 'two-page-completed', 2, completedStream, completed.passId, '1', final),
      completedFinal,
    );
    assert.equal(snapshot(), before);
    db.prepare('DELETE FROM page_receipts WHERE stream=? AND pass_id=?').run(stream, pass.passId);
    before = snapshot();
    assert.throws(
      () => j.pages.readPageReceipt(original, 'prefix-pass', 1, stream, pass.passId, null, first),
      /durable|receipt/,
      'old-generation proof also requires its immutable lower-level receipt',
    );
    assert.equal(snapshot(), before);
    db.prepare(
      'INSERT INTO page_receipts (' +
        Object.keys(lowerRow).join(',') +
        ') VALUES (' +
        Object.keys(lowerRow)
          .map(() => '?')
          .join(',') +
        ')',
    ).run(...Object.values(lowerRow));
    for (const [column, bad, good] of [
      ['record_count', 9, 1],
      ['inserted_count', 9, 1],
      ['previous_cursor', 'foreign', null],
      ['next_cursor', 'foreign', '1'],
      ['receipt_digest', '0'.repeat(64), receipt.receiptDigest],
      ['done', 1, 0],
    ] as const) {
      db.prepare('UPDATE graph_page_receipts SET ' + column + '=? WHERE run_id=? AND execution_id=?').run(
        bad,
        original.runId,
        'prefix-pass',
      );
      assert.throws(() => j.pages.readPageReceipt(original, 'prefix-pass', 1, stream, pass.passId, null, first), /conflicts/);
      db.prepare('UPDATE graph_page_receipts SET ' + column + '=? WHERE run_id=? AND execution_id=?').run(
        good,
        original.runId,
        'prefix-pass',
      );
    }
    db.prepare('UPDATE schedule_snapshots SET digest=? WHERE schedule_id=?').run('0'.repeat(64), original.scheduleId);
    assert.throws(() => j.pages.readPageReceipt(original, 'prefix-pass', 1, stream, pass.passId, null, first), /snapshot/);
    db.prepare('UPDATE schedule_snapshots SET digest=? WHERE schedule_id=?').run(backgroundDigest(body), original.scheduleId);
    assert.throws(() => j.pages.readPageReceipt(original, 'prefix-pass', 2, stream, pass.passId, '1', final), /Old-generation/);
    for (const wrong of [
      { ...original, slot: 1 },
      { ...original, revision: 2 },
      { ...original, scheduleId: 'other' },
      { ...original, generation: 'other' },
      { ...original, runId: 'other' },
    ])
      assert.throws(() => j.pages.readPageReceipt(wrong, 'prefix-pass', 1, stream, pass.passId, null, first), /active binding/);
    assert.throws(() => j.pages.commitPage(original, 'prefix-pass', 2, stream, pass.passId, '1', final), /Stale/);
    const current = j.bindings.adoptAfterReview(original);
    assert.deepEqual(j.pages.readPageReceipt(current, 'prefix-pass', 1, stream, pass.passId, null, first), receipt);
    assert.equal(j.pages.readPageReceipt(current, 'prefix-pass', 2, stream, pass.passId, '1', final), null);
    // Abandon an actual nonfinal pass in the current generation, then read its
    // immutable prefix after both the head and generation have changed.
    const scope = JSON.stringify([body.project, 'source', 'account', 'abandoned-prefix']);
    const abandoned = j.pages.openPass(current, 'abandoned-prefix', scope);
    const prefix = j.pages.commitPage(current, 'abandoned-prefix', 1, scope, abandoned.passId, null, first);
    const owner = createLocalOwnerPort(dir, randomUUID(), {
      exe: process.execPath,
      sha256: createHash('sha256').update(fs.readFileSync(process.execPath)).digest('hex'),
    });
    const prepared = owner.prepare();
    fs.writeFileSync(
      path.join(prepared.target.root, prepared.target.ref.attemptId + '.json'),
      JSON.stringify({ version: 1, ...prepared.target.ref, localStop: 'verified' }),
    );
    j.pages.abandonPass(current, 'abandoned-prefix', scope, abandoned.passId, { ref: prepared.target.ref, owner });
    const next = j.pages.openPass(current, 'after-abandoned', scope);
    const finalReceipt = j.pages.commitPage(current, 'after-abandoned', 1, scope, next.passId, '1', final);
    before = snapshot();
    assert.deepEqual(j.pages.readPageReceipt(current, 'abandoned-prefix', 1, scope, abandoned.passId, null, first), prefix);
    assert.deepEqual(j.pages.readPageReceipt(current, 'after-abandoned', 1, scope, next.passId, '1', final), finalReceipt);
    assert.equal(snapshot(), before);
    j.close();
    j = new SqliteBackgroundJournal(dir);
    before = snapshot();
    assert.deepEqual(j.pages.readPageReceipt(current, 'abandoned-prefix', 1, scope, abandoned.passId, null, first), prefix);
    assert.deepEqual(j.pages.readPageReceipt(current, 'after-abandoned', 1, scope, next.passId, '1', final), finalReceipt);
    assert.equal(snapshot(), before);
    assert.throws(() => j.pages.readPageReceipt(current, 'abandoned-prefix', 2, scope, abandoned.passId, '1', final), /Old-generation/);
    db.prepare('UPDATE graph_page_receipts SET done=1 WHERE run_id=? AND execution_id=?').run(current.runId, 'abandoned-prefix');
    assert.throws(() => j.pages.readPageReceipt(current, 'abandoned-prefix', 1, scope, abandoned.passId, null, first), /conflicts/);
  } finally {
    j.close();
    db.close();
  }
});
