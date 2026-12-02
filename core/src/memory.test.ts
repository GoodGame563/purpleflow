import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { createMemoryRegistry, matches, type Ref } from './services/memory.js';

const ref = (source: string, id: string, text = id, version = 1): Ref => ({
  source,
  kind: 'entry',
  id,
  version,
  hash: createHash('sha256').update(text).digest('hex'),
});

function tempDir(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-memory-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('переписка и память разделены', () => {
  const r = ref('B', 'x');
  assert.equal(matches({ mode: 'saved' }, { ...r, kind: 'message' }), false);
  assert.equal(matches({ mode: 'transcript' }, r), false);
  assert.equal(matches({ mode: 'selected', refs: [r] }, { ...r, version: 2 }), false);
  assert.equal(matches({ mode: 'selected', refs: [r] }, r), true);
});

test('доступ направлен, закрыт по умолчанию и точный выбранный ref', (t) => {
  const dir = tempDir(t);
  const registry = createMemoryRegistry({ dataDir: dir });
  t.after(() => registry.close());
  const b = registry.openLease('B', 'attempt-b');
  const bRef = registry.appendOwn(b, 1, 'marker B');
  const a = registry.openLease('A', 'attempt-a');
  assert.deepEqual(registry.select(a, 'marker').items, []);
  registry.setGrant(registry.revision, 'A', 'B', { mode: 'selected', refs: [bRef] });
  const aGranted = registry.openLease('A', 'attempt-a-granted');
  assert.deepEqual(
    registry.select(aGranted, 'marker').items.map((item) => item.ref),
    [bRef],
  );
  const a2 = registry.openLease('A', 'attempt-a2');
  assert.deepEqual(registry.select(a2, 'missing').items, []);
  assert.equal(registry.appendOwn(aGranted, 2, 'A only').source, 'A');
  assert.deepEqual(registry.select(registry.openLease('B', 'attempt-b-read'), 'A only').items, []);
});

test('производная скрывается без прав на её зависимость и циклы закрыты', (t) => {
  const dir = tempDir(t);
  const registry = createMemoryRegistry({ dataDir: dir });
  t.after(() => registry.close());
  const c = registry.openLease('C', 'c1');
  const cRef = registry.appendOwn(c, 1, 'secret C');
  registry.setGrant(registry.revision, 'B', 'C', { mode: 'saved' });
  const b = registry.openLease('B', 'b1');
  registry.select(b, 'secret C');
  const bRef = registry.appendOwn(b, 1, 'derived B secret C', { requires: [cRef] });
  registry.setGrant(registry.revision, 'A', 'B', { mode: 'saved' });
  const aGranted = registry.openLease('A', 'a2');
  assert.deepEqual(registry.select(aGranted, 'derived').items, []);
  registry.setGrant(registry.revision, 'A', 'C', { mode: 'saved' });
  const aWithC = registry.openLease('A', 'a3');
  assert.equal(registry.select(aWithC, 'derived').items[0]?.ref.id, bRef.id);
  registry.setGrant(registry.revision, 'A', 'C', { mode: 'selected', refs: [ref('C', 'other')] });
  const aWrongSelected = registry.openLease('A', 'a4');
  assert.deepEqual(registry.select(aWrongSelected, 'derived').items, []);
});

test('зависимость от своей записи не требует раскрывать прежнюю версию читателю', (t) => {
  const dir = tempDir(t);
  const registry = createMemoryRegistry({ dataDir: dir });
  t.after(() => registry.close());
  const b = registry.openLease('B', 'b1');
  const original = registry.appendOwn(b, 1, 'private source lesson');
  registry.select(b, 'private source');
  const derived = registry.appendOwn(b, 2, 'derived but privately sourced', { requires: [original] });
  registry.setGrant(registry.revision, 'A', 'B', { mode: 'saved' });
  const visible = registry.select(registry.openLease('A', 'a1'), 'derived');
  assert.equal(visible.items[0]?.ref.id, derived.id);
  assert.ok(visible.items[0]?.origin.some((ref) => ref.id === original.id));
  assert.deepEqual(visible.items[0]?.requires, []);
});

test('принять предложение может только владелец источника и только для ожидаемой версии', (t) => {
  const dir = tempDir(t);
  const registry = createMemoryRegistry({ dataDir: dir });
  t.after(() => registry.close());
  const b = registry.openLease('B', 'b1');
  const bRef = registry.appendOwn(b, 1, 'original');
  registry.setGrant(registry.revision, 'A', 'B', { mode: 'selected', refs: [bRef] });
  const author = registry.openLease('A', 'a2');
  registry.select(author, 'original');
  const proposal = registry.propose(author, bRef, 'corrected');
  assert.throws(() => registry.decideProposal(author, proposal, true), /owner/i);
  const owner = registry.openLease('B', 'b2');
  registry.decideProposal(owner, proposal, true);
  assert.equal(registry.select(owner, 'corrected').items[0]?.ref.version, 2);
  assert.equal(registry.select(author, 'original').items[0]?.ref.version, 1);
  assert.deepEqual(registry.select(author, 'corrected').items, []);
  const updatedRef = registry.select(owner, 'corrected').items[0].ref;
  registry.setGrant(registry.revision, 'A', 'B', { mode: 'selected', refs: [bRef, updatedRef] });
  const bothVersions = registry.select(registry.openLease('A', 'a3'), '');
  assert.deepEqual(
    bothVersions.items.map((item) => item.ref.version),
    [1, 2],
  );
  assert.throws(() => registry.decideProposal(owner, proposal, true), /pending/i);
});

test('ревизия транзакции конфликтует, рестарт сохраняет данные, пропажа/порча блокируют', (t) => {
  const dir = tempDir(t);
  const registry = createMemoryRegistry({ dataDir: dir });
  const lease = registry.openLease('A', 'a1');
  registry.appendOwn(lease, 1, 'persist me');
  const rev = registry.revision;
  assert.equal(registry.setGrant(rev, 'A', 'B', { mode: 'deny' }), rev + 1);
  assert.throws(() => registry.setGrant(rev, 'A', 'B', null), /revision/i);
  registry.close();
  const restarted = createMemoryRegistry({ dataDir: dir });
  assert.equal(restarted.select(restarted.openLease('A', 'a2'), 'persist').items.length, 1);
  restarted.close();
  fs.rmSync(path.join(dir, 'memory', 'v1.json'));
  assert.throws(() => createMemoryRegistry({ dataDir: dir }), /missing|initialized/i);
});

test('ошибка фиксации не публикует новую ревизию в памяти', (t) => {
  const dir = tempDir(t);
  const registry = createMemoryRegistry({ dataDir: dir });
  const before = registry.revision;
  const originalRename = fs.renameSync;
  t.after(() => {
    fs.renameSync = originalRename;
    registry.close();
  });
  fs.renameSync = (() => {
    throw new Error('injected rename failure');
  }) as typeof fs.renameSync;
  assert.throws(() => registry.setGrant(before, 'A', 'B', { mode: 'saved' }), /injected/);
  assert.equal(registry.revision, before);
});

test('переписка выдаётся только в режиме transcript, выбранная память не раскрывает её', (t) => {
  const dir = tempDir(t);
  let transcriptReads = 0;
  const registry = createMemoryRegistry({
    dataDir: dir,
    readTranscript: (source) => {
      transcriptReads++;
      assert.equal(source, 'B');
      return [{ id: 'm1', text: 'message marker' }];
    },
  });
  t.after(() => registry.close());
  registry.setGrant(0, 'A', 'B', { mode: 'selected', refs: [] });
  const selected = registry.openLease('A', 'selected-chat');
  assert.deepEqual(registry.select(selected, 'message').items, []);
  assert.equal(transcriptReads, 0);
  registry.setGrant(registry.revision, 'A', 'B', { mode: 'transcript' });
  const transcript = registry.openLease('A', 'transcript-chat');
  assert.deepEqual(
    registry.select(transcript, 'message').items.map((item) => item.ref.kind),
    ['message'],
  );
  assert.equal(transcriptReads, 1);
});

test('курсор привязан к запросу и ревизии, второй писатель не допускается', (t) => {
  const dir = tempDir(t);
  const registry = createMemoryRegistry({ dataDir: dir, pageSize: 1 });
  t.after(() => registry.close());
  const lease = registry.openLease('A', 'a1');
  registry.appendOwn(lease, 1, 'one');
  registry.appendOwn(lease, 2, 'two');
  const first = registry.select(lease, '');
  assert.ok(first.next);
  assert.throws(() => registry.select(lease, 'other', first.next), /cursor/i);
  assert.throws(() => createMemoryRegistry({ dataDir: dir }), /active writer/i);
  registry.appendOwn(lease, 3, 'three');
  assert.throws(() => registry.select(lease, '', first.next), /cursor/i);
});

test('битая схема и повреждённый текст блокируют загрузку', (t) => {
  const dir = tempDir(t);
  const registry = createMemoryRegistry({ dataDir: dir });
  const lease = registry.openLease('A', 'a1');
  registry.appendOwn(lease, 1, 'known text');
  registry.close();
  const file = path.join(dir, 'memory', 'v1.json');
  const stored = JSON.parse(fs.readFileSync(file, 'utf8')) as { entries: Array<{ text: string }> };
  stored.entries[0].text = 'tampered';
  fs.writeFileSync(file, JSON.stringify(stored));
  assert.throws(() => createMemoryRegistry({ dataDir: dir }), /corrupt/i);
});

test('циклическая зависимость не попадает в выдачу', (t) => {
  const dir = tempDir(t);
  const registry = createMemoryRegistry({ dataDir: dir });
  const lease = registry.openLease('A', 'a1');
  const own = registry.appendOwn(lease, 1, 'cycle marker');
  registry.close();
  const file = path.join(dir, 'memory', 'v1.json');
  const stored = JSON.parse(fs.readFileSync(file, 'utf8')) as { entries: Array<{ requires: Ref[] }> };
  stored.entries[0].requires = [own];
  fs.writeFileSync(file, JSON.stringify(stored));
  const restored = createMemoryRegistry({ dataDir: dir });
  t.after(() => restored.close());
  assert.deepEqual(restored.select(restored.openLease('A', 'a2'), 'cycle').items, []);
});

test('запись с удалённой зависимостью не раскрывается', (t) => {
  const dir = tempDir(t);
  const registry = createMemoryRegistry({ dataDir: dir });
  const lease = registry.openLease('A', 'a1');
  registry.appendOwn(lease, 1, 'depends on removed data');
  registry.close();
  const file = path.join(dir, 'memory', 'v1.json');
  const stored = JSON.parse(fs.readFileSync(file, 'utf8')) as { entries: Array<{ requires: Ref[] }> };
  stored.entries[0].requires = [ref('C', 'removed')];
  fs.writeFileSync(file, JSON.stringify(stored));
  const restored = createMemoryRegistry({ dataDir: dir });
  t.after(() => restored.close());
  assert.deepEqual(restored.select(restored.openLease('A', 'a2'), 'removed data').items, []);
});

test('полная переписка сохраняет исходный порядок сообщений', (t) => {
  const dir = tempDir(t);
  const registry = createMemoryRegistry({
    dataDir: dir,
    readTranscript: () => [
      { id: 'z-first', text: 'line 1' },
      { id: 'a-second', text: 'line 2' },
    ],
  });
  t.after(() => registry.close());
  registry.setGrant(0, 'A', 'B', { mode: 'transcript' });
  const lease = registry.openLease('A', 'a1');
  assert.deepEqual(
    registry.select(lease, '').items.map((item) => item.text),
    ['line 1', 'line 2'],
  );
});
