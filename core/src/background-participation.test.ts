import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { SqliteBackgroundJournal } from './background/store.js';
import { canonicalStreamKey } from './background/import.js';
import type { ParticipationBlocker, ParticipationSource } from './model/background.js';

const dirs: string[] = [];
const journals: SqliteBackgroundJournal[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-participation-'));
  dirs.push(dir);
  return dir;
}

function journal(dir = tempDir()): SqliteBackgroundJournal {
  const value = new SqliteBackgroundJournal(dir);
  journals.push(value);
  return value;
}

function closeJournal(value: SqliteBackgroundJournal): void {
  value.close();
  const index = journals.indexOf(value);
  if (index >= 0) journals.splice(index, 1);
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

const source: ParticipationSource = { project: 'fixture-project', kind: 'adapter', id: 'fixture-operation' };

function blocker(overrides: Partial<ParticipationBlocker> = {}): ParticipationBlocker {
  return {
    link: { runId: 'run-1', cycle: 1, stageId: 'stage-1', executionId: 'execution-1', attempt: 1 },
    scheduleId: null,
    reason: 'ask',
    bindingDigest: hash('action-1'),
    policyHash: hash('policy-1'),
    expiresAt: 100,
    ...overrides,
  };
}

function rawDb(value: SqliteBackgroundJournal): DatabaseSync {
  return (value as unknown as { db: DatabaseSync }).db;
}

function makeRequestState(
  journalValue: SqliteBackgroundJournal,
  state: 'open' | 'applying' | 'uncertain' | 'resolved' | 'expired' | 'superseded',
  itemSource: ParticipationSource,
): void {
  const p = journalValue.participation;
  const request = p.observe(itemSource, 1, blocker(), 10)!;
  if (state === 'applying' || state === 'uncertain') {
    const decision = p.reserve(request.ref, 'owner', hash('policy-1'), 'deny', 11);
    if (state === 'uncertain') p.settle(decision, 'unknown', 12);
  } else if (state === 'resolved') {
    p.observe(itemSource, 2, null, 11);
  } else if (state === 'expired') {
    p.list(itemSource.project, 100);
  } else if (state === 'superseded') {
    p.observe(itemSource, 2, blocker({ bindingDigest: hash('replacement') }), 11);
  }
}

function removeOwnDirs(): void {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 2, retryDelay: 50 });
  }
}

function assertBlockerCorrupt(work: () => unknown): void {
  assert.throws(work, (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal((error as Error & { code?: string }).code, 'PARTICIPATION_BLOCKER_CORRUPT');
    assert.equal(error.message, 'Stored participation blocker is corrupt');
    return true;
  });
}

afterEach(() => {
  for (const value of journals.splice(0)) value.close();
  removeOwnDirs();
});

test('observe is idempotent for a normalized source version and stores only fixed DTO fields', () => {
  const j = journal();
  assert.equal(Number(rawDb(j).prepare('PRAGMA user_version').get()?.user_version), 8);
  const p = j.participation;
  const first = p.observe(source, 7, blocker(), 10)!;
  const repeated = p.observe({ ...source }, 7, blocker(), 11)!;
  assert.equal(first.ref.id, repeated.ref.id);
  assert.equal(repeated.state, 'open');
  assert.deepEqual(repeated.deliveries, [
    { channel: 'center', state: 'queued' },
    { channel: 'windows', state: 'queued' },
    { channel: 'telegram', state: 'queued' },
  ]);
  assert.deepEqual(Object.keys(repeated.blocker).sort(), ['bindingDigest', 'expiresAt', 'link', 'policyHash', 'reason', 'scheduleId']);
  assert.deepEqual(Object.keys(repeated).sort(), [
    'blocker',
    'createdAt',
    'decisions',
    'deliveries',
    'ref',
    'source',
    'state',
    'updatedAt',
  ]);
  assert.equal('permission' in repeated, false);
  assert.equal('granted' in repeated, false);
  assert.equal(JSON.stringify(repeated).includes('secret'), false);
  assert.equal(p.list(source.project, 12).length, 1);
  assert.equal(p.list('other-project', 12).length, 0);
});

test('all request states reject every malformed stored blocker without changing its SQLite bytes', () => {
  const states = ['open', 'applying', 'uncertain', 'resolved', 'expired', 'superseded'] as const;
  const malformed = [
    'null',
    '[]',
    '"text"',
    '42',
    'true',
    '{}',
    JSON.stringify({ ...blocker(), bindingDigest: [hash('action-1')] }),
    '{invalid json',
  ];
  for (const state of states) {
    for (const damaged of malformed) {
      const dir = tempDir();
      const file = path.join(dir, 'background.sqlite');
      const j = journal(dir);
      const itemSource = { ...source, id: `corrupt-${state}-${malformed.indexOf(damaged)}` };
      makeRequestState(j, state, itemSource);
      const requestRow = rawDb(j)
        .prepare('SELECT id FROM participation_requests WHERE source_id=? ORDER BY source_seq LIMIT 1')
        .get(itemSource.id) as { id: string } | undefined;
      assert.ok(requestRow);
      closeJournal(j);

      const damagedDb = new DatabaseSync(file);
      damagedDb.prepare('UPDATE participation_requests SET blocker_json=? WHERE id=?').run(damaged, requestRow.id);
      damagedDb.close();
      const before = fs.readFileSync(file);

      if (state === 'applying' || state === 'uncertain') {
        assertBlockerCorrupt(() => new SqliteBackgroundJournal(dir));
        assert.deepEqual(fs.readFileSync(file), before, `${state} recovery changed the damaged profile`);
      } else {
        const reopened = journal(dir);
        const beforeRead = fs.readFileSync(file);
        assertBlockerCorrupt(() => reopened.participation.list(itemSource.project, 101));
        closeJournal(reopened);
        assert.deepEqual(fs.readFileSync(file), beforeRead, `${state} read changed the damaged profile`);
      }
    }
  }
});

test('corrupt current blockers reject list, reserve, source changes, settle, and confirm without partial writes', () => {
  const openActions: Array<
    [
      string,
      (
        p: SqliteBackgroundJournal['participation'],
        ref: NonNullable<ReturnType<SqliteBackgroundJournal['participation']['observe']>>,
      ) => void,
    ]
  > = [
    ['list', (p) => p.list(source.project, 12)],
    ['reserve', (p, request) => p.reserve(request.ref, 'owner', hash('policy-1'), 'deny', 12)],
    ['same-sequence observe', (p) => p.observe(source, 1, blocker(), 12)],
    ['clear', (p) => p.observe(source, 2, null, 12)],
    ['replace', (p) => p.observe(source, 2, blocker({ bindingDigest: hash('new') }), 12)],
  ];
  for (const [label, action] of openActions) {
    const j = journal();
    const request = j.participation.observe(source, 1, blocker(), 10)!;
    rawDb(j).prepare('UPDATE participation_requests SET blocker_json=? WHERE id=?').run('null', request.ref.id);
    const file = path.join((j as unknown as { dataDir: string }).dataDir, 'background.sqlite');
    const before = fs.readFileSync(file);
    assertBlockerCorrupt(() => action(j.participation, request));
    closeJournal(j);
    assert.deepEqual(fs.readFileSync(file), before, `${label} changed the damaged profile`);
  }

  {
    const j = journal();
    const request = j.participation.observe(source, 1, blocker(), 10)!;
    const decision = j.participation.reserve(request.ref, 'owner', hash('policy-1'), 'deny', 11);
    rawDb(j).prepare('UPDATE participation_requests SET blocker_json=? WHERE id=?').run('null', request.ref.id);
    const file = path.join((j as unknown as { dataDir: string }).dataDir, 'background.sqlite');
    const before = fs.readFileSync(file);
    assertBlockerCorrupt(() => j.participation.settle(decision, 'applied', 12));
    closeJournal(j);
    assert.deepEqual(fs.readFileSync(file), before, 'settle changed the damaged profile');
  }

  {
    const j = journal();
    const request = j.participation.observe(source, 1, blocker(), 10)!;
    const decision = j.participation.reserve(request.ref, 'owner', hash('policy-1'), 'deny', 11);
    j.participation.settle(decision, 'unknown', 12);
    const uncertain = j.participation.list(source.project, 13)[0];
    rawDb(j).prepare('UPDATE participation_requests SET blocker_json=? WHERE id=?').run('null', request.ref.id);
    const file = path.join((j as unknown as { dataDir: string }).dataDir, 'background.sqlite');
    const before = fs.readFileSync(file);
    assertBlockerCorrupt(() => j.participation.confirm(uncertain.ref, decision.decisionId, 'applied', 14));
    closeJournal(j);
    assert.deepEqual(fs.readFileSync(file), before, 'confirm changed the damaged profile');
  }
});

test('a later corrupt row rolls back an earlier expiry in the same list transaction', () => {
  const j = journal();
  const firstSource = { ...source, id: 'list-expiry-first' };
  const damagedSource = { ...source, id: 'list-corrupt-second' };
  const first = j.participation.observe(firstSource, 1, blocker({ expiresAt: 10 }), 0)!;
  const damaged = j.participation.observe(damagedSource, 1, blocker(), 1)!;
  const db = rawDb(j);
  db.prepare('UPDATE participation_requests SET blocker_json=? WHERE id=?').run('null', damaged.ref.id);
  const before = fs.readFileSync(path.join((j as unknown as { dataDir: string }).dataDir, 'background.sqlite'));
  const firstBefore = db.prepare('SELECT state,version,updated_at FROM participation_requests WHERE id=?').get(first.ref.id);
  assertBlockerCorrupt(() => j.participation.list(source.project, 10));
  assert.deepEqual(db.prepare('SELECT state,version,updated_at FROM participation_requests WHERE id=?').get(first.ref.id), firstBefore);
  closeJournal(j);
  assert.deepEqual(fs.readFileSync(path.join((j as unknown as { dataDir: string }).dataDir, 'background.sqlite')), before);
});

test('cleared history keeps a valid non-null blocker through restart and a later request', () => {
  const dir = tempDir();
  const j = journal(dir);
  const savedBlocker = blocker({ link: null, scheduleId: null, policyHash: null, expiresAt: null });
  const old = j.participation.observe(source, 1, savedBlocker, 10)!;
  assert.equal(j.participation.observe(source, 2, null, 11), null);
  assert.equal(j.participation.observe(source, 2, null, 12), null);
  closeJournal(j);

  const reopened = journal(dir);
  const history = reopened.participation.list(source.project, 13).find((item) => item.ref.id === old.ref.id)!;
  assert.equal(history.state, 'resolved');
  assert.deepEqual(history.blocker, savedBlocker);
  assert.equal(reopened.participation.observe(source, 3, blocker({ bindingDigest: hash('later') }), 14)!.state, 'open');
  const historyAfter = reopened.participation.list(source.project, 15).find((item) => item.ref.id === old.ref.id)!;
  assert.deepEqual(historyAfter.blocker, savedBlocker);
  assert.equal(historyAfter.state, 'resolved');
});

test('source sequence rejects rollback and same-sequence projection changes without mutation', () => {
  const p = journal().participation;
  const first = p.observe(source, 7, blocker(), 10)!;
  assert.throws(() => p.observe(source, 6, blocker(), 11), /stale/i);
  assert.throws(() => p.observe(source, 7, blocker({ bindingDigest: hash('changed-action') }), 11), /conflict/i);
  assert.throws(() => p.observe({ ...source, extra: 'private' } as ParticipationSource, 8, blocker(), 11), /unknown fields/i);
  assert.throws(() => p.observe(source, Number.MAX_SAFE_INTEGER + 1, blocker(), 11), /safe integer/i);
  assert.throws(() => p.observe(source, 8, blocker(), Number.POSITIVE_INFINITY), /safe integer/i);
  assert.throws(() => p.observe(source, 8, blocker({ policyHash: 'A'.repeat(64) }), 11), /lowercase SHA-256/i);
  assert.equal(p.list(source.project, 12)[0].ref.id, first.ref.id);
});

test('clearing a blocker retains its source head, resolves an open request, and requires a newer sequence to reopen', () => {
  const p = journal().participation;
  const first = p.observe(source, 3, blocker(), 10)!;
  assert.equal(p.observe(source, 4, null, 11), null);
  assert.equal(p.list(source.project, 12)[0].state, 'resolved');
  assert.throws(() => p.observe(source, 4, blocker(), 13), /conflict/i);
  const reopened = p.observe(source, 5, blocker(), 14)!;
  assert.notEqual(reopened.ref.id, first.ref.id);
  assert.equal(reopened.ref.version, 1);
  assert.equal(p.list(source.project, 15).length, 2);
});

test('reserve fences competing replies and validates owner, policy, answer, and action version', () => {
  const j = journal();
  const p = j.participation;
  const request = p.observe(source, 1, blocker(), 10)!;
  assert.throws(() => p.reserve(request.ref, 'local-owner', hash('different-policy'), 'allowOnce', 12), /policy/i);
  const decision = p.reserve(request.ref, 'local-owner', hash('policy-1'), 'allowOnce', 12);
  assert.equal(decision.requestId, request.ref.id);
  assert.equal(decision.generation.length, 36);
  assert.equal(decision.version, 2);
  assert.throws(() => p.reserve(request.ref, 'local-owner', hash('policy-1'), 'deny', 13), /stale|not open/i);
  assert.throws(() => p.reserve(request.ref, 'local-owner', hash('different-policy'), 'allowOnce', 13), /stale|not open/i);
  assert.throws(() => p.reserve(request.ref, 'local-owner', null, 'allowOnce', 13), /stale|not open/i);
  assert.throws(() => p.reserve(request.ref, 'local-owner', hash('policy-1'), 'allowOnce', 13), /stale|not open/i);
  assert.equal(p.list(source.project, 14)[0].state, 'applying');
  assert.equal(p.list(source.project, 14)[0].decisions[0].ownerId, 'local-owner');
  assert.equal(p.list(source.project, 14)[0].decisions[0].answer, 'allowOnce');
});

test('only ask blockers with a verified current policy can reserve allowOnce', () => {
  const p = journal().participation;
  const notAsk = p.observe(source, 1, blocker({ reason: 'auth' }), 10)!;
  assert.throws(() => p.reserve(notAsk.ref, 'local-owner', hash('policy-1'), 'allowOnce', 11), /cannot be approved|not allowed/i);
  const missingHash = p.observe(source, 2, blocker({ policyHash: null }), 12)!;
  assert.throws(() => p.reserve(missingHash.ref, 'local-owner', null, 'allowOnce', 13), /cannot be approved|not allowed|policy/i);
});

test('Ask permits deny with matching or null policy, while allowOnce still requires a hash', () => {
  for (const [policyHash, currentPolicyHash] of [
    [hash('ask-policy'), hash('ask-policy')],
    [null, null],
  ] as const) {
    const p = journal().participation;
    const request = p.observe(source, policyHash ? 1 : 2, blocker({ policyHash, expiresAt: null }), 10)!;
    assert.equal(p.reserve(request.ref, 'owner', currentPolicyHash, 'deny', 11).requestId, request.ref.id);
  }
});

for (const reason of ['auth', 'access', 'evidence', 'unknown', 'conflict', 'limit', 'interrupted'] as const) {
  test(`non-Ask ${reason} allows only stop/recheck and rejected replies leave the request unchanged`, () => {
    const p = journal().participation;
    const baseSource = { ...source, id: `non-ask-${reason}` };
    const b = blocker({ reason, expiresAt: null });
    const request = p.observe(baseSource, 1, b, 10)!;
    for (const answer of ['deny', 'allowOnce'] as const) {
      assert.throws(() => p.reserve(request.ref, 'owner', b.policyHash, answer, 11), /not allowed/i);
      const current = p.list(baseSource.project, 12)[0];
      assert.equal(current.ref.version, 1);
      assert.equal(current.state, 'open');
      assert.equal(current.decisions.length, 0);
      assert.equal(current.deliveries.length, 3);
    }
    for (const answer of ['stop', 'recheck'] as const) {
      const independent = { ...baseSource, id: `${baseSource.id}-${answer}` };
      const allowed = p.observe(independent, 1, b, 12)!;
      assert.equal(p.reserve(allowed.ref, 'owner', b.policyHash, answer, 13).requestId, allowed.ref.id);
    }
  });
}

test('expiry is durable at the exact deadline and clock rollback cannot reopen it', () => {
  const p = journal().participation;
  const request = p.observe(source, 1, blocker({ expiresAt: 20 }), 10)!;
  assert.throws(() => p.reserve(request.ref, 'local-owner', hash('policy-1'), 'deny', 20), /expired/i);
  assert.equal(p.list(source.project, 19)[0].state, 'expired');
  assert.equal(p.observe(source, 1, blocker({ expiresAt: 20 }), 15)?.state, 'expired');
  assert.throws(() => p.reserve(request.ref, 'local-owner', hash('policy-1'), 'deny', 15), /expired|stale/i);
});

test('expiry does not infer a result for an answer already in flight', () => {
  const p = journal().participation;
  const request = p.observe(source, 1, blocker({ expiresAt: 20 }), 10)!;
  const decision = p.reserve(request.ref, 'owner-a', hash('policy-1'), 'deny', 19);
  p.settle(decision, 'unknown', 20);
  const current = p.list(source.project, 21)[0];
  assert.equal(current.state, 'uncertain');
  assert.equal(current.decisions[0].outcome, 'unknown');
  assert.throws(() => p.reserve(current.ref, 'owner-b', hash('policy-1'), 'deny', 22), /not open/i);
});

test('settle and confirm preserve a current recheck as open before expiry and expired at the deadline', () => {
  for (const viaConfirm of [false, true]) {
    for (const completedAt of [99, 100]) {
      const p = journal().participation;
      const b = blocker({ expiresAt: 100 });
      const request = p.observe(source, 1, b, 10)!;
      const decision = p.reserve(request.ref, 'owner', b.policyHash, 'recheck', 11);
      if (viaConfirm) {
        p.settle(decision, 'unknown', 12);
        const uncertain = p.list(source.project, 13)[0];
        p.confirm(uncertain.ref, decision.decisionId, 'applied', completedAt);
      } else {
        p.settle(decision, 'applied', completedAt);
      }
      const current = p.observe(source, 1, b, completedAt)!;
      assert.equal(current.state, completedAt === 100 ? 'expired' : 'open');
      assert.equal(current.decisions[0].outcome, 'applied');
      assert.equal(current.ref.version, viaConfirm ? 4 : 3);
      assert.equal(current.deliveries.length, 3);
    }
  }
});

test('notApplied returns a current recheck to open before expiry and expired at the deadline', () => {
  for (const viaConfirm of [false, true]) {
    for (const completedAt of [99, 100]) {
      const p = journal().participation;
      const b = blocker({ expiresAt: 100 });
      const request = p.observe(source, 1, b, 10)!;
      const decision = p.reserve(request.ref, 'owner', b.policyHash, 'recheck', 11);
      if (viaConfirm) {
        p.settle(decision, 'unknown', 12);
        const uncertain = p.list(source.project, 13)[0];
        p.confirm(uncertain.ref, decision.decisionId, 'notApplied', completedAt);
      } else {
        p.settle(decision, 'notApplied', completedAt);
      }
      const current = p.observe(source, 1, b, completedAt)!;
      assert.equal(current.state, completedAt === 100 ? 'expired' : 'open');
      assert.equal(current.decisions[0].outcome, 'notApplied');
      assert.equal(current.ref.version, viaConfirm ? 4 : 3);
    }
  }
});

test('settle records decisions, returns confirmed notApplied to open, and keeps unknown uncertain', () => {
  const p = journal().participation;
  const request = p.observe(source, 1, blocker({ expiresAt: null }), 10)!;
  const first = p.reserve(request.ref, 'owner-a', hash('policy-1'), 'recheck', 11);
  p.settle(first, 'notApplied', 12);
  let current = p.list(source.project, 13)[0];
  assert.equal(current.state, 'open');
  assert.equal(current.decisions[0].outcome, 'notApplied');

  const second = p.reserve(current.ref, 'owner-b', hash('policy-1'), 'deny', 14);
  p.settle(second, 'unknown', 15);
  current = p.list(source.project, 16)[0];
  assert.equal(current.state, 'uncertain');
  assert.equal(current.decisions[1].outcome, 'unknown');
  assert.throws(() => p.confirm(current.ref, first.decisionId, 'applied', 17), /stale|non-uncertain/i);
  assert.throws(() => p.reserve(current.ref, 'owner-c', hash('policy-1'), 'deny', 17), /not open/i);
  const uncertainRef = current.ref;
  p.confirm(uncertainRef, second.decisionId, 'applied', 18);
  assert.equal(p.list(source.project, 19)[0].state, 'resolved');
  assert.throws(() => p.confirm(current.ref, second.decisionId, 'notApplied', 20), /stale|non-uncertain/i);
});

test('terminal observations replay the same immutable receipt and cannot duplicate a settlement', () => {
  const p = journal().participation;
  const originalBlocker = blocker({ expiresAt: null });
  const request = p.observe(source, 1, originalBlocker, 10)!;
  const decision = p.reserve(request.ref, 'owner-a', hash('policy-1'), 'deny', 11);
  p.settle(decision, 'applied', 12);
  assert.throws(() => p.settle(decision, 'applied', 13), /stale/i);
  const replay = p.observe(source, 1, originalBlocker, 14)!;
  assert.equal(replay.ref.id, request.ref.id);
  assert.equal(replay.ref.bindingDigest, originalBlocker.bindingDigest);
  assert.equal(replay.state, 'resolved');
  assert.equal(replay.decisions.length, 1);
  assert.equal(replay.decisions[0].outcome, 'applied');
  assert.equal(replay.deliveries.length, 3);
});

test('a later source projection fences an applying answer and leaves its result unknown', () => {
  const p = journal().participation;
  const old = p.observe(source, 1, blocker(), 10)!;
  const answer = p.reserve(old.ref, 'owner-a', hash('policy-1'), 'deny', 11);
  const next = p.observe(source, 2, blocker({ bindingDigest: hash('action-2') }), 12)!;
  assert.equal(next.ref.id === old.ref.id, false);
  const [oldRequest, current] = p.list(source.project, 13);
  assert.equal(oldRequest.state, 'superseded');
  assert.equal(oldRequest.decisions[0].outcome, 'unknown');
  assert.equal(current.state, 'open');
  assert.throws(() => p.settle(answer, 'applied', 14), /stale/i);
  assert.equal(p.list(source.project, 15)[1].ref.id, next.ref.id);
});

test('reopen fences old callbacks, records applying as uncertain, and allows evidence confirmation only once', () => {
  const dir = tempDir();
  const old = journal(dir);
  const oldRef = old.participation.observe(source, 1, blocker({ expiresAt: null }), 10)!.ref;
  const pending = old.participation.reserve(oldRef, 'owner-a', hash('policy-1'), 'recheck', 11);
  closeJournal(old);

  const recovered = journal(dir);
  assert.throws(() => recovered.participation.settle(pending, 'applied', 12), /generation/i);
  const uncertain = recovered.participation.list(source.project, 13)[0];
  assert.equal(uncertain.state, 'uncertain');
  assert.equal(uncertain.decisions[0].outcome, 'unknown');
  assert.throws(() => recovered.participation.confirm(oldRef, pending.decisionId, 'notApplied', 14), /stale/i);
  recovered.participation.confirm(uncertain.ref, pending.decisionId, 'notApplied', 14);
  assert.equal(recovered.participation.list(source.project, 15)[0].state, 'open');
  assert.throws(() => recovered.participation.confirm(oldRef, pending.decisionId, 'applied', 16), /stale|non-uncertain/i);
});

test('clearing an applying blocker records uncertainty instead of claiming the answer was applied', () => {
  const p = journal().participation;
  const request = p.observe(source, 1, blocker(), 10)!;
  p.reserve(request.ref, 'owner-a', hash('policy-1'), 'deny', 11);
  assert.equal(p.observe(source, 2, null, 12), null);
  const [cleared] = p.list(source.project, 13);
  assert.equal(cleared.state, 'uncertain');
  assert.equal(cleared.decisions[0].outcome, 'unknown');
});

test('clearing or replacing a source head fences late settle and confirm without touching newer state', () => {
  for (const replacement of [null, blocker({ bindingDigest: hash('replacement'), expiresAt: null })]) {
    const p = journal().participation;
    const request = p.observe(source, 1, blocker({ expiresAt: null }), 10)!;
    const decision = p.reserve(request.ref, 'owner', hash('policy-1'), 'recheck', 11);
    const newer = p.observe(source, 2, replacement, 12);
    const before = p.list(source.project, 13);
    assert.throws(() => p.settle(decision, 'applied', 14), /stale|current source head/i);
    const uncertain = before.find((item) => item.ref.id === request.ref.id)!;
    assert.equal(uncertain.decisions[0].outcome, 'unknown');
    assert.throws(() => p.confirm(uncertain.ref, decision.decisionId, 'applied', 14), /stale|current source head/i);
    assert.deepEqual(p.list(source.project, 15), before);
    if (newer) assert.equal(newer.state, 'open');
  }
});

test('all digest inputs require JSON strings and invalid observations leave no partial projection', () => {
  const p = journal().participation;
  const valid = blocker({ expiresAt: null });
  const badPolicy = JSON.parse(JSON.stringify({ ...valid, policyHash: [hash('policy-1')] })) as ParticipationBlocker;
  assert.throws(() => p.observe(source, 1, badPolicy, 10), /hash|digest|string/i);
  const badBinding = JSON.parse(JSON.stringify({ ...valid, bindingDigest: [valid.bindingDigest] })) as ParticipationBlocker;
  assert.throws(() => p.observe(source, 1, badBinding, 10), /hash|digest|string/i);
  const request = p.observe(source, 1, valid, 11)!;
  assert.throws(() => p.reserve(request.ref, 'owner', [hash('policy-1')] as unknown as string, 'deny', 12), /hash|digest|string/i);
  assert.throws(
    () => p.reserve({ ...request.ref, bindingDigest: [valid.bindingDigest] as unknown as string }, 'owner', valid.policyHash, 'deny', 12),
    /hash|digest|string/i,
  );
  assert.equal(p.list(source.project, 13).length, 1);
  assert.equal(p.list(source.project, 13)[0].ref.version, 1);
  assert.equal(p.list(source.project, 13)[0].decisions.length, 0);
  assert.equal(p.list(source.project, 13)[0].deliveries.length, 3);
});

test('a rejected second delivery insert rolls back head, request, and first channel', () => {
  const j = journal();
  const db = rawDb(j);
  db.exec(`CREATE TRIGGER reject_windows BEFORE INSERT ON participation_deliveries
    WHEN NEW.channel='windows' BEGIN SELECT RAISE(ABORT,'injected channel failure'); END`);
  assert.throws(() => j.participation.observe(source, 1, blocker(), 10), /injected channel failure/i);
  assert.deepEqual(j.participation.list(source.project, 11), []);
  db.exec('DROP TRIGGER reject_windows');
  assert.equal(j.participation.observe(source, 1, blocker(), 12)!.state, 'open');
});

test('a failed decision write rolls back applying state and leaves the request reservable', () => {
  const j = journal();
  const request = j.participation.observe(source, 1, blocker(), 10)!;
  const db = rawDb(j);
  db.exec(`CREATE TRIGGER reject_decision BEFORE INSERT ON participation_decisions
    BEGIN SELECT RAISE(ABORT,'injected decision failure'); END`);
  assert.throws(() => j.participation.reserve(request.ref, 'owner-a', hash('policy-1'), 'deny', 11), /injected decision failure/i);
  assert.equal(j.participation.list(source.project, 12)[0].state, 'open');
  assert.equal(j.participation.list(source.project, 12)[0].decisions.length, 0);
  db.exec('DROP TRIGGER reject_decision');
  assert.equal(j.participation.reserve(request.ref, 'owner-a', hash('policy-1'), 'deny', 13).version, 2);
});

function createVersionOneDb(dir: string): void {
  const db = new DatabaseSync(path.join(dir, 'background.sqlite'));
  db.exec(`
    CREATE TABLE streams (stream TEXT PRIMARY KEY, cursor TEXT, done INTEGER NOT NULL DEFAULT 0, generation TEXT NOT NULL);
    CREATE TABLE import_passes (stream TEXT NOT NULL REFERENCES streams(stream), pass_id TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(stream,pass_id));
    CREATE TABLE current_imports (stream TEXT PRIMARY KEY REFERENCES streams(stream), pass_id TEXT NOT NULL,
      FOREIGN KEY(stream,pass_id) REFERENCES import_passes(stream,pass_id));
    PRAGMA user_version=1;
  `);
  db.close();
}

test('schema 1 migrates to schema 8 and repeated reopen keeps all required tables', () => {
  const dir = tempDir();
  createVersionOneDb(dir);
  const j = journal(dir);
  const db = rawDb(j);
  assert.equal(Number(db.prepare('PRAGMA user_version').get()?.user_version), 8);
  const tableNames = new Set(
    (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((row) => row.name),
  );
  for (const table of [
    'participation_heads',
    'participation_requests',
    'participation_decisions',
    'participation_deliveries',
    'schedule_snapshots',
    'claim_bindings',
    'claim_import_passes',
    'graph_page_receipts',
    'job_rules',
    'job_manual',
    'job_decisions',
    'job_current_decisions',
    'job_event_heads',
    'job_passes',
    'job_batch_receipts',
    'job_rule_heads',
    'job_event_admissions',
    'job_stream_coverage',
  ]) {
    assert.ok(tableNames.has(table));
  }
  closeJournal(j);
  const reopened = journal(dir);
  assert.equal(Number(rawDb(reopened).prepare('PRAGMA user_version').get()?.user_version), 8);
});

test('failed schema 2 to 5 migration rolls back version, tables, cursors, and active Task1 claim', () => {
  const dir = tempDir();
  const originalJournal = journal(dir);
  originalJournal.addSchedule({ id: 'schedule-1', revision: 1, enabled: true, firstDue: 60_000, periodMs: 60_000, timeZone: 'UTC' });
  const claim = originalJournal.claim('schedule-1', 60_000, 'timer')!;
  const stream = canonicalStreamKey('fixture-project', 'provider', 'account', 'fixture');
  const pass = originalJournal.beginImport(claim, stream);
  originalJournal.page(claim, stream, pass.passId, null, { records: [], nextCursor: 'cursor-1', done: false });
  closeJournal(originalJournal);

  const db = new DatabaseSync(path.join(dir, 'background.sqlite'));
  db.exec(
    'DROP TABLE graph_page_receipts; DROP TABLE claim_import_passes; DROP TABLE claim_bindings; DROP TABLE schedule_snapshots; DROP TABLE participation_deliveries; DROP TABLE participation_decisions; DROP TABLE participation_heads; DROP TABLE participation_requests; PRAGMA user_version=2;',
  );
  db.close();

  const prototype = DatabaseSync.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(prototype, 'exec')!;
  const originalExec = descriptor.value as (this: DatabaseSync, sql: string) => void;
  Object.defineProperty(prototype, 'exec', {
    ...descriptor,
    value: function (this: DatabaseSync, sql: string) {
      const result = originalExec.call(this, sql);
      if (sql.includes('CREATE TABLE IF NOT EXISTS participation_requests') && sql.includes('PRAGMA user_version=8')) {
        throw new Error('injected post-migration failure');
      }
      return result;
    },
  });
  try {
    assert.throws(() => new SqliteBackgroundJournal(dir), /injected post-migration failure/);
  } finally {
    Object.defineProperty(prototype, 'exec', descriptor);
  }

  const verify = new DatabaseSync(path.join(dir, 'background.sqlite'), { readOnly: true });
  assert.equal(Number(verify.prepare('PRAGMA user_version').get()?.user_version), 2);
  const tables = new Set(
    (verify.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((row) => row.name),
  );
  assert.equal(tables.has('participation_requests'), false);
  assert.equal(Number(verify.prepare('SELECT count(*) AS count FROM claims WHERE run_id=?').get(claim.runId)?.count), 1);
  assert.equal(verify.prepare('SELECT cursor FROM streams WHERE stream=?').get(stream)?.cursor, 'cursor-1');
  verify.close();

  const recovered = journal(dir);
  assert.equal(Number(rawDb(recovered).prepare('PRAGMA user_version').get()?.user_version), 8);
  assert.throws(() => recovered.finish(claim.runId, 'passed'), /generation/i);
});

test('schema 3 to 5 migration rejects a corrupt applying blocker before any write', () => {
  const dir = tempDir();
  const original = journal(dir);
  const request = original.participation.observe(source, 1, blocker(), 10)!;
  original.participation.reserve(request.ref, 'owner', hash('policy-1'), 'deny', 11);
  closeJournal(original);

  const file = path.join(dir, 'background.sqlite');
  const legacy = new DatabaseSync(file);
  const savedBlocker = legacy.prepare('SELECT blocker_json FROM participation_requests WHERE id=?').get(request.ref.id)?.blocker_json as
    string | undefined;
  assert.equal(typeof savedBlocker, 'string');
  legacy.exec(
    'DROP TABLE graph_page_receipts; DROP TABLE claim_import_passes; DROP TABLE claim_bindings; DROP TABLE schedule_snapshots; PRAGMA user_version=3;',
  );
  legacy.prepare('UPDATE participation_requests SET blocker_json=? WHERE id=?').run('null', request.ref.id);
  legacy.close();

  const before = fs.readFileSync(file);
  assert.throws(
    () => new SqliteBackgroundJournal(dir),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal((error as Error & { code?: string }).code, 'PARTICIPATION_BLOCKER_CORRUPT');
      return true;
    },
  );
  assert.deepEqual(fs.readFileSync(file), before);

  const restore = new DatabaseSync(file);
  restore.prepare('UPDATE participation_requests SET blocker_json=? WHERE id=?').run(savedBlocker!, request.ref.id);
  restore.close();
  const migrated = journal(dir);
  assert.equal(Number(rawDb(migrated).prepare('PRAGMA user_version').get()?.user_version), 8);
  assert.equal(migrated.participation.list(source.project, 12)[0].state, 'uncertain');
});
