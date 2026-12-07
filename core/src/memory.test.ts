import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { test, type TestContext } from 'node:test';
import type { MemoryLabels } from './model/memory.js';
import { createMemoryRegistry, matches, type Ref } from './services/memory.js';

const registries = new Map<string, Set<ReturnType<typeof createMemoryRegistry>>>();

const ref = (source: string, id: string, text = id, version = 1): Ref => ({
  source,
  kind: 'entry',
  id,
  version,
  hash: createHash('sha256').update(text).digest('hex'),
});

function tempDir(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-memory-'));
  t.after(() => {
    for (const registry of registries.get(dir) ?? []) registry.close();
    registries.delete(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function trackedRegistry(options: Parameters<typeof createMemoryRegistry>[0]): ReturnType<typeof createMemoryRegistry> {
  const registry = createMemoryRegistry(options);
  const current = registries.get(options.dataDir) ?? new Set<ReturnType<typeof createMemoryRegistry>>();
  current.add(registry);
  registries.set(options.dataDir, current);
  return registry;
}

function transcriptDerivedLessonFixture(t: TestContext) {
  const dir = tempDir(t);
  const messageText = 'C synthetic support';
  const sourceMessage: Ref = {
    source: 'C',
    kind: 'message',
    id: 'm1',
    version: 1,
    hash: createHash('sha256').update(messageText).digest('hex'),
  };
  let onTranscriptRead: (() => void) | undefined;
  const registry = trackedRegistry({
    dataDir: dir,
    readTranscript: (source) => {
      assert.equal(source, 'C');
      onTranscriptRead?.();
      return [{ id: 'm1', text: messageText, origin: [], requires: [] }];
    },
  });
  registry.setGrant(registry.revision, 'B', 'C', { mode: 'transcript' });
  const b = registry.openLease('B', 'b1');
  assert.equal(registry.select(b, messageText).items[0]?.ref.hash, sourceMessage.hash);
  const target = registry.appendOwn(b, 1, 'derived B lesson', { requires: [sourceMessage] });
  registry.setGrant(registry.revision, 'A', 'B', { mode: 'saved' });
  registry.setGrant(registry.revision, 'A', 'C', { mode: 'transcript' });
  const author = registry.openLease('A', 'a1');
  assert.equal(registry.select(author, 'derived B lesson').items[0]?.ref.id, target.id);
  const owner = registry.openLease('B', 'b2');
  return {
    dir,
    registry,
    author,
    owner,
    target,
    setTranscriptReadHook(hook: () => void) {
      onTranscriptRead = hook;
    },
  };
}

function leaseReentryFixture(t: TestContext) {
  const dir = tempDir(t);
  const callbackHook: { current?: (source: string) => void } = {};
  const registry = trackedRegistry({
    dataDir: dir,
    readTranscript: (source) => {
      const hook = callbackHook.current;
      callbackHook.current = undefined;
      hook?.(source);
      if (source !== 'C') return [];
      return [
        { id: 'required', text: 'C required', origin: [], requires: [] },
        { id: 'extra', text: 'C marker', origin: [], requires: [] },
      ];
    },
  });
  registry.setGrant(registry.revision, 'B', 'C', { mode: 'transcript' });
  const bSeed = registry.openLease('B', 'b-seed');
  assert.equal(registry.select(bSeed, 'C required').items.length, 1);
  const target = registry.appendOwn(bSeed, 0, 'B target');
  registry.setGrant(registry.revision, 'A', 'B', { mode: 'saved' });
  registry.setGrant(registry.revision, 'A', 'C', { mode: 'transcript' });
  const author = registry.openLease('A', 'a-author');
  const owner = registry.openLease('B', 'b-owner');
  return {
    dir,
    registry,
    target,
    author,
    owner,
    setReadHook(hook: (source: string) => void) {
      callbackHook.current = hook;
    },
  };
}

function waitLine(child: ChildProcess): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = '';
    let stderr = '';
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      child.stdout?.off('data', onData);
      resolve(buffer.slice(0, newline).trim());
    };
    child.stderr?.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.stdout?.on('data', onData);
    child.once('error', reject);
    child.once('close', (code) => reject(new Error(`Lock child exited before status: ${code}; stdout: ${buffer}; stderr: ${stderr}`)));
  });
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
  const registry = trackedRegistry({ dataDir: dir });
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
  const registry = trackedRegistry({ dataDir: dir });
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
  const registry = trackedRegistry({ dataDir: dir });
  t.after(() => registry.close());
  const b = registry.openLease('B', 'b1');
  const original = registry.appendOwn(b, 1, 'private source lesson');
  registry.select(b, 'private source');
  const derived = registry.appendOwn(b, 2, 'derived but privately sourced', { requires: [original] });
  registry.setGrant(registry.revision, 'A', 'B', { mode: 'saved' });
  const visible = registry.select(registry.openLease('A', 'a1'), 'derived');
  assert.equal(visible.items[0]?.ref.id, derived.id);
  assert.ok(visible.items[0]?.origin.some((ref) => ref.kind !== 'external' && ref.id === original.id));
  assert.deepEqual(visible.items[0]?.requires, []);
});

test('принять предложение может только владелец источника и только для ожидаемой версии', (t) => {
  const dir = tempDir(t);
  const registry = trackedRegistry({ dataDir: dir });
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

test('propose не сохраняет предложение, если transcript callback отзывает lease автора', (t) => {
  const { dir, registry, author, target, setTranscriptReadHook } = transcriptDerivedLessonFixture(t);
  const revision = registry.revision;
  setTranscriptReadHook(() => registry.setGrant(registry.revision, 'A', 'B', { mode: 'deny' }));
  assert.throws(() => registry.propose(author, target, 'stale proposal'), /lease|stale|revision|access/i);
  assert.equal(registry.revision, revision + 1);
  const state = JSON.parse(fs.readFileSync(path.join(dir, 'memory', 'v1.json'), 'utf8')) as {
    entries: Array<{ ref: Ref }>;
    proposals: Array<{ target: Ref }>;
  };
  assert.equal(state.proposals.length, 0);
  assert.equal(state.entries.filter((entry) => entry.ref.source === 'B' && entry.ref.id === target.id).length, 1);
});

test('decideProposal не создаёт v2, если transcript callback отзывает доступ автора', (t) => {
  const { dir, registry, author, owner, target, setTranscriptReadHook } = transcriptDerivedLessonFixture(t);
  const proposal = registry.propose(author, target, 'accepted only while authorized');
  const revision = registry.revision;
  setTranscriptReadHook(() => registry.setGrant(registry.revision, 'A', 'B', { mode: 'deny' }));
  assert.throws(() => registry.decideProposal(owner, proposal, true), /lease|stale|revision|access/i);
  assert.equal(registry.revision, revision + 1);
  const state = JSON.parse(fs.readFileSync(path.join(dir, 'memory', 'v1.json'), 'utf8')) as {
    entries: Array<{ ref: Ref }>;
    proposals: Array<{ id: string; status: string }>;
  };
  assert.equal(state.entries.filter((entry) => entry.ref.source === 'B' && entry.ref.id === target.id).length, 1);
  assert.equal(state.proposals.find((candidate) => candidate.id === proposal)?.status, 'pending');
});

test('callback-backed proposal owner flow succeeds when grants remain current', (t) => {
  const { registry, author, owner, target, setTranscriptReadHook } = transcriptDerivedLessonFixture(t);
  setTranscriptReadHook(() => {});
  const proposal = registry.propose(author, target, 'accepted with current ACL');
  registry.decideProposal(owner, proposal, true);
  assert.equal(registry.select(owner, 'accepted with current ACL').items[0]?.ref.version, 2);
});

test('ревизия транзакции конфликтует, рестарт сохраняет данные, пропажа/порча блокируют', (t) => {
  const dir = tempDir(t);
  const registry = trackedRegistry({ dataDir: dir });
  const lease = registry.openLease('A', 'a1');
  registry.appendOwn(lease, 1, 'persist me');
  const rev = registry.revision;
  assert.equal(registry.setGrant(rev, 'A', 'B', { mode: 'deny' }), rev + 1);
  assert.throws(() => registry.setGrant(rev, 'A', 'B', null), /revision/i);
  registry.close();
  const restarted = trackedRegistry({ dataDir: dir });
  assert.equal(restarted.select(restarted.openLease('A', 'a2'), 'persist').items.length, 1);
  restarted.close();
  fs.rmSync(path.join(dir, 'memory', 'v1.json'));
  assert.throws(() => createMemoryRegistry({ dataDir: dir }), /missing|initialized/i);
});

test('ошибка фиксации не публикует новую ревизию в памяти', (t) => {
  const dir = tempDir(t);
  const registry = trackedRegistry({ dataDir: dir });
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

test('ошибка setGrant не отзывает lease до durable commit', (t) => {
  const dir = tempDir(t);
  const registry = trackedRegistry({ dataDir: dir });
  const lease = registry.openLease('A', 'a1');
  registry.appendOwn(lease, 1, 'own canary');
  const revision = registry.revision;
  const originalRename = fs.renameSync;
  fs.renameSync = (() => {
    throw new Error('injected grant rename failure');
  }) as typeof fs.renameSync;
  try {
    assert.throws(() => registry.setGrant(revision, 'A', 'B', { mode: 'deny' }), /injected grant rename failure/);
  } finally {
    fs.renameSync = originalRename;
  }
  assert.equal(registry.revision, revision);
  assert.equal(registry.select(lease, 'own canary').items.length, 1);
  t.after(() => registry.close());
});

test('proposal ID remains valid for bytes that encode a leading underscore', (t) => {
  const dir = tempDir(t);
  const registry = trackedRegistry({ dataDir: dir });
  t.after(() => registry.close());
  const b = registry.openLease('B', 'b1');
  const target = registry.appendOwn(b, 1, 'target');
  registry.setGrant(registry.revision, 'A', 'B', { mode: 'saved' });
  const a = registry.openLease('A', 'a1');
  registry.select(a, 'target');
  const originalRandomBytes = crypto.randomBytes;
  crypto.randomBytes = ((size: number, ...args: unknown[]) => {
    if (size === 18 && args.length === 0) {
      const bytes = Buffer.alloc(18, 1);
      bytes[0] = 0xff;
      return bytes;
    }
    return Reflect.apply(originalRandomBytes, crypto, [size]) as Buffer;
  }) as typeof crypto.randomBytes;
  syncBuiltinESMExports();
  try {
    assert.doesNotThrow(() => registry.propose(a, target, 'corrected'));
  } finally {
    crypto.randomBytes = originalRandomBytes;
    syncBuiltinESMExports();
  }
});

test('select отклоняет lease, отозванный внутри transcript callback', (t) => {
  const dir = tempDir(t);
  let changed = false;
  const registry = trackedRegistry({
    dataDir: dir,
    readTranscript: () => {
      if (!changed) {
        changed = true;
        registry.setGrant(registry.revision, 'A', 'C', { mode: 'deny' });
      }
      return [{ id: 'm1', text: 'synthetic protected transcript', origin: [], requires: [] }];
    },
  });
  t.after(() => registry.close());
  registry.setGrant(registry.revision, 'A', 'B', { mode: 'transcript' });
  const lease = registry.openLease('A', 'a1');
  assert.throws(() => registry.select(lease, ''), /lease|stale/i);
});

test('transcript сохраняет requires и скрывает сообщение при недоступном C', (t) => {
  const dir = tempDir(t);
  const cRef = ref('C', 'missing', 'C');
  const registry = trackedRegistry({
    dataDir: dir,
    readTranscript: () => [
      {
        id: 'm1',
        text: 'synthetic C-derived transcript',
        origin: [cRef],
        requires: [cRef],
      },
    ],
  });
  t.after(() => registry.close());
  registry.setGrant(registry.revision, 'A', 'B', { mode: 'transcript' });
  assert.deepEqual(registry.select(registry.openLease('A', 'a1'), 'synthetic C-derived').items, []);
});

test('transcript выдаёт производную после проверки доступной зависимости и сохраняет provenance', (t) => {
  const dir = tempDir(t);
  const cRef = ref('C', 'lesson:c1:1', 'source C marker');
  const registry = trackedRegistry({
    dataDir: dir,
    readTranscript: () => [
      {
        id: 'm1',
        text: 'synthetic C-derived transcript',
        origin: [cRef],
        requires: [cRef],
      },
    ],
  });
  const c = registry.openLease('C', 'c1');
  assert.deepEqual(registry.appendOwn(c, 1, 'source C marker'), cRef);
  registry.setGrant(registry.revision, 'A', 'B', { mode: 'transcript' });
  registry.setGrant(registry.revision, 'A', 'C', { mode: 'selected', refs: [cRef] });
  const item = registry.select(registry.openLease('A', 'a1'), 'synthetic C-derived').items[0];
  assert.equal(item?.text, 'synthetic C-derived transcript');
  assert.deepEqual(item?.origin, [cRef]);
  assert.deepEqual(item?.requires, [cRef]);
});

test('appendOwn сохраняет transcript lineage и скрывает урок после отзыва зависимости', (t) => {
  const dir = tempDir(t);
  const cRef = ref('C', 'lesson:c1:1', 'source C marker');
  const registry = trackedRegistry({
    dataDir: dir,
    readTranscript: () => [
      {
        id: 'm1',
        text: 'synthetic B message derived from C',
        origin: [cRef],
        requires: [cRef],
      },
    ],
  });
  const c = registry.openLease('C', 'c1');
  assert.deepEqual(registry.appendOwn(c, 1, 'source C marker'), cRef);
  registry.setGrant(registry.revision, 'A', 'B', { mode: 'transcript' });
  registry.setGrant(registry.revision, 'A', 'C', { mode: 'selected', refs: [cRef] });

  const a = registry.openLease('A', 'a1');
  const message = registry.select(a, 'synthetic B message').items[0];
  assert.deepEqual(message?.origin, [cRef]);
  assert.deepEqual(message?.requires, [cRef]);
  registry.appendOwn(a, 1, 'derived A lesson');
  const derived = registry.select(a, 'derived A lesson').items[0];
  assert.ok(derived?.origin.some((source) => source.source === 'C'));
  assert.ok(derived?.requires.some((source) => source.source === 'C'));

  registry.setGrant(registry.revision, 'A', 'C', { mode: 'deny' });
  const afterRevocation = registry.openLease('A', 'a2');
  assert.deepEqual(registry.select(afterRevocation, 'derived A lesson').items, []);
  registry.close();
});

test('appendOwn rejects transcript lineage revoked by a callback after disclosure', (t) => {
  const dir = tempDir(t);
  const cRef = ref('C', 'lesson:c1:1', 'source C marker');
  let revokeOnRead = false;
  const transcriptReadHook: { current?: () => void } = {};
  const registry = trackedRegistry({
    dataDir: dir,
    readTranscript: () => {
      transcriptReadHook.current?.();
      return [
        {
          id: 'm1',
          text: 'synthetic B message derived from C',
          origin: [cRef],
          requires: [cRef],
        },
      ];
    },
  });
  const c = registry.openLease('C', 'c1');
  registry.appendOwn(c, 1, 'source C marker');
  registry.setGrant(registry.revision, 'A', 'B', { mode: 'transcript' });
  registry.setGrant(registry.revision, 'A', 'C', { mode: 'selected', refs: [cRef] });
  const a = registry.openLease('A', 'a1');
  assert.equal(registry.select(a, 'synthetic B message').items.length, 1);

  transcriptReadHook.current = () => {
    if (revokeOnRead) {
      revokeOnRead = false;
      registry.setGrant(registry.revision, 'A', 'C', { mode: 'deny' });
    }
  };
  revokeOnRead = true;
  assert.throws(() => registry.appendOwn(a, 1, 'must not retain stale C access'), /access|lease|stale|revision/i);
  const stored = JSON.parse(fs.readFileSync(path.join(dir, 'memory', 'v1.json'), 'utf8')) as {
    entries: Array<{ ref: Ref }>;
  };
  assert.equal(
    stored.entries.some((entry) => entry.ref.source === 'A'),
    false,
  );
  registry.close();
});

test('repeat disclosure rejects changed exact-ref provenance without partial exposure', (t) => {
  const dir = tempDir(t);
  const cRef = ref('C', 'lesson:c1:1', 'source C marker');
  const cRef2 = ref('C', 'lesson:c1:2', 'second source C marker');
  const transcript = [
    { id: 'm1', text: 'B marker', origin: [cRef, cRef2], requires: [cRef, cRef2] },
    { id: 'm2', text: 'Y marker', origin: [] as Ref[], requires: [] as Ref[] },
  ];
  const registry = trackedRegistry({
    dataDir: dir,
    pageSize: 2,
    readTranscript: () => transcript,
  });
  const c = registry.openLease('C', 'c1');
  registry.appendOwn(c, 1, 'source C marker');
  registry.appendOwn(c, 2, 'second source C marker');
  registry.setGrant(registry.revision, 'A', 'B', { mode: 'transcript' });
  registry.setGrant(registry.revision, 'A', 'C', { mode: 'saved' });
  const a = registry.openLease('A', 'a1');

  const first = registry.select(a, 'B marker').items[0]!;
  const atomicLease = registry.openLease('A', 'a-atomic');
  assert.equal(registry.select(atomicLease, 'B marker').items.length, 1);
  first.origin.length = 0;
  if (first.requires[0]) first.requires[0].source = 'mutated-return-copy';
  assert.equal(transcript[0]?.origin[0]?.source, 'C');
  assert.equal(transcript[0]?.requires[0]?.source, 'C');
  registry.select(a, 'Y marker');

  transcript[0]!.origin.length = 0;
  assert.throws(() => registry.select(a, 'B marker'), /stale_provenance/i);
  transcript[0]!.origin.push(cRef, cRef2);
  transcript[0]!.requires.length = 0;
  assert.throws(() => registry.select(a, 'B marker'), /stale_provenance/i);
  transcript[0]!.requires.push(cRef, cRef2);
  transcript[0]!.origin.length = 0;
  transcript[0]!.requires.length = 0;
  assert.throws(() => registry.select(atomicLease, ''), /stale_provenance/i);
  const secondRef: Ref = {
    source: 'B',
    kind: 'message',
    id: 'm2',
    version: 1,
    hash: createHash('sha256').update('Y marker').digest('hex'),
  };
  assert.throws(() => registry.appendOwn(atomicLease, 1, 'must not expose second page item', { requires: [secondRef] }), /not disclosed/i);

  transcript[0]!.origin.push(cRef2, cRef, cRef2);
  transcript[0]!.requires.push(cRef2, cRef, cRef2);
  const repeat = registry.select(a, 'B marker').items[0]!;
  assert.deepEqual(repeat.origin, [cRef2, cRef, cRef2]);
  registry.appendOwn(a, 2, 'derived after consistent repeat');
  const saved = registry.select(a, 'derived after consistent repeat').items[0]!;
  assert.ok(saved.origin.some((source) => source.source === 'C'));
  assert.ok(saved.requires.some((source) => source.source === 'C'));
  assert.ok(saved.origin.some((source) => source.kind !== 'external' && source.id === cRef2.id));
  assert.ok(saved.requires.some((source) => source.kind !== 'external' && source.id === cRef2.id));

  registry.setGrant(registry.revision, 'A2', 'B', { mode: 'transcript' });
  registry.setGrant(registry.revision, 'A2', 'A', { mode: 'saved' });
  const withoutC = registry.openLease('A2', 'a2-no-c');
  assert.deepEqual(registry.select(withoutC, 'derived after consistent repeat').items, []);
  registry.setGrant(registry.revision, 'A2', 'C', { mode: 'saved' });
  const withC = registry.openLease('A2', 'a2-with-c');
  assert.equal(registry.select(withC, 'derived after consistent repeat').items.length, 1);
  registry.close();
});

test('select rejects same-lease nested disclosure and releases the lease lock', (t) => {
  const { registry, target, author, setReadHook } = leaseReentryFixture(t);
  const revision = registry.revision;
  setReadHook((source) => {
    if (source === 'C') registry.select(author, 'C marker');
  });
  assert.throws(() => registry.select(author, 'B target'), /reentry/i);
  assert.equal(registry.revision, revision);
  assert.throws(() => registry.appendOwn(author, 1, 'not disclosed', { requires: [target] }), /not disclosed/i);

  assert.equal(registry.select(author, 'B target').items.length, 1);
  assert.equal(registry.select(author, 'C marker').items.length, 1);
});

test('appendOwn isolates same-lease nested disclosure and keeps independent lease provenance separate', (t) => {
  const { registry, author, setReadHook } = leaseReentryFixture(t);
  assert.equal(registry.select(author, 'B target').items.length, 1);
  const independent = registry.openLease('A', 'a-independent');
  let nestedError = '';
  let independentMarker: Ref | undefined;
  setReadHook((source) => {
    if (source !== 'C') return;
    try {
      registry.select(author, 'C marker');
    } catch (error) {
      nestedError = String(error);
    }
    independentMarker = registry.select(independent, 'C marker').items[0]?.ref;
  });

  const revision = registry.revision;
  registry.appendOwn(author, 1, 'derived without nested C');
  assert.match(nestedError, /reentry/i);
  assert.ok(independentMarker);
  assert.equal(registry.revision, revision + 1);
  const firstDerived = registry.select(author, 'derived without nested C').items[0]!;
  assert.ok(firstDerived.requires.some((ref) => ref.kind !== 'external' && ref.id === 'lesson:b-seed:0'));
  assert.ok(firstDerived.requires.some((ref) => ref.kind !== 'external' && ref.id === 'required'));
  assert.equal(
    firstDerived.requires.some((ref) => ref.kind !== 'external' && ref.id === independentMarker?.id),
    false,
  );

  assert.equal(registry.select(author, 'C marker').items.length, 1);
  registry.appendOwn(author, 2, 'derived after explicit C selection');
  const secondDerived = registry.select(author, 'derived after explicit C selection').items[0]!;
  assert.ok(secondDerived.requires.some((ref) => ref.kind !== 'external' && ref.id === independentMarker?.id));
});

test('propose rejects nested same-lease disclosure without creating a proposal', (t) => {
  const { dir, registry, target, author, setReadHook } = leaseReentryFixture(t);
  assert.equal(registry.select(author, 'B target').items.length, 1);
  const revision = registry.revision;
  setReadHook((source) => {
    if (source === 'C') registry.select(author, 'C marker');
  });
  assert.throws(() => registry.propose(author, target, 'proposal after C'), /reentry/i);
  assert.equal(registry.revision, revision);
  const state = JSON.parse(fs.readFileSync(path.join(dir, 'memory', 'v1.json'), 'utf8')) as {
    proposals: Array<{ status: string }>;
  };
  assert.equal(state.proposals.length, 0);

  const proposal = registry.propose(author, target, 'proposal after C');
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'memory', 'v1.json'), 'utf8')) as {
    proposals: Array<{ id: string; requires: Ref[] }>;
  };
  const stored = saved.proposals.find((item) => item.id === proposal)!;
  assert.ok(stored.requires.some((ref) => ref.id === 'required'));
  assert.equal(
    stored.requires.some((ref) => ref.id === 'extra'),
    false,
  );
  assert.equal(registry.select(author, 'C marker').items.length, 1);
});

test('decideProposal keeps the proposal pending after nested same-lease disclosure is denied', (t) => {
  const { dir, registry, target, author, owner, setReadHook } = leaseReentryFixture(t);
  assert.equal(registry.select(author, 'B target').items.length, 1);
  const proposal = registry.propose(author, target, 'approved with required C');
  const revision = registry.revision;
  setReadHook((source) => {
    if (source === 'C') registry.select(owner, 'C marker');
  });
  assert.throws(() => registry.decideProposal(owner, proposal, true), /reentry/i);
  assert.equal(registry.revision, revision);
  let state = JSON.parse(fs.readFileSync(path.join(dir, 'memory', 'v1.json'), 'utf8')) as {
    entries: Array<{ ref: Ref; requires: Ref[] }>;
    proposals: Array<{ id: string; status: string }>;
  };
  assert.equal(state.proposals.find((item) => item.id === proposal)?.status, 'pending');
  assert.equal(state.entries.filter((item) => item.ref.id === target.id).length, 1);

  assert.equal(registry.select(owner, 'C marker').items.length, 1);
  registry.decideProposal(owner, proposal, true);
  state = JSON.parse(fs.readFileSync(path.join(dir, 'memory', 'v1.json'), 'utf8')) as {
    entries: Array<{ ref: Ref; requires: Ref[] }>;
    proposals: Array<{ id: string; status: string }>;
  };
  const accepted = state.entries.find((item) => item.ref.id === target.id && item.ref.version === 2)!;
  assert.equal(state.proposals.find((item) => item.id === proposal)?.status, 'accepted');
  assert.ok(accepted.requires.some((ref) => ref.id === 'required'));
  assert.equal(
    accepted.requires.some((ref) => ref.id === 'extra'),
    false,
  );
});

test('transcript callback без provenance блокируется', (t) => {
  const dir = tempDir(t);
  const registry = trackedRegistry({
    dataDir: dir,
    readTranscript: () => [{ id: 'unmarked', text: 'unmarked synthetic history' } as never],
  });
  t.after(() => registry.close());
  registry.setGrant(registry.revision, 'A', 'B', { mode: 'transcript' });
  assert.throws(() => registry.select(registry.openLease('A', 'a1'), ''), /provenance/i);
});

test('writer ownership is exclusive across processes and released after process death', async (t) => {
  const dir = tempDir(t);
  const url = new URL('./services/memory.ts', import.meta.url).href;
  const runner = (body: string) =>
    spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        body.replaceAll('$MODULE', JSON.stringify(url)).replaceAll('$DIR', JSON.stringify(dir)),
      ],
      { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] },
    );
  const holder = runner(
    `import { createMemoryRegistry } from $MODULE; const r = createMemoryRegistry({dataDir:$DIR}); console.log('READY'); setInterval(()=>{},1000);`,
  );
  t.after(() => {
    if (holder.exitCode === null) holder.kill();
  });
  assert.equal(await waitLine(holder), 'READY');
  assert.equal(fs.existsSync(path.join(dir, 'memory', '.writer.lock')), false);
  assert.equal(fs.existsSync(path.join(dir, 'memory', 'owner.sqlite')), true);
  const contenderCode = `import { createMemoryRegistry } from $MODULE; try { const r=createMemoryRegistry({dataDir:$DIR}); r.appendOwn(r.openLease('B','contender'),0,'cross-process canary'); console.log('READY'); r.close(); } catch (error) { console.log('DENIED:'+String(error.message)); }`;
  const contender = runner(contenderCode);
  const contenderExit = once(contender, 'close');
  assert.match(await waitLine(contender), /^DENIED:.*(writer|lock|busy)/i);
  await contenderExit;
  holder.kill();
  await once(holder, 'close');
  const recoveredWriter = runner(contenderCode);
  const recoveredExit = once(recoveredWriter, 'close');
  assert.equal(await waitLine(recoveredWriter), 'READY');
  await recoveredExit;
  const afterCrash = trackedRegistry({ dataDir: dir });
  try {
    assert.equal(afterCrash.select(afterCrash.openLease('B', 'verify'), 'cross-process canary').items.length, 1);
  } finally {
    afterCrash.close();
  }
});

test('переписка выдаётся только в режиме transcript, выбранная память не раскрывает её', (t) => {
  const dir = tempDir(t);
  let transcriptReads = 0;
  const registry = trackedRegistry({
    dataDir: dir,
    readTranscript: (source) => {
      transcriptReads++;
      assert.equal(source, 'B');
      return [{ id: 'm1', text: 'message marker', origin: [], requires: [] }];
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
  const registry = trackedRegistry({ dataDir: dir, pageSize: 1 });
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
  const registry = trackedRegistry({ dataDir: dir });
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
  const registry = trackedRegistry({ dataDir: dir });
  const lease = registry.openLease('A', 'a1');
  const own = registry.appendOwn(lease, 1, 'cycle marker');
  registry.close();
  const file = path.join(dir, 'memory', 'v1.json');
  const stored = JSON.parse(fs.readFileSync(file, 'utf8')) as { entries: Array<{ requires: Ref[] }> };
  stored.entries[0].requires = [own];
  fs.writeFileSync(file, JSON.stringify(stored));
  const restored = trackedRegistry({ dataDir: dir });
  t.after(() => restored.close());
  assert.deepEqual(restored.select(restored.openLease('A', 'a2'), 'cycle').items, []);
});

test('запись с удалённой зависимостью не раскрывается', (t) => {
  const dir = tempDir(t);
  const registry = trackedRegistry({ dataDir: dir });
  const lease = registry.openLease('A', 'a1');
  registry.appendOwn(lease, 1, 'depends on removed data');
  registry.close();
  const file = path.join(dir, 'memory', 'v1.json');
  const stored = JSON.parse(fs.readFileSync(file, 'utf8')) as { entries: Array<{ requires: Ref[] }> };
  stored.entries[0].requires = [ref('C', 'removed')];
  fs.writeFileSync(file, JSON.stringify(stored));
  const restored = trackedRegistry({ dataDir: dir });
  t.after(() => restored.close());
  assert.deepEqual(restored.select(restored.openLease('A', 'a2'), 'removed data').items, []);
});

test('полная переписка сохраняет исходный порядок сообщений', (t) => {
  const dir = tempDir(t);
  const registry = trackedRegistry({
    dataDir: dir,
    readTranscript: () => [
      { id: 'z-first', text: 'line 1', origin: [], requires: [] },
      { id: 'a-second', text: 'line 2', origin: [], requires: [] },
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

test('transcript accepts validated external dependencies in origin and requires and rechecks them on later reads', (t) => {
  const dir = tempDir(t);
  let canRead = true;
  const text = 'B transcript mentioning synthetic X';
  const x = {
    kind: 'external' as const,
    source: 'drive',
    account: 'acct-b',
    resource: 'X',
    version: 'rev-9',
    hash: createHash('sha256').update('synthetic X').digest('hex'),
  };
  const registry = trackedRegistry({
    dataDir: dir,
    externalPolicy: {
      revision: () => (canRead ? 'drive-generation-1' : 'drive-generation-2'),
      allowed: (context, candidate, purpose) =>
        purpose === 'read' &&
        context.reader === 'A' &&
        candidate.source === 'drive' &&
        candidate.account === 'acct-b' &&
        candidate.resource === 'X' &&
        canRead,
    },
    readTranscript: () => [{ id: 'm-x', text, origin: [x], requires: [x] }],
  });
  t.after(() => registry.close());
  registry.setGrant(registry.revision, 'A', 'B', { mode: 'transcript' });
  const lease = registry.openLease('A', 'a-transcript-x');
  const page = registry.select(lease, 'synthetic X');
  assert.equal(page.items.length, 1);
  assert.equal(
    page.items[0]?.origin.some((dependency) => dependency.kind === 'external' && dependency.resource === 'X'),
    true,
  );
  assert.equal(
    page.items[0]?.requires.some((dependency) => dependency.kind === 'external' && dependency.resource === 'X'),
    true,
  );
  registry.appendOwn(lease, 1, 'derived from external transcript X');
  const derived = registry.select(lease, 'derived from external transcript X').items[0]!;
  assert.equal(
    derived.origin.some((dependency) => dependency.kind === 'external' && dependency.resource === 'X'),
    true,
  );
  assert.equal(
    derived.requires.some((dependency) => dependency.kind === 'external' && dependency.resource === 'X'),
    true,
  );

  canRead = false;
  const revoked = registry.openLease('A', 'a-transcript-x-revoked');
  assert.deepEqual(registry.select(revoked, 'synthetic X').items, []);
  assert.deepEqual(registry.select(revoked, 'derived from external transcript X').items, []);
});

test('select rejects disclosure when the final policy revision callback revokes the memory grant', (t) => {
  const dir = tempDir(t);
  let armed = false;
  let readerRevisions = 0;
  const x = {
    kind: 'external' as const,
    source: 'drive',
    account: 'acct-b',
    resource: 'X',
    version: 'rev-9',
    hash: createHash('sha256').update('synthetic X').digest('hex'),
  };
  const registry = trackedRegistry({
    dataDir: dir,
    externalPolicy: {
      revision: (context) => {
        if (armed && context.reader === 'A' && ++readerRevisions === 2) {
          registry.setGrant(registry.revision, 'A', 'B', { mode: 'deny' });
        }
        return 'drive-policy-v1';
      },
      allowed: (context, candidate, purpose) =>
        (purpose === 'read' && context.reader === 'B' && candidate.resource === 'X') ||
        (purpose === 'read' && context.reader === 'A' && candidate.resource === 'X'),
    },
  });
  t.after(() => registry.close());
  const b = registry.openLease('B', 'b-with-x');
  registry.recordRead(b, x);
  const target = registry.appendOwn(b, 1, 'B item requiring external X');
  registry.setGrant(registry.revision, 'A', 'B', { mode: 'saved' });
  const a = registry.openLease('A', 'a-will-be-revoked');
  armed = true;
  readerRevisions = 0;
  assert.throws(() => registry.select(a, 'B item requiring external X'), /stale|invalid|lease|operation/i);
  const newLease = registry.openLease('A', 'a-after-deny');
  assert.throws(() => registry.propose(newLease, target, 'must not use a partial snapshot'), /not currently readable|not disclosed/i);
});

test('external policy callbacks receive fresh contexts and cannot rewrite the captured dependency list', (t) => {
  const dir = tempDir(t);
  const inputRequires: Array<typeof extX | typeof extY> = [];
  const extX = {
    kind: 'external' as const,
    source: 'drive',
    account: 'acct-a',
    resource: 'X',
    version: 'rev-1',
    hash: createHash('sha256').update('synthetic X').digest('hex'),
  };
  const extY = { ...extX, resource: 'Y', hash: createHash('sha256').update('synthetic Y').digest('hex') };
  const extZ = { ...extX, resource: 'Z', hash: createHash('sha256').update('synthetic Z').digest('hex') };
  inputRequires.push(extY);
  const seen: Array<{ reader: string; attempt: string; resource: string }> = [];
  const registry = trackedRegistry({
    dataDir: dir,
    externalPolicy: {
      revision: (context) => {
        const observed = { reader: context.reader, attempt: context.attempt };
        context.reader = 'tampered';
        context.attempt = 'tampered';
        assert.deepEqual(observed, { reader: 'A', attempt: 'a-private-context' });
        return 'drive-policy-v1';
      },
      allowed: (context, candidate, purpose) => {
        seen.push({ reader: context.reader, attempt: context.attempt, resource: candidate.resource });
        if (candidate.resource === 'X') {
          context.reader = 'B';
          context.attempt = 'b-attempt';
          candidate.resource = 'Y';
          inputRequires[0] = extZ;
          return purpose === 'read';
        }
        return purpose === 'read' && context.reader === 'A' && context.attempt === 'a-private-context' && candidate.resource === 'Y';
      },
    },
  });
  t.after(() => registry.close());
  const lease = registry.openLease('A', 'a-private-context');
  registry.recordRead(lease, extX, inputRequires);
  registry.appendOwn(lease, 1, 'derived from X and Y');
  const persisted = JSON.parse(fs.readFileSync(path.join(dir, 'memory', 'v1.json'), 'utf8')) as {
    entries: Array<{ requires: Array<{ kind: string; resource?: string }> }>;
  };
  assert.ok(seen.some((call) => call.reader === 'A' && call.attempt === 'a-private-context' && call.resource === 'Y'));
  assert.ok(persisted.entries[0]?.requires.some((dependency) => dependency.kind === 'external' && dependency.resource === 'Y'));
  assert.equal(
    persisted.entries[0]?.requires.some((dependency) => dependency.kind === 'external' && dependency.resource === 'Z'),
    false,
  );
});

test('recordRead rejects same-lease callback reentry and releases the operation guard', (t) => {
  const dir = tempDir(t);
  let nestedError = '';
  const x = {
    kind: 'external' as const,
    source: 'drive',
    account: 'acct-a',
    resource: 'X',
    version: 'rev-1',
    hash: createHash('sha256').update('synthetic X').digest('hex'),
  };
  const y = { ...x, resource: 'Y', hash: createHash('sha256').update('synthetic Y').digest('hex') };
  const registry = trackedRegistry({
    dataDir: dir,
    externalPolicy: {
      revision: () => 'drive-policy-v1',
      allowed: (_context, candidate) => {
        if (candidate.resource === 'X') {
          try {
            registry.recordRead(lease, y);
          } catch (error) {
            nestedError = String(error);
          }
          return true;
        }
        return true;
      },
    },
  });
  t.after(() => registry.close());
  const lease = registry.openLease('A', 'a-record-read-reentry');
  registry.recordRead(lease, x);
  assert.match(nestedError, /reentry/i);
  registry.appendOwn(lease, 1, 'outer X only');
  const saved = registry.select(lease, 'outer X only').items[0]!;
  assert.ok(saved.requires.some((dependency) => dependency.kind === 'external' && dependency.resource === 'X'));
  assert.equal(
    saved.requires.some((dependency) => dependency.kind === 'external' && dependency.resource === 'Y'),
    false,
  );
});

test('recordRead фиксирует только фактически раскрытый внешний ресурс и сохраняет его как обязательную зависимость', (t) => {
  const dir = tempDir(t);
  let canReadX = true;
  const policy = {
    revision: () => 'drive-policy-v1',
    allowed: (
      _context: { reader: string; attempt: string },
      candidate: { source: string; account: string; resource: string },
      purpose: string,
    ) =>
      purpose === 'read' &&
      candidate.source === 'drive' &&
      candidate.account === 'acct-a' &&
      (candidate.resource === 'Y' || (candidate.resource === 'X' && canReadX)),
  };
  const registry = trackedRegistry({ dataDir: dir, externalPolicy: policy });
  t.after(() => registry.close());
  const x = {
    kind: 'external' as const,
    source: 'drive',
    account: 'acct-a',
    resource: 'X',
    version: 'rev-7',
    hash: createHash('sha256').update('synthetic X result').digest('hex'),
  };
  const y = { ...x, resource: 'Y', hash: createHash('sha256').update('synthetic Y result').digest('hex') };
  assert.equal(policy.allowed({ reader: 'A', attempt: 'a-external' }, y, 'read'), true);
  const a = registry.openLease('A', 'a-external');
  registry.recordRead(a, x);
  registry.appendOwn(a, 1, 'derived from X');
  const persisted = JSON.parse(fs.readFileSync(path.join(dir, 'memory', 'v1.json'), 'utf8')) as {
    entries: Array<{ origin: Array<{ kind: string; resource?: string }>; requires: Array<{ kind: string; resource?: string }> }>;
  };
  assert.ok(persisted.entries[0]?.origin.some((dependency) => dependency.kind === 'external' && dependency.resource === 'X'));
  assert.ok(persisted.entries[0]?.requires.some((dependency) => dependency.kind === 'external' && dependency.resource === 'X'));
  assert.equal(
    persisted.entries[0]?.requires.some((dependency) => dependency.kind === 'external' && dependency.resource === 'Y'),
    false,
  );

  registry.setGrant(registry.revision, 'A2', 'A', { mode: 'saved' });
  const a2NoExternal = registry.openLease('A2', 'a2-no-x');
  canReadX = false;
  assert.deepEqual(registry.select(a2NoExternal, 'derived from X').items, []);
  canReadX = true;
  const a2WithExternal = registry.openLease('A2', 'a2-with-x');
  assert.equal(registry.select(a2WithExternal, 'derived from X').items.length, 1);
  assert.equal(
    registry
      .select(a2WithExternal, 'derived from X')
      .items[0]?.requires.some((dependency) => dependency.kind === 'external' && dependency.resource === 'Y'),
    false,
  );
  assert.throws(() => registry.recordRead(registry.openLease('A', 'wrong-account'), { ...x, account: 'acct-b' }), /denied/i);
  const noPolicyDir = tempDir(t);
  const noPolicy = trackedRegistry({ dataDir: noPolicyDir });
  const noPolicyLease = noPolicy.openLease('A', 'wrong-registry');
  assert.throws(() => noPolicy.recordRead(noPolicyLease, x), /denied/i);
  assert.equal(noPolicy.appendOwn(noPolicyLease, 1, 'no external input').id, 'lesson:wrong-registry:1');
});

test('external publish policy is checked at proposal and acceptance, retaining a pending proposal on revocation', (t) => {
  const dir = tempDir(t);
  let canPublish = false;
  const externalPolicy = {
    revision: () => 'drive-policy-v1',
    allowed: (
      context: { reader: string; attempt: string },
      candidate: { source: string; resource: string },
      purpose: string,
      recipient?: string,
    ) =>
      candidate.source === 'drive' &&
      candidate.resource === 'X' &&
      ((purpose === 'read' && context.reader === 'A') ||
        (purpose === 'publish' && context.reader === 'A' && recipient === 'B' && canPublish)),
  };
  const registry = trackedRegistry({ dataDir: dir, externalPolicy });
  t.after(() => registry.close());
  const b = registry.openLease('B', 'b-owner');
  const target = registry.appendOwn(b, 1, 'B original');
  registry.setGrant(registry.revision, 'A', 'B', { mode: 'saved' });
  const a = registry.openLease('A', 'a-with-x');
  const x = {
    kind: 'external' as const,
    source: 'drive',
    account: 'acct-a',
    resource: 'X',
    version: 'rev-7',
    hash: createHash('sha256').update('synthetic X result').digest('hex'),
  };
  registry.recordRead(a, x);
  registry.select(a, 'B original');
  assert.throws(() => registry.propose(a, target, 'proposal carrying X'), /publish/i);
  canPublish = true;
  const proposal = registry.propose(a, target, 'proposal carrying X');
  canPublish = false;
  assert.throws(() => registry.decideProposal(b, proposal, true), /publish/i);
  let persisted = JSON.parse(fs.readFileSync(path.join(dir, 'memory', 'v1.json'), 'utf8')) as {
    entries: Array<{ ref: Ref; requires: Array<{ kind: string; resource?: string }> }>;
    proposals: Array<{ id: string; status: string }>;
  };
  assert.equal(persisted.proposals.find((candidate) => candidate.id === proposal)?.status, 'pending');
  assert.equal(persisted.entries.filter((entry) => entry.ref.id === target.id).length, 1);
  canPublish = true;
  registry.decideProposal(b, proposal, true);
  persisted = JSON.parse(fs.readFileSync(path.join(dir, 'memory', 'v1.json'), 'utf8')) as typeof persisted;
  const accepted = persisted.entries.find((entry) => entry.ref.id === target.id && entry.ref.version === 2)!;
  assert.ok(accepted.requires.some((dependency) => dependency.kind === 'external' && dependency.resource === 'X'));
});

test('recordRead rejects an external policy generation change inside the authorizer callback', (t) => {
  const dir = tempDir(t);
  let generation = 1;
  const registry = trackedRegistry({
    dataDir: dir,
    externalPolicy: {
      revision: () => String(generation),
      allowed: () => {
        generation++;
        return true;
      },
    },
  });
  t.after(() => registry.close());
  const lease = registry.openLease('A', 'a-revision-change');
  const x = {
    kind: 'external' as const,
    source: 'drive',
    account: 'acct-a',
    resource: 'X',
    version: 'rev-7',
    hash: createHash('sha256').update('synthetic X result').digest('hex'),
  };
  assert.throws(() => registry.recordRead(lease, x), /policy became stale/i);
  registry.appendOwn(lease, 1, 'no disclosure after policy change');
  const persisted = JSON.parse(fs.readFileSync(path.join(dir, 'memory', 'v1.json'), 'utf8')) as {
    entries: Array<{ origin: Array<{ kind: string }>; requires: Array<{ kind: string }> }>;
  };
  assert.equal(
    persisted.entries[0]?.origin.some((dependency) => dependency.kind === 'external'),
    false,
  );
  assert.equal(
    persisted.entries[0]?.requires.some((dependency) => dependency.kind === 'external'),
    false,
  );
});

test('external exact-ref provenance is immutable and repeated reads cannot drop nested dependencies', (t) => {
  const dir = tempDir(t);
  let canReadY = true;
  const registry = trackedRegistry({
    dataDir: dir,
    externalPolicy: {
      revision: () => 'drive-policy-v1',
      allowed: (_context, candidate) => candidate.resource === 'X' || (candidate.resource === 'Y' && canReadY),
    },
  });
  t.after(() => registry.close());
  const lease = registry.openLease('A', 'a-external-repeat');
  const y = {
    kind: 'external' as const,
    source: 'drive',
    account: 'acct-a',
    resource: 'Y',
    version: 'rev-2',
    hash: createHash('sha256').update('synthetic Y result').digest('hex'),
  };
  const x = {
    kind: 'external' as const,
    source: 'drive',
    account: 'acct-a',
    resource: 'X',
    version: 'rev-7',
    hash: createHash('sha256').update('synthetic X result').digest('hex'),
  };
  registry.recordRead(lease, x, [y]);
  assert.throws(() => registry.recordRead(lease, x, []), /provenance/i);
  canReadY = false;
  assert.throws(() => registry.appendOwn(lease, 1, 'derived from X and Y'), /provenance access/i);
  canReadY = true;
  registry.appendOwn(lease, 1, 'derived from X and Y');
  const saved = registry.select(lease, 'derived from X and Y').items[0]!;
  assert.ok(saved.requires.some((dependency) => dependency.kind === 'external' && dependency.resource === 'X'));
  assert.ok(saved.requires.some((dependency) => dependency.kind === 'external' && dependency.resource === 'Y'));
  assert.equal(
    saved.requires.some((dependency) => dependency.kind === 'entry' && dependency.source === 'drive'),
    false,
  );
});

test('missing external policy denies result recording before any exposure', (t) => {
  const dir = tempDir(t);
  const registry = trackedRegistry({ dataDir: dir });
  t.after(() => registry.close());
  const x = {
    kind: 'external' as const,
    source: 'drive',
    account: 'acct-a',
    resource: 'X',
    version: 'rev-7',
    hash: createHash('sha256').update('synthetic X result').digest('hex'),
  };
  const lease = registry.openLease('A', 'a-no-policy');
  assert.throws(() => registry.recordRead(lease, x), /denied/i);
  registry.appendOwn(lease, 1, 'must have no X lineage');
  const persisted = JSON.parse(fs.readFileSync(path.join(dir, 'memory', 'v1.json'), 'utf8')) as {
    entries: Array<{ origin: Array<{ kind: string }>; requires: Array<{ kind: string }> }>;
  };
  assert.equal(
    persisted.entries[0]?.origin.some((dependency) => dependency.kind === 'external'),
    false,
  );
  assert.equal(
    persisted.entries[0]?.requires.some((dependency) => dependency.kind === 'external'),
    false,
  );
});

test('scoped leases expose only selected and connected refs, and child access expires with its parent', (t) => {
  const r = trackedRegistry({ dataDir: tempDir(t) });
  const seed = r.openLease('B', 'seed');
  const allowed = r.appendOwn(seed, 0, 'selected marker');
  r.appendOwn(seed, 1, 'closed marker');
  r.setGrant(r.revision, 'A', 'B', { mode: 'saved' });

  const parentWindow = { ownSaved: false, connected: ['B'], exact: [] as Ref[] };
  const parent = r.openScoped('A', 'parent', parentWindow);
  parentWindow.connected.push('C');
  const selected = r.readExact(parent, [allowed]);
  assert.deepEqual(
    selected.map((item) => item.ref),
    [allowed],
  );
  assert.deepEqual(
    r.select(parent, 'closed marker').items.map((item) => item.ref.id),
    ['lesson:seed:1'],
  );
  r.setGrant(r.revision, 'D', 'B', { mode: 'saved' });
  const child = r.openScoped('D', 'child', { ownSaved: false, connected: [], exact: [allowed] }, parent);
  assert.deepEqual(
    r.select(child, '').items.map((item) => item.ref),
    [allowed],
  );
  assert.deepEqual(r.select(child, 'closed marker').items, []);
  const childLesson = r.appendOwn(child, 0, 'child derived lesson');
  const childOwner = r.openLease('D', 'owner');
  assert.equal(r.select(childOwner, 'child derived lesson').items[0]?.ref.id, childLesson.id);
  assert.deepEqual(r.select(parent, 'child derived lesson').items, []);
  r.setGrant(r.revision, 'E', 'B', { mode: 'deny' });
  assert.throws(
    () => r.openScoped('E', 'denied-child', { ownSaved: false, connected: [], exact: [allowed] }, parent),
    /parent access window/,
  );
  r.setGrant(r.revision, 'D', 'B', { mode: 'deny' });
  assert.throws(() => r.select(child, 'selected marker'));
  r.retire(parent);
  r.retire(parent);
  assert.throws(() => r.select(child, 'selected marker'));
  assert.deepEqual(r.select(seed, 'closed marker').items.length, 1);
});

test('scoped readExact is all-or-nothing and scoped derivation retains labels without granting direct reads', (t) => {
  const r = trackedRegistry({ dataDir: tempDir(t) });
  const seed = r.openLease('A', 'seed');
  const allowed = r.appendOwn(seed, 0, 'allowed marker');
  const hidden = r.appendOwn(seed, 1, 'hidden marker');
  const scoped = r.openScoped('A', 'strict', { ownSaved: false, connected: [], exact: [allowed] });
  assert.throws(() => r.readExact(scoped, [allowed, hidden]), /unavailable/);
  assert.deepEqual(r.currentLabels(scoped), { origin: [], requires: [] });
  const copied = r.readExact(scoped, [allowed])[0]!;
  copied.text = 'mutated return';
  assert.equal(r.select(scoped, 'allowed marker').items[0]?.text, 'allowed marker');
  const labels = r.currentLabels(scoped);
  assert.deepEqual(labels.requires, [allowed]);
  const forged = structuredClone(labels);
  forged.requires = [];
  assert.throws(() => r.recordDerivedRead(scoped, forged), /not issued/);
  r.recordDerivedRead(scoped, labels);
  const lesson = r.appendOwn(scoped, 0, 'derived marker');
  const owner = r.openLease('A', 'owner');
  assert.equal(r.select(owner, 'derived marker').items[0]?.ref.id, lesson.id);
  assert.deepEqual(r.select(scoped, 'hidden marker').items, []);
  assert.throws(() =>
    r.recordRead(scoped, {
      kind: 'external',
      source: 'X',
      account: 'acct',
      resource: 'r',
      version: 'v1',
      hash: '0'.repeat(64),
    }),
  );
  assert.throws(() => r.propose(scoped, allowed, 'proposal from strict window'));
});

test('scoped child refuses a required external dependency and does not inherit it from parent', (t) => {
  const external = { kind: 'external' as const, source: 'X', account: 'acct', resource: 'r', version: 'v1', hash: '0'.repeat(64) };
  const r = trackedRegistry({
    dataDir: tempDir(t),
    externalPolicy: { revision: () => '1', allowed: () => true },
  });
  const seed = r.openLease('A', 'seed');
  const derived = r.appendOwn(seed, 0, 'requires external', { requires: [] });
  // Persisted memory provenance may name an external dependency only after a trusted read.
  r.recordRead(seed, external);
  const dependent = r.appendOwn(seed, 1, 'dependent lesson');
  r.setGrant(r.revision, 'B', 'A', { mode: 'saved' });
  const parent = r.openScoped('B', 'parent', { ownSaved: false, connected: ['A'], exact: [] });
  assert.ok(derived.id);
  assert.throws(() => r.openScoped('C', 'child', { ownSaved: false, connected: [], exact: [dependent] }, parent), /parent access window/);
});

test('scoped owner history is available only through exact trusted selection', (t) => {
  const historyText = ['owner history one', 'owner history two'];
  const r = trackedRegistry({
    dataDir: tempDir(t),
    readTranscript: (source) => {
      assert.equal(source, 'A');
      return historyText.map((text, index) => ({ id: `m${index + 1}`, text, origin: [], requires: [] }));
    },
  });
  const message: Ref = {
    source: 'A',
    kind: 'message',
    id: 'm1',
    version: 1,
    hash: createHash('sha256').update(historyText[0]!).digest('hex'),
  };
  const scoped = r.openScoped('A', 'owner-history', { ownSaved: false, connected: [], exact: [message] });
  assert.deepEqual(
    r.select(scoped, 'owner history').items.map((item) => item.ref),
    [message],
  );
  assert.deepEqual(
    r.readExact(scoped, [message]).map((item) => item.text),
    [historyText[0]],
  );
  assert.deepEqual(r.select(scoped, 'owner history two').items, []);
});

test('readExact snapshots requested refs before policy callbacks can mutate the caller array', (t) => {
  const dir = tempDir(t);
  const requested: Ref[] = [];
  const replacement: { current?: Ref } = {};
  const r = trackedRegistry({
    dataDir: dir,
    externalPolicy: {
      revision: () => {
        if (replacement.current) requested[0] = replacement.current;
        return 'revision-1';
      },
      allowed: () => true,
    },
  });
  const owner = r.openLease('A', 'owner');
  const first = r.appendOwn(owner, 0, 'first exact marker');
  const second = r.appendOwn(owner, 1, 'second exact marker');
  const scoped = r.openScoped('A', 'exact', { ownSaved: true, connected: [], exact: [] });
  requested.push(first);
  replacement.current = second;

  assert.deepEqual(
    r.readExact(scoped, requested).map((item) => item.ref),
    [first],
  );
  assert.deepEqual(requested, [second]);
});

test('exact own transcript reads skip unrelated unlabelled messages before inspecting metadata', (t) => {
  const dir = tempDir(t);
  const text = 'selected exact history';
  const selected: Ref = {
    source: 'A',
    kind: 'message',
    id: 'm1',
    version: 1,
    hash: createHash('sha256').update(text).digest('hex'),
  };
  const malformedLegacy = Object.defineProperty({ id: 'legacy' }, 'text', {
    get() {
      throw new Error('unselected transcript text was inspected');
    },
  });
  let suppliedIds: readonly string[] | undefined;
  let records: unknown[] = [{ id: 'm1', text, origin: [], requires: [] }, malformedLegacy];
  const r = trackedRegistry({
    dataDir: dir,
    readTranscript: (_source, ids) => {
      suppliedIds = ids;
      return records as never;
    },
  });
  const scoped = r.openScoped('A', 'exact-history', { ownSaved: false, connected: [], exact: [selected] });

  assert.deepEqual(
    r.readExact(scoped, [selected]).map((item) => item.text),
    [text],
  );
  assert.deepEqual(suppliedIds, ['m1']);
  records = [{ id: 'm2', text: 'selected but unlabelled' }];
  const unlabelled: Ref = {
    ...selected,
    id: 'm2',
    hash: createHash('sha256').update('selected but unlabelled').digest('hex'),
  };
  const expanded = r.openScoped('A', 'exact-history-expanded', { ownSaved: false, connected: [], exact: [selected, unlabelled] });
  assert.throws(() => r.readExact(expanded, [unlabelled]), /provenance is missing/);
});

test('recordDerivedRead snapshots labels before policy callbacks can mutate them', (t) => {
  const dir = tempDir(t);
  let labelsToMutate: MemoryLabels | undefined;
  const r = trackedRegistry({
    dataDir: dir,
    externalPolicy: {
      revision: () => {
        if (labelsToMutate) {
          labelsToMutate.requires = [];
          labelsToMutate = undefined;
        }
        return 'revision-1';
      },
      allowed: () => true,
    },
  });
  const owner = r.openLease('A', 'owner');
  const selected = r.appendOwn(owner, 0, 'selected dependency');
  const scoped = r.openScoped('A', 'derived', { ownSaved: false, connected: [], exact: [selected] });
  r.readExact(scoped, [selected]);
  const labels = r.currentLabels(scoped);
  assert.deepEqual(labels.requires, [selected]);
  labelsToMutate = labels;

  r.recordDerivedRead(scoped, labels);

  assert.deepEqual(labels.requires, []);
  assert.deepEqual(r.currentLabels(scoped).requires, [selected]);
});

test('scoped transcript callback revocation aborts selection before registering a page', (t) => {
  const dir = tempDir(t);
  let revokeOnRead = false;
  const registryHolder: { current?: ReturnType<typeof createMemoryRegistry> } = {};
  const r = trackedRegistry({
    dataDir: dir,
    readTranscript: (source) => {
      assert.equal(source, 'B');
      if (revokeOnRead) {
        revokeOnRead = false;
        registryHolder.current!.setGrant(registryHolder.current!.revision, 'A', 'B', { mode: 'deny' });
      }
      return [{ id: 'm1', text: 'scoped callback marker', origin: [], requires: [] }];
    },
  });
  registryHolder.current = r;
  r.setGrant(r.revision, 'A', 'B', { mode: 'transcript' });
  const scoped = r.openScoped('A', 'attempt', { ownSaved: false, connected: ['B'], exact: [] });
  revokeOnRead = true;
  assert.throws(() => r.select(scoped, 'marker'), /stale|lease/i);
  const reopened = r.openScoped('A', 'attempt-2', { ownSaved: false, connected: ['B'], exact: [] });
  assert.deepEqual(r.select(reopened, 'marker').items, []);
});
