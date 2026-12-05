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
    assert.throws(() => j.pages.readPageReceipt(original, execution, 1, stream, pass.passId, null, wire), /Stale background/);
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
      /missing its exact final receipt/,
      'corrupt completed pass is never null/absent',
    );
  } finally {
    j.close();
    db.close();
  }
});
