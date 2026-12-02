import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { afterEach, test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { SqliteBackgroundJournal } from './background/store.js';
import { canonicalStreamKey } from './background/import.js';
import { dueSlot } from './background/schedule.js';

const dirs: string[] = [];
const journals: SqliteBackgroundJournal[] = [];
const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-background-'));
  dirs.push(dir);
  return dir;
}

function journal(dir = tempDir()): SqliteBackgroundJournal {
  const value = new SqliteBackgroundJournal(dir);
  journals.push(value);
  return value;
}

function schedule(id = 'id', firstDue = 60_000, periodMs = 60_000, timeZone = 'Europe/Moscow') {
  return { id, revision: 1, enabled: true, firstDue, periodMs, timeZone };
}

afterEach(() => {
  for (const item of journals.splice(0)) item.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

test('claims latest elapsed UTC slot, de-duplicates active work and retains one pending run', () => {
  const j = journal();
  j.addSchedule(schedule());
  const first = j.claim('id', 660_001, 'timer')!;
  assert.equal(first.slot, 660_000);
  assert.equal(j.claim('id', 600_000, 'timer'), null); // wall clock moved backward
  assert.equal(j.claim('id', 660_001, 'timer'), null);
  assert.equal(j.claim('id', 960_001, 'timer'), null);
  j.finish(first.runId, 'passed');
  assert.equal(j.claim('id', 960_001, 'timer')!.slot, 960_000);
});

test('one pending event still yields one fresh claim after the wall clock rolls back', () => {
  const j = journal();
  j.addSchedule(schedule());
  const active = j.claim('id', 60_000, 'timer')!;
  assert.equal(j.claim('id', 120_000, 'timer'), null);
  j.finish(active.runId, 'passed');
  assert.equal(j.claim('id', 90_000, 'timer')?.slot, 120_000);
});

test('manual claims create a UUID without moving the next scheduled UTC instant', () => {
  const j = journal();
  j.addSchedule(schedule());
  const manual = j.claim('id', 12_345, 'manual')!;
  assert.equal(manual.slot, 12_345);
  assert.notEqual(manual.runId, '');
  j.finish(manual.runId, 'passed');
  assert.equal(j.claim('id', 59_999, 'timer'), null);
  assert.equal(j.claim('id', 60_000, 'timer')!.slot, 60_000);
});

test('a manual claim absorbs an elapsed schedule slot and leaves the next instant in the future', () => {
  const j = journal();
  j.addSchedule(schedule());
  const claim = j.claim('id', 180_000, 'manual')!;
  assert.equal(claim.slot, 180_000);
  j.finish(claim.runId, 'passed');
  assert.equal(j.claim('id', 239_999, 'timer'), null);
  assert.equal(j.claim('id', 240_000, 'timer')!.slot, 240_000);
});

test('scheduling uses safe integer UTC arithmetic through DST and long catch-up gaps', () => {
  const beforeDst = Date.UTC(2026, 2, 8, 6, 30);
  const result = dueSlot(beforeDst, 60_000, Date.UTC(2026, 2, 8, 8, 15));
  assert.deepEqual(result, { slot: Date.UTC(2026, 2, 8, 8, 15), nextDue: Date.UTC(2026, 2, 8, 8, 16) });
  const yearGap = dueSlot(60_000, 60_000, 60_000 + 366 * 24 * 60 * 60_000);
  assert.equal(yearGap?.nextDue, 60_000 + 366 * 24 * 60 * 60_000 + 60_000);
  assert.equal(dueSlot(60_000, 60_000, 59_999), null);
  assert.throws(() => dueSlot(Number.MAX_SAFE_INTEGER, 60_000, Number.MAX_SAFE_INTEGER), /safe integer/);
  assert.throws(() => dueSlot(0, 60_000, Number.MAX_SAFE_INTEGER), /safe integer/);
});

test('disabling clears pending, lets active work finish and blocks new claims', () => {
  const j = journal();
  j.addSchedule(schedule());
  const active = j.claim('id', 60_000, 'timer')!;
  assert.equal(j.claim('id', 120_000, 'timer'), null);
  j.setEnabled('id', false);
  j.finish(active.runId, 'passed');
  assert.equal(j.claim('id', 180_000, 'timer'), null);
  j.setEnabled('id', true);
  assert.equal(j.claim('id', 90_000, 'timer'), null);
  assert.equal(j.claim('id', 120_000, 'timer')!.slot, 120_000);
});

test('editing a schedule retains its physical active claim until the old run finishes', () => {
  const j = journal();
  j.addSchedule(schedule());
  const active = j.claim('id', 60_000, 'timer')!;
  j.updateSchedule({ ...schedule(), revision: 2, firstDue: 120_000 });
  const key = canonicalStreamKey('p', 'source', 'account', 'stream');
  const pass = j.beginImport(active, key);
  assert.equal(j.page(active, key, pass.passId, null, { records: [], nextCursor: null, done: true }), 0);
  assert.equal(j.claim('id', 180_000, 'timer'), null);
  j.finish(active.runId, 'passed');
  assert.equal(j.claim('id', 180_000, 'timer')?.revision, 2);
});

test('a time zone edit preserves the next scheduled slot and does not replay a processed slot', () => {
  const j = journal();
  j.addSchedule(schedule('id', 60_000, 60_000, 'America/New_York'));
  const claim = j.claim('id', 120_001, 'timer')!;
  assert.equal(claim.slot, 120_000);
  j.finish(claim.runId, 'passed');

  j.updateSchedule({ ...schedule('id', 60_000, 60_000, 'UTC'), revision: 2 });
  assert.equal(j.claim('id', 120_001, 'timer'), null);
  assert.equal(j.claim('id', 180_000, 'timer')?.slot, 180_000);
});

test('a zone edit retains pending and one fresh claim survives a clock rollback', () => {
  const j = journal();
  j.addSchedule(schedule('id', 60_000, 60_000, 'America/New_York'));
  const active = j.claim('id', 60_000, 'timer')!;
  assert.equal(j.claim('id', 120_000, 'timer'), null);
  j.updateSchedule({ ...schedule('id', 60_000, 60_000, 'UTC'), revision: 2 });
  j.finish(active.runId, 'passed');
  assert.equal(j.claim('id', 90_000, 'timer')?.slot, 120_000);
});

test('disabling through schedule edit clears pending without resetting the unchanged grid', () => {
  const j = journal();
  j.addSchedule(schedule());
  const active = j.claim('id', 60_000, 'timer')!;
  assert.equal(j.claim('id', 120_000, 'timer'), null);
  j.updateSchedule({ ...schedule(), revision: 2, enabled: false });
  j.finish(active.runId, 'passed');
  assert.equal(j.claim('id', 180_000, 'timer'), null);

  j.updateSchedule({ ...schedule(), revision: 3, enabled: true });
  assert.equal(j.claim('id', 90_000, 'timer'), null);
  assert.equal(j.claim('id', 120_000, 'timer')?.slot, 120_000);
});

test('a changed interval starts strictly after the maximum previously issued slot', () => {
  const j = journal();
  j.addSchedule(schedule());
  const historical = j.claim('id', 120_000, 'manual')!;
  assert.equal(historical.slot, 120_000);
  j.finish(historical.runId, 'passed');

  j.updateSchedule({ ...schedule('id', 60_000, 120_000, 'UTC'), revision: 2 });
  assert.equal(j.claim('id', 179_999, 'timer'), null);
  assert.equal(j.claim('id', 180_000, 'timer')?.slot, 180_000);
});

test('moving the first due instant past a processed anchor cannot reissue that anchor', () => {
  const j = journal();
  j.addSchedule(schedule());
  const historical = j.claim('id', 120_000, 'manual')!;
  j.finish(historical.runId, 'passed');

  j.updateSchedule({ ...schedule('id', 120_000, 60_000, 'UTC'), revision: 2 });
  assert.equal(j.claim('id', 120_000, 'timer'), null);
  assert.equal(j.claim('id', 180_000, 'timer')?.slot, 180_000);
});

test('a new grid without any issued claims starts at its first due instant', () => {
  const j = journal();
  j.addSchedule(schedule());
  j.updateSchedule({ ...schedule('id', 120_000), revision: 2 });
  assert.equal(j.claim('id', 119_999, 'timer'), null);
  assert.equal(j.claim('id', 120_000, 'timer')?.slot, 120_000);
});

test('schedule edits and enable toggles preserve pause until a current explicit resume', () => {
  const j = journal();
  j.addSchedule(schedule());
  const claim = j.claim('id', 120_000, 'timer')!;
  j.finish(claim.runId, 'paused');

  j.updateSchedule({ ...schedule('id', 60_000, 120_000, 'UTC'), revision: 2 });
  assert.equal(j.claim('id', 180_000, 'timer'), null);
  assert.equal(j.claim('id', 180_000, 'manual'), null);
  assert.throws(() => j.resumeSchedule('id', 1), /cannot be resumed/);

  j.updateSchedule({ ...schedule('id', 60_000, 120_000, 'UTC'), revision: 3, enabled: false });
  j.setEnabled('id', false);
  assert.throws(() => j.resumeSchedule('id', 3), /cannot be resumed/);
  j.setEnabled('id', true);
  assert.equal(j.claim('id', 180_000, 'timer'), null);
  assert.throws(() => j.resumeSchedule('id', 2), /cannot be resumed/);
  j.resumeSchedule('id', 3);
  assert.equal(j.claim('id', 180_000, 'timer')?.slot, 180_000);
});

test('pages atomically persist records, canonical deduplication and final empty positions', () => {
  const j = journal();
  j.addSchedule(schedule());
  const claim = j.claim('id', 60_000, 'timer')!;
  const stream = canonicalStreamKey('project', 'source', 'account', 'feed');
  const pass = j.beginImport(claim, stream);
  assert.equal(stream, '["project","source","account","feed"]');
  assert.equal(
    j.page(claim, stream, pass.passId, null, {
      records: [{ id: 'a', version: '1', value: { z: 2, a: 1 } }],
      nextCursor: 'cursor-1',
      done: false,
    }),
    1,
  );
  assert.equal(
    j.page(claim, stream, pass.passId, null, {
      records: [{ id: 'a', version: '1', value: { a: 1, z: 2 } }],
      nextCursor: 'cursor-1',
      done: false,
    }),
    0,
  );
  assert.throws(
    () =>
      j.page(claim, stream, pass.passId, 'cursor-1', {
        records: [
          { id: 'new', version: '1', value: 7 },
          { id: 'a', version: '1', value: { a: 99 } },
        ],
        nextCursor: 'cursor-2',
        done: false,
      }),
    /Conflicting/,
  );
  assert.equal(
    j.page(claim, stream, pass.passId, 'cursor-1', {
      records: [{ id: 'new', version: '1', value: 7 }],
      nextCursor: null,
      done: true,
    }),
    1,
  );
  assert.equal(
    j.page(claim, stream, pass.passId, 'cursor-1', {
      records: [{ id: 'new', version: '1', value: 7 }],
      nextCursor: null,
      done: true,
    }),
    0,
  );
  assert.throws(
    () => j.page(claim, stream, pass.passId, 'stale-cursor', { records: [], nextCursor: 'bad', done: false }),
    /cursor changed|already complete/,
  );
  const followingPass = j.beginImport(claim, stream);
  assert.notEqual(followingPass.passId, pass.passId);
  assert.equal(followingPass.cursor, 'cursor-1');
  assert.equal(
    j.page(claim, stream, pass.passId, 'cursor-1', {
      records: [{ id: 'new', version: '1', value: 7 }],
      nextCursor: null,
      done: true,
    }),
    0,
  );
  assert.equal(j.page(claim, stream, followingPass.passId, 'cursor-1', { records: [], nextCursor: 'cursor-2', done: false }), 0);
});

test('an immediate final-page replay is idempotent and changed replay payload is rejected', () => {
  const j = journal();
  j.addSchedule(schedule());
  const claim = j.claim('id', 60_000, 'timer')!;
  const stream = canonicalStreamKey('p', 's', 'a', 'f');
  const pass = j.beginImport(claim, stream);
  const terminal = { records: [{ id: 'one', version: '1', value: { ok: true } }], nextCursor: null, done: true };
  assert.equal(j.page(claim, stream, pass.passId, null, terminal), 1);
  assert.equal(j.page(claim, stream, pass.passId, null, terminal), 0);
  assert.throws(
    () => j.page(claim, stream, pass.passId, null, { ...terminal, records: [{ id: 'one', version: '1', value: false }] }),
    /conflicts|match/i,
  );
  const emptyStream = canonicalStreamKey('p', 's', 'a', 'empty');
  const emptyPass = j.beginImport(claim, emptyStream);
  const emptyFinal = { records: [], nextCursor: null, done: true };
  assert.equal(j.page(claim, emptyStream, emptyPass.passId, null, emptyFinal), 0);
  assert.equal(j.page(claim, emptyStream, emptyPass.passId, null, emptyFinal), 0);
});

test('cursor loops are rejected without advancing the durable checkpoint', () => {
  const j = journal();
  j.addSchedule(schedule());
  const claim = j.claim('id', 60_000, 'timer')!;
  const stream = canonicalStreamKey('p', 's', 'a', 'f');
  const pass = j.beginImport(claim, stream);
  assert.throws(() => j.page(claim, stream, pass.passId, null, { records: [], nextCursor: null, done: false }), /next cursor/);
  assert.equal(j.page(claim, stream, pass.passId, null, { records: [], nextCursor: 'c1', done: false }), 0);
  assert.throws(() => j.page(claim, stream, pass.passId, 'c1', { records: [], nextCursor: 'c1', done: false }), /cursor loop/);
  assert.equal(j.page(claim, stream, pass.passId, 'c1', { records: [], nextCursor: 'c2', done: false }), 0);
  assert.throws(() => j.page(claim, stream, pass.passId, 'c2', { records: [], nextCursor: 'c1', done: false }), /cursor loop/);
});

test('a later scheduled import starts a fresh pass at the durable checkpoint', () => {
  const j = journal();
  j.addSchedule(schedule());
  const stream = canonicalStreamKey('p', 's', 'a', 'f');
  const firstClaim = j.claim('id', 60_000, 'timer')!;
  const firstPass = j.beginImport(firstClaim, stream);
  assert.equal(j.page(firstClaim, stream, firstPass.passId, null, { records: [], nextCursor: 'c1', done: false }), 0);
  assert.equal(j.page(firstClaim, stream, firstPass.passId, 'c1', { records: [], nextCursor: null, done: true }), 0);
  assert.equal(j.page(firstClaim, stream, firstPass.passId, 'c1', { records: [], nextCursor: null, done: true }), 0);
  j.finish(firstClaim.runId, 'passed');

  const nextClaim = j.claim('id', 120_000, 'timer')!;
  const nextPass = j.beginImport(nextClaim, stream);
  assert.notEqual(nextPass.passId, firstPass.passId);
  assert.equal(nextPass.cursor, 'c1');
  assert.throws(() => j.page(nextClaim, stream, firstPass.passId, 'c1', { records: [], nextCursor: null, done: true }), /does not belong/);
  assert.equal(j.page(nextClaim, stream, nextPass.passId, 'c1', { records: [], nextCursor: 'c2', done: false }), 0);
});

test('one claim owns a whole stream pass and another active schedule cannot join or write it', () => {
  const j = journal();
  j.addSchedule(schedule('first'));
  j.addSchedule(schedule('second'));
  const firstClaim = j.claim('first', 60_000, 'timer')!;
  const secondClaim = j.claim('second', 60_000, 'timer')!;
  const stream = canonicalStreamKey('p', 's', 'a', 'f');
  const firstPass = j.beginImport(firstClaim, stream);
  assert.equal(j.beginImport(firstClaim, stream).passId, firstPass.passId);
  assert.equal(j.page(firstClaim, stream, firstPass.passId, null, { records: [], nextCursor: 'c1', done: false }), 0);

  assert.throws(() => j.beginImport(secondClaim, stream), /busy|recovery/i);
  assert.throws(
    () =>
      j.page(secondClaim, stream, firstPass.passId, 'c1', {
        records: [{ id: 'foreign', version: '1', value: true }],
        nextCursor: 'c2',
        done: false,
      }),
    /does not belong/,
  );
  assert.equal(j.page(firstClaim, stream, firstPass.passId, 'c1', { records: [], nextCursor: null, done: true }), 0);
});

test('a new generation cannot silently adopt a legacy unresolved import pass', () => {
  const dir = tempDir();
  const legacyDb = new DatabaseSync(path.join(dir, 'background.sqlite'));
  const stream = canonicalStreamKey('p', 's', 'a', 'f');
  legacyDb.exec(`
    CREATE TABLE streams (stream TEXT PRIMARY KEY, cursor TEXT, done INTEGER NOT NULL DEFAULT 0, generation TEXT NOT NULL);
    CREATE TABLE import_passes (stream TEXT NOT NULL REFERENCES streams(stream), pass_id TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(stream,pass_id));
    CREATE TABLE current_imports (stream TEXT PRIMARY KEY REFERENCES streams(stream), pass_id TEXT NOT NULL,
      FOREIGN KEY(stream,pass_id) REFERENCES import_passes(stream,pass_id));
  `);
  legacyDb.prepare('INSERT INTO streams(stream,cursor,done,generation) VALUES(?,?,0,?)').run(stream, 'c1', 'old-generation');
  legacyDb.prepare('INSERT INTO import_passes(stream,pass_id,done) VALUES(?,?,0)').run(stream, 'legacy-pass');
  legacyDb.prepare('INSERT INTO current_imports(stream,pass_id) VALUES(?,?)').run(stream, 'legacy-pass');
  legacyDb.exec('PRAGMA user_version=1');
  legacyDb.close();

  const j = journal(dir);
  j.addSchedule(schedule('new-schedule'));
  const freshClaim = j.claim('new-schedule', 60_000, 'timer')!;
  assert.throws(() => j.beginImport(freshClaim, stream), /busy|recovery/i);
  assert.throws(() => j.page(freshClaim, stream, 'legacy-pass', 'c1', { records: [], nextCursor: 'c2', done: false }), /does not belong/);
});

test('a fresh claim from another schedule cannot resume an unresolved pass owned by the prior generation', () => {
  const dir = tempDir();
  const oldJournal = journal(dir);
  oldJournal.addSchedule(schedule('original'));
  oldJournal.addSchedule(schedule('independent'));
  const oldClaim = oldJournal.claim('original', 60_000, 'timer')!;
  const stream = canonicalStreamKey('p', 's', 'a', 'f');
  const oldPass = oldJournal.beginImport(oldClaim, stream);
  assert.equal(oldJournal.page(oldClaim, stream, oldPass.passId, null, { records: [], nextCursor: 'c1', done: false }), 0);
  oldJournal.close();
  journals.splice(journals.indexOf(oldJournal), 1);

  const recovered = journal(dir);
  const freshClaim = recovered.claim('independent', 60_000, 'timer')!;
  assert.throws(() => recovered.beginImport(freshClaim, stream), /busy|recovery/i);
  assert.throws(
    () => recovered.page(freshClaim, stream, oldPass.passId, 'c1', { records: [], nextCursor: 'c2', done: false }),
    /does not belong/,
  );
  assert.throws(() => recovered.finish(oldClaim.runId, 'passed'), /current generation/);
});

test('a claim from an earlier owner generation cannot write after recovery', () => {
  const dir = tempDir();
  const oldJournal = journal(dir);
  oldJournal.addSchedule(schedule());
  const oldClaim = oldJournal.claim('id', 60_000, 'timer')!;
  oldJournal.close();
  journals.splice(journals.indexOf(oldJournal), 1);
  const recovered = journal(dir);
  assert.throws(
    () =>
      recovered.page(oldClaim, canonicalStreamKey('p', 's', 'a', 'f'), 'stale-pass', null, {
        records: [],
        nextCursor: null,
        done: true,
      }),
    /Stale/,
  );
  assert.throws(() => recovered.finish(oldClaim.runId, 'passed'), /current generation/);
  assert.equal(recovered.claim('id', 120_000, 'timer'), null);
});

async function waitLine(child: ChildProcessWithoutNullStreams): Promise<string> {
  let value = '';
  for await (const chunk of child.stdout) {
    value += chunk.toString();
    if (value.includes('\n')) return value.trim();
  }
  return value.trim();
}

function ownerChild(dir: string): ChildProcessWithoutNullStreams {
  const script = `import { SqliteBackgroundJournal } from './core/src/background/store.ts';\ntry { const j = new SqliteBackgroundJournal(process.argv[1], 100); console.log('owner-ready'); process.stdin.once('data', () => { j.close(); process.exit(0); }); } catch { console.log('owner-denied'); process.exit(2); }`;
  return spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', script, dir], {
    cwd: repositoryRoot,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

test('owner lock excludes a second process and OS recovery releases it after process death', async () => {
  const dir = tempDir();
  const owner = ownerChild(dir);
  assert.equal(await waitLine(owner), 'owner-ready');
  const contender = ownerChild(dir);
  assert.equal(await waitLine(contender), 'owner-denied');
  await once(contender, 'exit');
  owner.kill();
  await once(owner, 'exit');
  const recovered = ownerChild(dir);
  assert.equal(await waitLine(recovered), 'owner-ready');
  recovered.stdin.end('close');
  await once(recovered, 'exit');
});
