import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, test } from 'node:test';
import { SqliteBackgroundJournal } from './background/store.js';
import { parseWirePage, validateWirePage } from './background/pages.js';
import type { BackgroundClaim, BackgroundSchedule, BackgroundSnapshot, WirePage } from './model/background.js';
import type { HarnessGraph } from './model/harness.js';

const journals: SqliteBackgroundJournal[] = [];

function journal(): SqliteBackgroundJournal {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-pages-'));
  const value = new SqliteBackgroundJournal(dir);
  journals.push(value);
  return value;
}

function profileDir(value: SqliteBackgroundJournal): string {
  return (value as unknown as { dataDir: string }).dataDir;
}

function snapshot(): BackgroundSnapshot {
  const body = {
    project: 'C:/synthetic/project',
    request: 'Import only the synthetic stream',
    workflow: {
      version: 2,
      name: 'Synthetic graph',
      stages: [
        {
          id: 'check',
          title: 'Check',
          role: 'checks',
          kind: 'program',
          command: 'python.exe',
          args: ['check.py'],
          isolation: 'trusted-host',
          timeoutMs: 10000,
        },
      ],
      edges: [],
    } as HarnessGraph,
    baseSha: 'a'.repeat(40),
  };
  return { ...body, digest: createHash('sha256').update(canonicalJson(body)).digest('hex') };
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

function pageOfCanonicalSize(size: number): WirePage {
  const template: WirePage = {
    records: [{ id: 'large', version: '1', value: '' }],
    nextCursor: 'large-cursor',
    done: false,
  };
  const valueBytes = size - Buffer.byteLength(canonicalJson(template), 'utf8');
  assert.ok(valueBytes >= 0);
  const value = 'я'.repeat(Math.floor(valueBytes / 2)) + 'x'.repeat(valueBytes % 2);
  const page: WirePage = { ...template, records: [{ ...template.records[0], value }] };
  assert.equal(Buffer.byteLength(canonicalJson(page), 'utf8'), size);
  assert.equal(Buffer.byteLength(JSON.stringify(page), 'utf8'), size);
  return page;
}

function pageState(value: SqliteBackgroundJournal, claim: BackgroundClaim, stream: string, executionId: string): string {
  const db = (value as unknown as { db: DatabaseSync }).db;
  const tables = [
    ['streams', 'SELECT stream,cursor,done,generation FROM streams WHERE stream=? ORDER BY stream', [stream]],
    ['records', 'SELECT stream,record_id,version,value_json FROM records WHERE stream=? ORDER BY record_id,version', [stream]],
    [
      'import_passes',
      'SELECT stream,pass_id,done,owner_run_id,owner_generation FROM import_passes WHERE stream=? ORDER BY pass_id',
      [stream],
    ],
    ['cursor_history', 'SELECT stream,pass_id,cursor_key FROM cursor_history WHERE stream=? ORDER BY pass_id,cursor_key', [stream]],
    [
      'page_receipts',
      'SELECT stream,pass_id,previous_key,checkpoint_key,done,records_hash FROM page_receipts WHERE stream=? ORDER BY pass_id,previous_key',
      [stream],
    ],
    [
      'claim_import_passes',
      'SELECT run_id,execution_id,stream,pass_id,generation FROM claim_import_passes WHERE run_id=? AND execution_id=? ORDER BY stream',
      [claim.runId, executionId],
    ],
    [
      'graph_page_receipts',
      'SELECT run_id,execution_id,page_no,stream,pass_id,previous_cursor,next_cursor,receipt_digest,done,record_count,inserted_count FROM graph_page_receipts WHERE run_id=? AND execution_id=? ORDER BY page_no',
      [claim.runId, executionId],
    ],
  ] as const;
  return JSON.stringify(tables.map(([table, sql, params]) => [table, db.prepare(sql).all(...params)]));
}

function journalState(value: SqliteBackgroundJournal): string {
  const db = (value as unknown as { db: DatabaseSync }).db;
  return JSON.stringify([
    db.prepare('SELECT key,value FROM metadata ORDER BY key').all(),
    db.prepare('SELECT * FROM schedules ORDER BY id').all(),
    db.prepare('SELECT * FROM claims ORDER BY run_id').all(),
    db.prepare('SELECT * FROM streams ORDER BY stream').all(),
    db.prepare('SELECT * FROM import_passes ORDER BY stream,pass_id').all(),
    db.prepare('SELECT * FROM current_imports ORDER BY stream').all(),
    db.prepare('SELECT * FROM cursor_history ORDER BY stream,pass_id,cursor_key').all(),
    db.prepare('SELECT * FROM records ORDER BY stream,record_id,version').all(),
    db.prepare('SELECT * FROM page_receipts ORDER BY stream,pass_id,previous_key').all(),
    db.prepare('SELECT * FROM claim_import_passes ORDER BY run_id,execution_id,stream').all(),
    db.prepare('SELECT * FROM graph_page_receipts ORDER BY run_id,execution_id,page_no').all(),
  ]);
}

function passOwnership(
  value: SqliteBackgroundJournal,
  stream: string,
  executionId: string,
): {
  pass: { pass_id: string; done: number; owner_run_id: string; owner_generation: string };
  binding: { run_id: string; execution_id: string; stream: string; pass_id: string; generation: string };
} {
  const db = (value as unknown as { db: DatabaseSync }).db;
  const binding = db
    .prepare('SELECT run_id,execution_id,stream,pass_id,generation FROM claim_import_passes WHERE stream=? AND execution_id=?')
    .get(stream, executionId) as { run_id: string; execution_id: string; stream: string; pass_id: string; generation: string };
  const pass = db
    .prepare('SELECT pass_id,done,owner_run_id,owner_generation FROM import_passes WHERE stream=? AND pass_id=?')
    .get(stream, binding.pass_id) as { pass_id: string; done: number; owner_run_id: string; owner_generation: string };
  return { pass, binding };
}

function pageContentForExecution(value: SqliteBackgroundJournal, stream: string, runId: string, executionId: string): string {
  const db = (value as unknown as { db: DatabaseSync }).db;
  return JSON.stringify([
    db.prepare('SELECT stream,cursor,done FROM streams WHERE stream=?').all(stream),
    db.prepare('SELECT * FROM records WHERE stream=? ORDER BY record_id,version').all(stream),
    db.prepare('SELECT * FROM current_imports WHERE stream=?').all(stream),
    db.prepare('SELECT * FROM cursor_history WHERE stream=? ORDER BY pass_id,cursor_key').all(stream),
    db.prepare('SELECT * FROM page_receipts WHERE stream=? ORDER BY pass_id,previous_key').all(stream),
    db.prepare('SELECT * FROM graph_page_receipts WHERE run_id=? AND execution_id=? ORDER BY page_no').all(runId, executionId),
  ]);
}

function rawJournalState(file: string): string {
  const db = new DatabaseSync(file);
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as {
      name: string;
    }[];
    return JSON.stringify(tables.map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()]));
  } finally {
    db.close();
  }
}

function reopenJournal(value: SqliteBackgroundJournal): SqliteBackgroundJournal {
  const dir = profileDir(value);
  value.close();
  const reopened = new SqliteBackgroundJournal(dir);
  journals.push(reopened);
  return reopened;
}

function claimedJournal(): { journal: SqliteBackgroundJournal; claim: BackgroundClaim } {
  const value = journal();
  const schedule: BackgroundSchedule = {
    id: 'pages-schedule',
    revision: 1,
    enabled: true,
    firstDue: 60_000,
    periodMs: 60_000,
    timeZone: 'UTC',
  };
  value.bindings.bind(schedule, null, snapshot());
  const claim = value.bindings.claimCurrent(schedule.id, schedule.revision, 660_001, 'manual');
  assert.ok(claim);
  return { journal: value, claim };
}

afterEach(() => {
  for (const value of journals.splice(0)) value.close();
});

test('WirePage parsing accepts only bounded complete JSON pages and rejects malformed scope', () => {
  const parsed = parseWirePage('{"records":[{"id":"one","version":"v1","value":{"n":1}}],"nextCursor":"c1","done":false}');
  assert.deepEqual(parsed, { records: [{ id: 'one', version: 'v1', value: { n: 1 } }], nextCursor: 'c1', done: false });
  for (const malformed of [
    '',
    '{"records":[],"nextCursor":null,"done":false}',
    '{"records":[],"nextCursor":null,"done":false,"extra":true}',
    '{"records":[{"id":"x","version":"1","value":null},{"id":"x","version":"1","value":null}],"nextCursor":"c","done":false}',
    '{"records":[],"nextCursor":"","done":false}',
    '{"records":[],"nextCursor":"c","done":true}',
  ]) {
    assert.throws(() => parseWirePage(malformed), { code: 'PAGE_RESPONSE_INVALID' });
  }
  assert.throws(() => validateWirePage({ records: [{ id: 'x', version: '1', value: new Date() }], nextCursor: 'c', done: false }));
  const multibyteUnderLimit = JSON.stringify({
    records: [{ id: 'x', version: '1', value: 'я'.repeat(300_000) }],
    nextCursor: 'c',
    done: false,
  });
  assert.ok(Buffer.byteLength(multibyteUnderLimit, 'utf8') < 1024 * 1024);
  assert.doesNotThrow(() => parseWirePage(multibyteUnderLimit));
  const overLimit = JSON.stringify({ records: [{ id: 'x', version: '1', value: 'я'.repeat(600_000) }], nextCursor: 'c', done: false });
  assert.throws(() => parseWirePage(overLimit), { code: 'PAGE_RESPONSE_TOO_LARGE' });
  assert.throws(() => parseWirePage(JSON.stringify({ records: [], nextCursor: '€'.repeat(6000), done: false })), {
    code: 'PAGE_CURSOR_TOO_LARGE',
  });
});

test('bound graph execution owns one pass, checkpoints receipts idempotently, and starts a fresh pass after done', () => {
  const { journal: value, claim } = claimedJournal();
  const stream = JSON.stringify(['C:/synthetic/project', 'source', 'account', 'stream']);
  const pages = value.pages;
  const first = pages.openPass(claim, 'execution-a', stream);
  assert.equal(first.cursor, null);
  assert.deepEqual(pages.openPass(claim, 'execution-a', stream), first, 'reopening the same execution returns its durable binding');
  assert.throws(() => pages.openPass(claim, 'execution-b', stream), /already bound|busy|recovery/i);

  const page1: WirePage = {
    records: [{ id: 'r1', version: 'v1', value: { value: 1 } }],
    nextCursor: 'c1',
    done: false,
  };
  const receipt1 = pages.commitPage(claim, 'execution-a', 1, stream, first.passId, null, page1);
  assert.equal(receipt1.done, false);
  assert.deepEqual(pages.openPass(claim, 'execution-a', stream), { passId: first.passId, cursor: 'c1' });
  assert.deepEqual(pages.commitPage(claim, 'execution-a', 1, stream, first.passId, null, page1), receipt1);
  assert.throws(() => pages.commitPage(claim, 'execution-a', 1, stream, first.passId, null, { ...page1, nextCursor: 'different' }));

  const final: WirePage = {
    records: [{ id: 'r2', version: 'v1', value: { value: 2 } }],
    nextCursor: 'c2',
    done: true,
  };
  const receipt2 = pages.commitPage(claim, 'execution-a', 2, stream, first.passId, 'c1', final);
  assert.equal(receipt2.done, true);
  assert.equal(receipt2.recordCount, 1);
  assert.deepEqual(pages.commitPage(claim, 'execution-a', 2, stream, first.passId, 'c1', final), receipt2);
  assert.deepEqual(pages.openPass(claim, 'execution-a', stream), { passId: first.passId, cursor: 'c2' });

  const second = pages.openPass(claim, 'execution-c', stream);
  assert.notEqual(second.passId, first.passId, 'terminal pass does not block the next scheduled collection');
  assert.equal(second.cursor, 'c2');
  assert.throws(() => pages.openPass(claim, 'execution-a', stream), /no longer current/i);
  assert.throws(() => pages.commitPage(claim, 'execution-a', 3, stream, first.passId, 'c2', final), /checkpoint/i);
});

test('durable page receipt sequence rejects skipped pages and cursor substitution', () => {
  const { journal: value, claim } = claimedJournal();
  const stream = JSON.stringify(['C:/synthetic/project', 'source', 'account', 'stream']);
  const pass = value.pages.openPass(claim, 'execution-a', stream);
  const page: WirePage = { records: [], nextCursor: 'c1', done: false };
  assert.throws(() => value.pages.commitPage(claim, 'execution-a', 2, stream, pass.passId, 'c1', page), /checkpoint/i);
  value.pages.commitPage(claim, 'execution-a', 1, stream, pass.passId, null, page);
  assert.throws(() => value.pages.commitPage(claim, 'execution-a', 2, stream, pass.passId, 'wrong', page), /checkpoint/i);
  assert.throws(() => value.pages.commitPage(claim, 'execution-a', 2, stream, pass.passId, 'c1', { ...page, nextCursor: 'c1' }), /loop/i);
  assert.equal(value.pages.commitPage(claim, 'execution-a', 2, stream, pass.passId, 'c1', { ...page, nextCursor: 'c2' }).done, false);
});

test('page operations revalidate the claim snapshot digest before mutating cursor or records', () => {
  const { journal: value, claim } = claimedJournal();
  const stream = JSON.stringify(['C:/synthetic/project', 'source', 'account', 'stream']);
  const pass = value.pages.openPass(claim, 'execution-a', stream);
  const db = (value as unknown as { db: DatabaseSync }).db;
  const snapshotRow = db
    .prepare('SELECT workflow_json FROM schedule_snapshots WHERE schedule_id=? AND revision=?')
    .get(claim.scheduleId, claim.revision) as { workflow_json: string };
  db.prepare('UPDATE schedule_snapshots SET workflow_json=? WHERE schedule_id=? AND revision=?').run(
    JSON.stringify({ version: 2, name: 'tampered', stages: [], edges: [] }),
    claim.scheduleId,
    claim.revision,
  );
  assert.throws(
    () => value.pages.commitPage(claim, 'execution-a', 1, stream, pass.passId, null, { records: [], nextCursor: 'c1', done: false }),
    /verified bound claim/i,
  );
  db.prepare('UPDATE schedule_snapshots SET workflow_json=? WHERE schedule_id=? AND revision=?').run(
    snapshotRow.workflow_json,
    claim.scheduleId,
    claim.revision,
  );
  assert.equal(
    value.pages.commitPage(claim, 'execution-a', 1, stream, pass.passId, null, { records: [], nextCursor: 'c1', done: false }).done,
    false,
  );
});

test('page passes reject legacy unbound claims without creating stream state', () => {
  const value = journal();
  const schedule: BackgroundSchedule = {
    id: 'legacy-pages',
    revision: 1,
    enabled: true,
    firstDue: 60_000,
    periodMs: 60_000,
    timeZone: 'UTC',
  };
  value.addSchedule(schedule);
  const claim = value.claim(schedule.id, 660_001, 'manual');
  assert.ok(claim);
  const stream = JSON.stringify(['C:/synthetic/project', 'source', 'account', 'stream']);
  assert.throws(() => value.pages.openPass(claim, 'execution-a', stream), /verified bound claim/i);
  const db = (value as unknown as { db: DatabaseSync }).db;
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS count FROM streams').get()?.count), 0);
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS count FROM import_passes').get()?.count), 0);
});

test('one execution owns one stream; a rejected second stream is atomic and distinct executions remain independent', () => {
  const { journal: value, claim } = claimedJournal();
  const streamA = JSON.stringify(['C:/synthetic/project', 'source', 'account', 'stream-a']);
  const streamB = JSON.stringify(['C:/synthetic/project', 'source', 'account', 'stream-b']);
  const passA = value.pages.openPass(claim, 'execution-a', streamA);
  const before = journalState(value);
  assert.throws(() => value.pages.openPass(claim, 'execution-a', streamB), /already bound to another import stream/i);
  assert.equal(journalState(value), before, 'a stream mismatch creates neither a stream nor a pass');

  const passB = value.pages.openPass(claim, 'execution-b', streamB);
  assert.equal(value.pages.openPass(claim, 'execution-b', streamB).passId, passB.passId);
  const pageA: WirePage = { records: [{ id: 'a', version: '1', value: 'A' }], nextCursor: 'a1', done: false };
  const pageB: WirePage = { records: [{ id: 'b', version: '1', value: 'B' }], nextCursor: 'b1', done: false };
  assert.equal(value.pages.commitPage(claim, 'execution-a', 1, streamA, passA.passId, null, pageA).insertedCount, 1);
  assert.equal(value.pages.commitPage(claim, 'execution-b', 1, streamB, passB.passId, null, pageB).insertedCount, 1);
});

test('a different stream may be the first scope, but the same execution cannot switch back', () => {
  const { journal: value, claim } = claimedJournal();
  const streamA = JSON.stringify(['C:/synthetic/project', 'source', 'account', 'stream-a']);
  const streamB = JSON.stringify(['C:/synthetic/project', 'source', 'account', 'stream-b']);
  const passB = value.pages.openPass(claim, 'execution-a', streamB);
  const before = journalState(value);
  assert.throws(() => value.pages.openPass(claim, 'execution-a', streamA), /already bound to another import stream/i);
  assert.equal(journalState(value), before);
  const pageB: WirePage = { records: [], nextCursor: 'b1', done: false };
  assert.equal(value.pages.commitPage(claim, 'execution-a', 1, streamB, passB.passId, null, pageB).done, false);
});

test('a schema 3 profile migrates to schema 5 and adds both graph binding uniqueness indexes', () => {
  const value = journal();
  const schedule: BackgroundSchedule = {
    id: 'schema-three',
    revision: 1,
    enabled: true,
    firstDue: 60_000,
    periodMs: 60_000,
    timeZone: 'UTC',
  };
  value.addSchedule(schedule);
  const claim = value.claim(schedule.id, 660_001, 'manual');
  assert.ok(claim);
  const stream = JSON.stringify(['C:/synthetic/project', 'source', 'account', 'legacy']);
  const pass = value.beginImport(claim, stream);
  value.page(claim, stream, pass.passId, null, { records: [{ id: 'r1', version: '1', value: 'kept' }], nextCursor: 'c1', done: false });
  const dir = profileDir(value);
  value.close();
  const raw = new DatabaseSync(path.join(dir, 'background.sqlite'));
  try {
    raw.exec(
      'DROP TABLE graph_page_receipts; DROP TABLE claim_import_passes; DROP TABLE claim_bindings; DROP TABLE schedule_snapshots; PRAGMA user_version=3;',
    );
  } finally {
    raw.close();
  }

  const migrated = new SqliteBackgroundJournal(dir);
  journals.push(migrated);
  const db = (migrated as unknown as { db: DatabaseSync }).db;
  assert.equal(Number(db.prepare('PRAGMA user_version').get()?.user_version), 5);
  const indexes = db.prepare("PRAGMA index_list('claim_import_passes')").all() as { name: string; unique: number }[];
  assert.ok(indexes.some((index) => index.name === 'one_graph_execution_per_import_pass' && index.unique === 1));
  assert.ok(indexes.some((index) => index.name === 'one_stream_per_graph_execution' && index.unique === 1));
  assert.equal((db.prepare('SELECT cursor FROM streams WHERE stream=?').get(stream) as { cursor: string }).cursor, 'c1');
  assert.equal(
    (db.prepare('SELECT value_json FROM records WHERE stream=? AND record_id=?').get(stream, 'r1') as { value_json: string }).value_json,
    '"kept"',
  );
});

test('a valid old schema 4 page binding survives index installation and reopen unchanged', () => {
  const { journal: value, claim } = claimedJournal();
  const stream = JSON.stringify(['C:/synthetic/project', 'source', 'account', 'old-v4']);
  const pass = value.pages.openPass(claim, 'execution-v4', stream);
  const firstPage: WirePage = { records: [{ id: 'r1', version: '1', value: 'kept' }], nextCursor: 'c1', done: false };
  value.pages.commitPage(claim, 'execution-v4', 1, stream, pass.passId, null, firstPage);
  const finalReceipt = value.pages.commitPage(claim, 'execution-v4', 2, stream, pass.passId, 'c1', {
    records: [],
    nextCursor: null,
    done: true,
  });
  const dir = profileDir(value);
  const beforeDb = (value as unknown as { db: DatabaseSync }).db;
  const savedBinding = beforeDb.prepare('SELECT * FROM claim_import_passes').get();
  const savedReceipts = beforeDb.prepare('SELECT * FROM graph_page_receipts ORDER BY page_no').all();
  const savedPass = beforeDb.prepare('SELECT done FROM import_passes WHERE stream=? AND pass_id=?').get(stream, pass.passId);
  const savedCursor = beforeDb.prepare('SELECT cursor FROM streams WHERE stream=?').get(stream);
  beforeDb.exec('PRAGMA user_version=4');
  value.close();

  const reopened = new SqliteBackgroundJournal(dir);
  journals.push(reopened);
  const db = (reopened as unknown as { db: DatabaseSync }).db;
  assert.equal(Number(db.prepare('PRAGMA user_version').get()?.user_version), 5);
  assert.deepEqual(db.prepare('SELECT * FROM claim_import_passes').get(), savedBinding);
  assert.deepEqual(db.prepare('SELECT * FROM graph_page_receipts ORDER BY page_no').all(), savedReceipts);
  assert.deepEqual(db.prepare('SELECT done FROM import_passes WHERE stream=? AND pass_id=?').get(stream, pass.passId), savedPass);
  assert.deepEqual(db.prepare('SELECT cursor FROM streams WHERE stream=?').get(stream), savedCursor);
  const beforeStaleLookup = journalState(reopened);
  assert.throws(() => reopened.pages.openPass(claim, 'execution-v4', stream), /stale background claim/i);
  assert.equal(journalState(reopened), beforeStaleLookup, 'old claim lookup is fenced without changing rows');
  assert.equal(finalReceipt.insertedCount, 0);
});

test('completed graph pass history survives repeated storage adoption and journal reopen', () => {
  const { journal: initialJournal, claim } = claimedJournal();
  let value = initialJournal;
  const stream = JSON.stringify(['C:/synthetic/project', 'source', 'account', 'adoption-completed']);
  const executionId = 'execution-completed';
  const pass = value.pages.openPass(claim, executionId, stream);
  const finalPage: WirePage = { records: [{ id: 'completed-record', version: '1', value: 'kept' }], nextCursor: 'x1', done: true };
  const receipt = value.pages.commitPage(claim, executionId, 1, stream, pass.passId, null, finalPage);
  assert.equal(receipt.done, true);
  assert.deepEqual(value.pages.commitPage(claim, executionId, 1, stream, pass.passId, null, finalPage), receipt);
  assert.deepEqual(value.pages.openPass(claim, executionId, stream), { passId: pass.passId, cursor: 'x1' });
  const historyBefore = pageContentForExecution(value, stream, claim.runId, executionId);
  const ownershipBefore = passOwnership(value, stream, executionId);
  let currentClaim = claim;

  for (let adoption = 0; adoption < 2; adoption += 1) {
    value = reopenJournal(value);
    const adopted = value.bindings.adoptAfterReview(currentClaim);
    assert.equal(adopted.runId, claim.runId);
    assert.equal(adopted.slot, claim.slot);
    assert.equal(adopted.revision, claim.revision);
    assert.notEqual(adopted.generation, currentClaim.generation);
    assert.deepEqual(passOwnership(value, stream, executionId), ownershipBefore, 'completed pass owner and binding stay immutable');
    assert.equal(pageContentForExecution(value, stream, claim.runId, executionId), historyBefore);
    currentClaim = adopted;
  }

  value = reopenJournal(value);
  assert.deepEqual(passOwnership(value, stream, executionId), ownershipBefore);
  assert.equal(pageContentForExecution(value, stream, claim.runId, executionId), historyBefore);
  const beforeDeniedWrites = journalState(value);
  assert.throws(
    () => value.pages.commitPage(claim, executionId, 2, stream, pass.passId, 'x1', { records: [], nextCursor: null, done: true }),
    /current|stale|generation/i,
  );
  assert.throws(
    () => value.pages.commitPage(currentClaim, executionId, 2, stream, pass.passId, 'x1', { records: [], nextCursor: null, done: true }),
    /owned|stale|generation/i,
  );
  assert.equal(journalState(value), beforeDeniedWrites, 'stale and historical page writes are read-only failures');
});

test('mixed completed and unfinished histories survive two adoptions, completion, another adoption, and restart', () => {
  const { journal: initialJournal, claim } = claimedJournal();
  let value = initialJournal;
  const streamX = JSON.stringify(['C:/synthetic/project', 'source', 'account', 'adoption-completed-x']);
  const streamY = JSON.stringify(['C:/synthetic/project', 'source', 'account', 'adoption-active-y']);
  const executionX = 'execution-completed-x';
  const executionY = 'execution-active-y';
  const passX = value.pages.openPass(claim, executionX, streamX);
  const pageX: WirePage = { records: [{ id: 'x-record', version: '1', value: 'X' }], nextCursor: 'x1', done: true };
  const receiptX = value.pages.commitPage(claim, executionX, 1, streamX, passX.passId, null, pageX);
  assert.equal(receiptX.done, true);
  const passY = value.pages.openPass(claim, executionY, streamY);
  const pageY1: WirePage = { records: [{ id: 'y-record-1', version: '1', value: 'Y1' }], nextCursor: 'y1', done: false };
  const receiptY1 = value.pages.commitPage(claim, executionY, 1, streamY, passY.passId, null, pageY1);
  assert.equal(receiptY1.done, false);

  const xHistoryBefore = pageContentForExecution(value, streamX, claim.runId, executionX);
  const xOwnershipBefore = passOwnership(value, streamX, executionX);
  const yContentBefore = pageContentForExecution(value, streamY, claim.runId, executionY);
  let currentClaim = claim;
  for (let adoption = 0; adoption < 2; adoption += 1) {
    value = reopenJournal(value);
    const adopted = value.bindings.adoptAfterReview(currentClaim);
    assert.equal(adopted.runId, claim.runId);
    assert.equal(adopted.slot, claim.slot);
    assert.equal(adopted.revision, claim.revision);
    assert.notEqual(adopted.generation, currentClaim.generation);
    assert.deepEqual(passOwnership(value, streamX, executionX), xOwnershipBefore);
    assert.equal(pageContentForExecution(value, streamX, claim.runId, executionX), xHistoryBefore);
    assert.equal(pageContentForExecution(value, streamY, claim.runId, executionY), yContentBefore);
    const yOwnership = passOwnership(value, streamY, executionY);
    assert.equal(yOwnership.pass.done, 0);
    assert.equal(yOwnership.pass.owner_run_id, claim.runId);
    assert.equal(yOwnership.pass.owner_generation, adopted.generation);
    assert.equal(yOwnership.binding.generation, adopted.generation);
    currentClaim = adopted;
  }

  value = reopenJournal(value);
  assert.equal(pageContentForExecution(value, streamY, claim.runId, executionY), yContentBefore);
  const activeClaim = value.bindings.adoptAfterReview(currentClaim);
  assert.equal(activeClaim.runId, claim.runId);
  assert.equal(activeClaim.slot, claim.slot);
  assert.equal(activeClaim.revision, claim.revision);
  assert.notEqual(activeClaim.generation, currentClaim.generation);
  assert.deepEqual(passOwnership(value, streamX, executionX), xOwnershipBefore);
  const yActiveOwnership = passOwnership(value, streamY, executionY);
  assert.equal(yActiveOwnership.pass.done, 0);
  assert.equal(yActiveOwnership.pass.owner_generation, activeClaim.generation);
  assert.equal(yActiveOwnership.binding.generation, activeClaim.generation);
  currentClaim = activeClaim;
  const pageY2: WirePage = {
    records: [{ id: 'y-record-2', version: '1', value: 'Y2' }],
    nextCursor: 'y2',
    done: true,
  };
  const receiptY2 = value.pages.commitPage(currentClaim, executionY, 2, streamY, passY.passId, 'y1', pageY2);
  assert.equal(receiptY2.done, true);
  assert.deepEqual(value.pages.commitPage(currentClaim, executionY, 2, streamY, passY.passId, 'y1', pageY2), receiptY2);
  const xBeforeFinalAdoption = pageContentForExecution(value, streamX, claim.runId, executionX);
  const yBeforeFinalAdoption = pageContentForExecution(value, streamY, claim.runId, executionY);
  const yOwnershipBeforeFinalAdoption = passOwnership(value, streamY, executionY);
  assert.equal(yOwnershipBeforeFinalAdoption.pass.done, 1);
  assert.equal(yOwnershipBeforeFinalAdoption.pass.owner_generation, currentClaim.generation);
  assert.equal(yOwnershipBeforeFinalAdoption.binding.generation, currentClaim.generation);

  value = reopenJournal(value);
  const finalClaim = value.bindings.adoptAfterReview(currentClaim);
  assert.notEqual(finalClaim.generation, currentClaim.generation);
  assert.equal(pageContentForExecution(value, streamX, claim.runId, executionX), xBeforeFinalAdoption);
  assert.equal(pageContentForExecution(value, streamY, claim.runId, executionY), yBeforeFinalAdoption);
  assert.deepEqual(passOwnership(value, streamX, executionX), xOwnershipBefore);
  assert.deepEqual(passOwnership(value, streamY, executionY), yOwnershipBeforeFinalAdoption);
  assert.notEqual(
    passOwnership(value, streamX, executionX).binding.generation,
    passOwnership(value, streamY, executionY).binding.generation,
  );

  value = reopenJournal(value);
  assert.equal(pageContentForExecution(value, streamX, claim.runId, executionX), xBeforeFinalAdoption);
  assert.equal(pageContentForExecution(value, streamY, claim.runId, executionY), yBeforeFinalAdoption);
  const beforeDeniedWrites = journalState(value);
  for (const staleClaim of [claim, currentClaim]) {
    assert.throws(
      () => value.pages.commitPage(staleClaim, executionY, 3, streamY, passY.passId, 'y2', { records: [], nextCursor: null, done: true }),
      /current|stale|generation/i,
    );
  }
  assert.throws(
    () => value.pages.commitPage(finalClaim, executionX, 2, streamX, passX.passId, 'x1', { records: [], nextCursor: null, done: true }),
    /owned|stale|generation/i,
    'a current claim cannot append to its completed historical pass',
  );
  assert.equal(journalState(value), beforeDeniedWrites);
});

test('startup rejects corrupt open or completed adoption history without modifying database bytes', () => {
  const damages = [
    'open-pass-owner-and-binding-generation',
    'completed-pass-owner-generation',
    'completed-binding-generation',
    'completed-pass-owner-run',
    'completed-receipt-binding',
    'completed-terminal-flag',
  ] as const;

  for (const damage of damages) {
    const { journal: value, claim } = claimedJournal();
    const streamX = JSON.stringify(['C:/synthetic/project', 'source', 'account', `corrupt-x-${damage}`]);
    const streamY = JSON.stringify(['C:/synthetic/project', 'source', 'account', `corrupt-y-${damage}`]);
    const executionX = `execution-x-${damage}`;
    const executionY = `execution-y-${damage}`;
    const passX = value.pages.openPass(claim, executionX, streamX);
    value.pages.commitPage(claim, executionX, 1, streamX, passX.passId, null, {
      records: [{ id: 'x-record', version: '1', value: 'X' }],
      nextCursor: 'x1',
      done: true,
    });
    const passY = value.pages.openPass(claim, executionY, streamY);
    value.pages.commitPage(claim, executionY, 1, streamY, passY.passId, null, {
      records: [{ id: 'y-record', version: '1', value: 'Y' }],
      nextCursor: 'y1',
      done: false,
    });
    const dir = profileDir(value);
    const file = path.join(dir, 'background.sqlite');
    value.close();

    const corrupt = new DatabaseSync(file);
    try {
      switch (damage) {
        case 'open-pass-owner-and-binding-generation':
          corrupt
            .prepare('UPDATE import_passes SET owner_generation=? WHERE stream=? AND pass_id=?')
            .run('foreign-open-generation', streamY, passY.passId);
          corrupt
            .prepare('UPDATE claim_import_passes SET generation=? WHERE stream=? AND pass_id=?')
            .run('foreign-open-generation', streamY, passY.passId);
          break;
        case 'completed-pass-owner-generation':
          corrupt
            .prepare('UPDATE import_passes SET owner_generation=? WHERE stream=? AND pass_id=?')
            .run('foreign-completed-owner-generation', streamX, passX.passId);
          break;
        case 'completed-binding-generation':
          corrupt
            .prepare('UPDATE claim_import_passes SET generation=? WHERE stream=? AND pass_id=?')
            .run('foreign-completed-binding-generation', streamX, passX.passId);
          break;
        case 'completed-pass-owner-run':
          corrupt
            .prepare('UPDATE import_passes SET owner_run_id=? WHERE stream=? AND pass_id=?')
            .run('foreign-owner-run', streamX, passX.passId);
          break;
        case 'completed-receipt-binding':
          corrupt
            .prepare('UPDATE graph_page_receipts SET stream=?,pass_id=? WHERE run_id=? AND execution_id=? AND page_no=1')
            .run(streamY, passY.passId, claim.runId, executionX);
          break;
        case 'completed-terminal-flag':
          corrupt
            .prepare('UPDATE graph_page_receipts SET done=0 WHERE run_id=? AND execution_id=? AND page_no=1')
            .run(claim.runId, executionX);
          break;
      }
    } finally {
      corrupt.close();
    }

    const bytesBefore = fs.readFileSync(file);
    const rowsBefore = rawJournalState(file);
    const stateDb = new DatabaseSync(file);
    let versionBefore: number;
    let generationBefore: string;
    let cursorsBefore: unknown[];
    try {
      versionBefore = Number(stateDb.prepare('PRAGMA user_version').get()?.user_version);
      generationBefore = (stateDb.prepare("SELECT value FROM metadata WHERE key='generation'").get() as { value: string }).value;
      cursorsBefore = stateDb.prepare('SELECT stream,cursor,generation FROM streams ORDER BY stream').all();
    } finally {
      stateDb.close();
    }

    assert.throws(() => new SqliteBackgroundJournal(dir), /inconsistent|binding|receipt|completion/i, damage);
    assert.deepEqual(fs.readFileSync(file), bytesBefore, `${damage}: full SQLite bytes stay unchanged`);
    assert.equal(rawJournalState(file), rowsBefore, `${damage}: every stored table row stays unchanged`);
    const verify = new DatabaseSync(file);
    try {
      assert.equal(Number(verify.prepare('PRAGMA user_version').get()?.user_version), versionBefore);
      assert.equal(
        (verify.prepare("SELECT value FROM metadata WHERE key='generation'").get() as { value: string }).value,
        generationBefore,
      );
      assert.deepEqual(verify.prepare('SELECT stream,cursor,generation FROM streams ORDER BY stream').all(), cursorsBefore);
    } finally {
      verify.close();
    }
  }
});

test('opening a schema 5 duplicate execution binding fails closed without changing bytes or generation', () => {
  const { journal: value, claim } = claimedJournal();
  const streamA = JSON.stringify(['C:/synthetic/project', 'source', 'account', 'duplicate-a']);
  const streamB = JSON.stringify(['C:/synthetic/project', 'source', 'account', 'duplicate-b']);
  const passA = value.beginImport(claim, streamA);
  const passB = value.beginImport(claim, streamB);
  const db = (value as unknown as { db: DatabaseSync }).db;
  db.exec('DROP INDEX one_stream_per_graph_execution');
  const insert = db.prepare('INSERT INTO claim_import_passes(run_id,execution_id,stream,pass_id,generation) VALUES(?,?,?,?,?)');
  insert.run(claim.runId, 'execution-duplicate', streamA, passA.passId, claim.generation);
  insert.run(claim.runId, 'execution-duplicate', streamB, passB.passId, claim.generation);
  const dir = profileDir(value);
  const file = path.join(dir, 'background.sqlite');
  const generationBefore = (db.prepare("SELECT value FROM metadata WHERE key='generation'").get() as { value: string }).value;
  const cursorsBefore = db.prepare('SELECT stream,cursor,generation FROM streams ORDER BY stream').all();
  value.close();
  const bytesBefore = fs.readFileSync(file);

  assert.throws(() => new SqliteBackgroundJournal(dir), /duplicate graph execution/i);
  assert.deepEqual(fs.readFileSync(file), bytesBefore, 'failed unique-index migration preserves the full database file');
  const verify = new DatabaseSync(file);
  try {
    assert.equal(Number(verify.prepare('PRAGMA user_version').get()?.user_version), 5);
    assert.equal((verify.prepare("SELECT value FROM metadata WHERE key='generation'").get() as { value: string }).value, generationBefore);
    assert.deepEqual(verify.prepare('SELECT stream,cursor,generation FROM streams ORDER BY stream').all(), cursorsBefore);
    assert.equal(Number(verify.prepare('SELECT COUNT(*) AS count FROM claim_import_passes').get()?.count), 2);
  } finally {
    verify.close();
  }
});

test('opening a schema 5 corrupt pass reference fails closed without rewriting the profile', () => {
  const { journal: value, claim } = claimedJournal();
  const stream = JSON.stringify(['C:/synthetic/project', 'source', 'account', 'broken-reference']);
  value.pages.openPass(claim, 'execution-corrupt', stream);
  const dir = profileDir(value);
  const file = path.join(dir, 'background.sqlite');
  const beforeDb = (value as unknown as { db: DatabaseSync }).db;
  const generationBefore = (beforeDb.prepare("SELECT value FROM metadata WHERE key='generation'").get() as { value: string }).value;
  value.close();
  const edit = new DatabaseSync(file);
  try {
    edit.exec('PRAGMA foreign_keys=OFF');
    edit.prepare('UPDATE claim_import_passes SET pass_id=?').run('missing-pass');
  } finally {
    edit.close();
  }
  const bytesBefore = fs.readFileSync(file);

  assert.throws(() => new SqliteBackgroundJournal(dir), /foreign-key references/i);
  assert.deepEqual(fs.readFileSync(file), bytesBefore);
  const verify = new DatabaseSync(file);
  try {
    assert.equal(Number(verify.prepare('PRAGMA user_version').get()?.user_version), 5);
    assert.equal((verify.prepare("SELECT value FROM metadata WHERE key='generation'").get() as { value: string }).value, generationBefore);
    assert.equal((verify.prepare('SELECT cursor FROM streams WHERE stream=?').get(stream) as { cursor: string | null }).cursor, null);
  } finally {
    verify.close();
  }
});

test('opening a schema 4 receipt rebound to another valid pass fails closed without changing bytes', () => {
  const { journal: value, claim } = claimedJournal();
  const streamA = JSON.stringify(['C:/synthetic/project', 'source', 'account', 'receipt-a']);
  const streamB = JSON.stringify(['C:/synthetic/project', 'source', 'account', 'receipt-b']);
  const passA = value.pages.openPass(claim, 'execution-receipt', streamA);
  const passB = value.beginImport(claim, streamB);
  value.pages.commitPage(claim, 'execution-receipt', 1, streamA, passA.passId, null, {
    records: [],
    nextCursor: 'a1',
    done: false,
  });
  const dir = profileDir(value);
  const file = path.join(dir, 'background.sqlite');
  value.close();
  const edit = new DatabaseSync(file);
  try {
    edit
      .prepare('UPDATE graph_page_receipts SET stream=?,pass_id=? WHERE run_id=? AND execution_id=? AND page_no=1')
      .run(streamB, passB.passId, claim.runId, 'execution-receipt');
  } finally {
    edit.close();
  }
  const bytesBefore = fs.readFileSync(file);
  assert.throws(() => new SqliteBackgroundJournal(dir), /page receipt does not match its execution binding/i);
  assert.deepEqual(fs.readFileSync(file), bytesBefore);
});

test('an incompatible pre-existing schema 4 execution index is rejected without replacing it', () => {
  const { journal: value, claim } = claimedJournal();
  const stream = JSON.stringify(['C:/synthetic/project', 'source', 'account', 'bad-index']);
  value.pages.openPass(claim, 'execution-index', stream);
  const dir = profileDir(value);
  const file = path.join(dir, 'background.sqlite');
  const beforeDb = (value as unknown as { db: DatabaseSync }).db;
  const generationBefore = (beforeDb.prepare("SELECT value FROM metadata WHERE key='generation'").get() as { value: string }).value;
  value.close();
  const edit = new DatabaseSync(file);
  try {
    edit.exec('DROP INDEX one_stream_per_graph_execution');
    edit.exec('CREATE INDEX one_stream_per_graph_execution ON claim_import_passes(stream)');
  } finally {
    edit.close();
  }
  const bytesBefore = fs.readFileSync(file);

  assert.throws(() => new SqliteBackgroundJournal(dir), /one_stream_per_graph_execution.*incompatible/i);
  assert.deepEqual(fs.readFileSync(file), bytesBefore);
  const verify = new DatabaseSync(file);
  try {
    assert.equal(Number(verify.prepare('PRAGMA user_version').get()?.user_version), 5);
    assert.equal((verify.prepare("SELECT value FROM metadata WHERE key='generation'").get() as { value: string }).value, generationBefore);
    assert.deepEqual(
      (verify.prepare("PRAGMA index_info('one_stream_per_graph_execution')").all() as { name: string }[]).map((row) => row.name),
      ['stream'],
    );
  } finally {
    verify.close();
  }
});

test('a schema 5 profile missing an A/B journal table is rejected without recreating it or advancing generation', () => {
  const { journal: value, claim } = claimedJournal();
  const stream = JSON.stringify(['C:/synthetic/project', 'source', 'account', 'missing-schema-table']);
  value.pages.openPass(claim, 'execution-missing-table', stream);
  const dir = profileDir(value);
  const file = path.join(dir, 'background.sqlite');
  const beforeDb = (value as unknown as { db: DatabaseSync }).db;
  const generationBefore = (beforeDb.prepare("SELECT value FROM metadata WHERE key='generation'").get() as { value: string }).value;
  value.close();
  const edit = new DatabaseSync(file);
  try {
    edit.exec('DROP TABLE graph_page_receipts');
  } finally {
    edit.close();
  }
  const bytesBefore = fs.readFileSync(file);

  assert.throws(() => new SqliteBackgroundJournal(dir), /schema 5 background job queue tables are incomplete/i);
  assert.deepEqual(fs.readFileSync(file), bytesBefore);
  const verify = new DatabaseSync(file);
  try {
    assert.equal(Number(verify.prepare('PRAGMA user_version').get()?.user_version), 5);
    assert.equal((verify.prepare("SELECT value FROM metadata WHERE key='generation'").get() as { value: string }).value, generationBefore);
    assert.equal(
      Number(verify.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type='table' AND name='graph_page_receipts'").get()?.count),
      0,
    );
  } finally {
    verify.close();
  }
});

test('a schema 4 profile missing an import table is rejected instead of silently rebuilding it during migration', () => {
  const { journal: value, claim } = claimedJournal();
  const stream = JSON.stringify(['C:/synthetic/project', 'source', 'account', 'missing-schema-four-table']);
  value.pages.openPass(claim, 'execution-missing-v4-table', stream);
  const dir = profileDir(value);
  const file = path.join(dir, 'background.sqlite');
  const beforeDb = (value as unknown as { db: DatabaseSync }).db;
  beforeDb.exec('PRAGMA user_version=4');
  const generationBefore = (beforeDb.prepare("SELECT value FROM metadata WHERE key='generation'").get() as { value: string }).value;
  value.close();
  const edit = new DatabaseSync(file);
  try {
    edit.exec('DROP TABLE graph_page_receipts');
  } finally {
    edit.close();
  }
  const bytesBefore = fs.readFileSync(file);
  assert.throws(() => new SqliteBackgroundJournal(dir), /schema 4 background import tables are incomplete/i);
  assert.deepEqual(fs.readFileSync(file), bytesBefore);
  const verify = new DatabaseSync(file);
  try {
    assert.equal(Number(verify.prepare('PRAGMA user_version').get()?.user_version), 4);
    assert.equal((verify.prepare("SELECT value FROM metadata WHERE key='generation'").get() as { value: string }).value, generationBefore);
    assert.equal(
      Number(verify.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name='graph_page_receipts'").get()?.n),
      0,
    );
  } finally {
    verify.close();
  }
});

test('two SQLite connections observe busy, unique-after-commit, and successful-retry-after-rollback', () => {
  const runCase = (firstOutcome: 'commit' | 'rollback') => {
    const { journal: value, claim } = claimedJournal();
    const streamA = JSON.stringify(['C:/synthetic/project', 'source', 'account', `busy-a-${firstOutcome}`]);
    const streamB = JSON.stringify(['C:/synthetic/project', 'source', 'account', `busy-b-${firstOutcome}`]);
    const passA = value.beginImport(claim, streamA);
    const passB = value.beginImport(claim, streamB);
    const file = path.join(profileDir(value), 'background.sqlite');
    const first = new DatabaseSync(file);
    const second = new DatabaseSync(file);
    try {
      first.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=0');
      second.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=0');
      first.exec('BEGIN IMMEDIATE');
      first
        .prepare('INSERT INTO claim_import_passes(run_id,execution_id,stream,pass_id,generation) VALUES(?,?,?,?,?)')
        .run(claim.runId, 'execution-contended', streamA, passA.passId, claim.generation);
      assert.throws(
        () => second.exec('BEGIN IMMEDIATE'),
        (error: unknown) => {
          const sqliteError = error as Error & { errcode?: number };
          return sqliteError.errcode === 5 && /database is locked|busy/i.test(sqliteError.message);
        },
        'second connection sees SQLITE_BUSY (5)',
      );
      first.exec(firstOutcome === 'commit' ? 'COMMIT' : 'ROLLBACK');

      second.exec('BEGIN IMMEDIATE');
      const insert = second.prepare('INSERT INTO claim_import_passes(run_id,execution_id,stream,pass_id,generation) VALUES(?,?,?,?,?)');
      if (firstOutcome === 'commit') {
        assert.throws(
          () => insert.run(claim.runId, 'execution-contended', streamB, passB.passId, claim.generation),
          /UNIQUE constraint failed.*claim_import_passes\.run_id.*claim_import_passes\.execution_id/i,
        );
        second.exec('ROLLBACK');
      } else {
        insert.run(claim.runId, 'execution-contended', streamB, passB.passId, claim.generation);
        second.exec('COMMIT');
        assert.deepEqual(
          JSON.parse(
            JSON.stringify(
              second
                .prepare('SELECT run_id,execution_id,stream,pass_id,generation FROM claim_import_passes WHERE run_id=? AND execution_id=?')
                .get(claim.runId, 'execution-contended'),
            ),
          ),
          {
            run_id: claim.runId,
            execution_id: 'execution-contended',
            stream: streamB,
            pass_id: passB.passId,
            generation: claim.generation,
          },
        );
      }
    } finally {
      for (const connection of [first, second]) {
        try {
          connection.exec('ROLLBACK');
        } catch {
          // A completed transaction has nothing left to roll back.
        }
      }
      first.close();
      second.close();
      value.close();
    }
  };

  runCase('commit');
  runCase('rollback');
});

test('one MiB canonical WirePage boundary is shared by parser and direct commit, with no partial writes', () => {
  const exact = pageOfCanonicalSize(1024 * 1024);
  const over = { ...exact, records: [{ ...exact.records[0], value: `${exact.records[0].value as string}x` }] };
  const exactJson = JSON.stringify(exact);
  const overJson = JSON.stringify(over);
  assert.equal(Buffer.byteLength(exactJson, 'utf8'), 1024 * 1024);
  assert.equal(Buffer.byteLength(overJson, 'utf8'), 1024 * 1024 + 1);

  const direct = claimedJournal();
  const directStream = JSON.stringify(['C:/synthetic/project', 'source', 'account', 'direct-boundary']);
  const directPass = direct.journal.pages.openPass(direct.claim, 'execution-direct', directStream);
  const directReceipt = direct.journal.pages.commitPage(direct.claim, 'execution-direct', 1, directStream, directPass.passId, null, exact);
  assert.equal(directReceipt.recordCount, 1);
  assert.deepEqual(
    direct.journal.pages.commitPage(direct.claim, 'execution-direct', 1, directStream, directPass.passId, null, exact),
    directReceipt,
    'the exact-boundary direct page replays from the same receipt',
  );
  const directBefore = pageState(direct.journal, direct.claim, directStream, 'execution-direct');
  assert.throws(
    () => direct.journal.pages.commitPage(direct.claim, 'execution-direct', 2, directStream, directPass.passId, 'large-cursor', over),
    { code: 'PAGE_RESPONSE_TOO_LARGE' },
  );
  assert.equal(pageState(direct.journal, direct.claim, directStream, 'execution-direct'), directBefore);

  const parsed = claimedJournal();
  const parsedStream = JSON.stringify(['C:/synthetic/project', 'source', 'account', 'parsed-boundary']);
  const parsedPass = parsed.journal.pages.openPass(parsed.claim, 'execution-parsed', parsedStream);
  const parsedWire = parseWirePage(exactJson);
  const parsedReceipt = parsed.journal.pages.commitPage(
    parsed.claim,
    'execution-parsed',
    1,
    parsedStream,
    parsedPass.passId,
    null,
    parsedWire,
  );
  assert.equal(parsedReceipt.recordCount, 1);
  assert.deepEqual(
    parsed.journal.pages.commitPage(parsed.claim, 'execution-parsed', 1, parsedStream, parsedPass.passId, null, parsedWire),
    parsedReceipt,
    'the exact-boundary parsed page replays from the same receipt',
  );
  const parsedBefore = pageState(parsed.journal, parsed.claim, parsedStream, 'execution-parsed');
  assert.throws(() => parseWirePage(overJson), { code: 'PAGE_RESPONSE_TOO_LARGE' });
  assert.throws(() => parseWirePage(`${exactJson} `), { code: 'PAGE_RESPONSE_TOO_LARGE' }, 'raw UTF-8 limit includes whitespace');
  assert.equal(pageState(parsed.journal, parsed.claim, parsedStream, 'execution-parsed'), parsedBefore);
});
