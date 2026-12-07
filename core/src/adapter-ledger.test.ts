import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { AdapterJournal, AdapterJournalError, type AdapterJournalRecord } from './adapters/journal.js';
import { AdapterPolicyStore, adapterModeIntersection, type AdapterPolicyScope, type ProjectAdapterPolicy } from './adapters/policy.js';
import { canonical } from './adapters/schema.js';

function temp(t: test.TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-ledger-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function pendingRecord(key: string): Omit<AdapterJournalRecord, 'version'> {
  const input = { text: 'hello' };
  return {
    row: {
      key,
      seq: 1,
      state: 'dispatching',
      call: { connectionId: 'connection-1', revision: 'r1', operation: 'reply', input, intent: 'daily-reply' },
      context: { project: 'p1', source: 'owner', principalId: 'owner' },
      artifactIds: [],
    },
    inputHash: createHash('sha256').update(canonical(input), 'utf8').digest('hex'),
    config: {},
    digest: 'digest',
    policyEpoch: ['policy-1'],
    events: [],
    attempts: [{ method: 'execute', startedAt: new Date().toISOString() }],
    access: 'write',
    destination: 'account-1',
    capability: 'site.reply',
    packageId: 'reply-adapter',
    retry: { intervalMs: 1000, limit: 3, status: true, idempotency: 'key' },
  };
}

test('journal rejects non-string external identity metadata before public projection', (t) => {
  const dir = temp(t),
    journal = new AdapterJournal(dir, true);
  t.after(() => journal.close());
  for (const field of ['code', 'externalId', 'url', 'event.externalId'] as const) {
    const record = pendingRecord(randomUUID());
    record.row.call.intent = record.row.key;
    if (field === 'event.externalId')
      record.events = [
        { id: 'notice-1', kind: 'sent', canonical: '{}', at: new Date().toISOString(), externalId: { private: 'invalid' } as never },
      ];
    else record.row[field] = { private: 'invalid' } as never;
    assert.throws(() => journal.create(record), { code: 'JOURNAL_CORRUPT' });
  }
  assert.equal(journal.list().length, 0);
});

test('private owner diagnostics reject unknown fields and enums while legacy attempts remain readable', (t) => {
  const journal = new AdapterJournal(temp(t), true);
  t.after(() => journal.close());
  const legacy = journal.create(pendingRecord(randomUUID()));
  assert.equal(journal.get(legacy.row.key).attempts[0].ownerDiagnostic, undefined);
  const valid = { version: 1, phase: 'ready', startSent: false, osCode: 'EACCES', failure: 'OWNER_UNAVAILABLE' } as const;
  for (const diagnostic of [
    { ...valid, path: 'private' },
    { ...valid, phase: ['ready'] },
    { ...valid, osCode: 'private' },
    { ...valid, startSent: 'false' },
  ]) {
    const record = pendingRecord(randomUUID());
    record.row.call.intent = record.row.key;
    record.attempts[0].ownerDiagnostic = diagnostic as never;
    assert.throws(() => journal.create(record), { code: 'JOURNAL_CORRUPT' });
  }
  assert.equal(journal.list().length, 1);
});

test('owner diagnostics attach only to the same reserved active attempt at failure settlement', (t) => {
  let journal = new AdapterJournal(temp(t), true);
  t.after(() => journal.close());
  const diagnostic = { version: 1, phase: 'ready', startSent: false, failure: 'OWNER_UNAVAILABLE' } as const;
  const supplied = pendingRecord(randomUUID());
  supplied.attempts[0].ownerDiagnostic = diagnostic;
  assert.throws(() => journal.create(supplied), { code: 'JOURNAL_CORRUPT' });
  for (const mode of [
    'active',
    'finished',
    'no-active',
    'append',
    'changed-id',
    'changed-method',
    'changed-start',
    'new-result',
    'not-ended',
  ] as const) {
    const record = pendingRecord(randomUUID()),
      id = randomUUID();
    record.row.call.intent = record.row.key;
    record.attempts[0].id = id;
    record.activeAttemptId = id;
    if (mode === 'finished') {
      record.attempts[0].endedAt = new Date().toISOString();
      record.attempts[0].code = 'EXIT';
      delete record.activeAttemptId;
    }
    if (mode === 'no-active') delete record.activeAttemptId;
    journal.create(record);
    const current = journal.get(record.row.key),
      attempt = current.attempts[0];
    if (mode === 'append')
      current.attempts.push({
        id: randomUUID(),
        method: 'status',
        startedAt: new Date().toISOString(),
        endedAt: new Date().toISOString(),
        code: 'EXIT',
        ownerDiagnostic: diagnostic,
      });
    else {
      attempt.ownerDiagnostic = diagnostic;
      attempt.endedAt = new Date().toISOString();
      attempt.code = 'OWNER_UNAVAILABLE';
      delete current.activeAttemptId;
      if (mode === 'changed-id') attempt.id = randomUUID();
      if (mode === 'changed-method') attempt.method = 'status';
      if (mode === 'changed-start') attempt.startedAt = 'changed';
      if (mode === 'new-result') attempt.result = 'unknown';
      if (mode === 'not-ended') delete attempt.endedAt;
    }
    if (mode === 'active') {
      journal.save(current);
      assert.deepEqual(journal.get(record.row.key).attempts[0].ownerDiagnostic, diagnostic);
      for (const field of ['id', 'method', 'startedAt', 'endedAt', 'code', 'result'] as const) {
        const changed = journal.get(record.row.key);
        Object.assign(changed.attempts[0], { [field]: field === 'method' ? 'status' : field === 'id' ? randomUUID() : 'changed' });
        assert.throws(() => journal.save(changed), { code: 'JOURNAL_CORRUPT' }, field);
      }
    } else assert.throws(() => journal.save(current), { code: 'JOURNAL_CORRUPT' }, mode);
  }
  const root = journal.root;
  journal.close();
  journal = new AdapterJournal(path.dirname(root), true);
  assert.ok(
    journal.list().some((record) => record.attempts[0].ownerDiagnostic !== undefined),
    'valid historical metadata remains readable',
  );
});

test('native WRITE ref can be attached only to a currently active explicitly unissued write attempt', (t) => {
  const dir = temp(t),
    journal = new AdapterJournal(dir, true);
  t.after(() => journal.close());
  for (const mode of ['active', 'legacy', 'issued', 'finished', 'inactive', 'read'] as const) {
    const key = randomUUID(),
      record = pendingRecord(key),
      attemptId = randomUUID();
    record.row.call.intent = key;
    record.attempts = [
      {
        id: attemptId,
        method: 'execute',
        startedAt: new Date().toISOString(),
        ...(mode === 'legacy' ? {} : { mayHaveSent: mode === 'issued' }),
      },
    ];
    if (mode !== 'inactive') record.activeAttemptId = attemptId;
    if (mode === 'finished') record.attempts[0].endedAt = new Date().toISOString();
    if (mode === 'read') record.access = 'read';
    journal.create(record);
    const current = journal.get(key);
    current.attempts[0].nativeWriteRef = { profileId: randomUUID(), attemptId: randomUUID(), ownerId: randomUUID() };
    if (mode === 'active') journal.save(current);
    else
      assert.throws(
        () => journal.save(current),
        (error) => error instanceof AdapterJournalError && error.code === 'JOURNAL_CORRUPT',
      );
  }
});

test('native WRITE ref cannot enter through create or an appended attempt but correctly attached history reopens', (t) => {
  const dir = temp(t);
  let journal = new AdapterJournal(dir, true);
  const ref = { profileId: randomUUID(), attemptId: randomUUID(), ownerId: randomUUID() };
  for (const issued of [false, true]) {
    const record = pendingRecord(randomUUID());
    record.row.call.intent = record.row.key;
    record.attempts = [
      {
        id: randomUUID(),
        method: 'execute',
        startedAt: new Date().toISOString(),
        mayHaveSent: issued,
        nativeWriteRef: ref,
        ...(issued ? { endedAt: new Date().toISOString(), result: 'succeeded' } : {}),
      },
    ];
    record.activeAttemptId = issued ? undefined : record.attempts[0].id;
    assert.throws(() => journal.create(record), { code: 'JOURNAL_CORRUPT' });
  }
  assert.equal(journal.list().length, 0);
  const record = pendingRecord(randomUUID());
  record.row.call.intent = record.row.key;
  record.attempts = [];
  journal.create(record);
  const current = journal.get(record.row.key);
  current.attempts.push({
    id: randomUUID(),
    method: 'execute',
    startedAt: new Date().toISOString(),
    mayHaveSent: false,
    nativeWriteRef: ref,
  });
  current.activeAttemptId = current.attempts[0].id;
  assert.throws(() => journal.save(current), { code: 'JOURNAL_CORRUPT' });
  assert.equal(journal.get(record.row.key).attempts.length, 0);
  const completedAppend = structuredClone(current);
  completedAppend.attempts[0].mayHaveSent = true;
  completedAppend.attempts[0].endedAt = new Date().toISOString();
  completedAppend.attempts[0].result = 'succeeded';
  delete completedAppend.activeAttemptId;
  assert.throws(() => journal.save(completedAppend), { code: 'JOURNAL_CORRUPT' });
  assert.equal(journal.get(record.row.key).attempts.length, 0);
  delete current.attempts[0].nativeWriteRef;
  journal.save(current);
  const prepared = journal.get(record.row.key);
  prepared.attempts[0].nativeWriteRef = ref;
  journal.save(prepared);
  const completed = journal.get(record.row.key);
  completed.attempts[0].mayHaveSent = true;
  completed.attempts[0].endedAt = new Date().toISOString();
  completed.attempts[0].result = 'succeeded';
  delete completed.activeAttemptId;
  completed.row.state = 'succeeded';
  journal.save(completed);
  journal.close();
  journal = new AdapterJournal(dir, true);
  t.after(() => journal.close());
  assert.deepEqual(journal.get(record.row.key).attempts[0].nativeWriteRef, ref);
  assert.equal(journal.get(record.row.key).row.state, 'succeeded');
});

test('adapter journal requires the authorized host and serializes profile writers', (t) => {
  const dir = temp(t);
  assert.throws(
    () => new AdapterJournal(dir, false),
    (e: unknown) => e instanceof AdapterJournalError && e.code === 'SERVICE_UNAVAILABLE',
  );
  const first = new AdapterJournal(dir, true);
  t.after(() => first.close());
  assert.throws(
    () => new AdapterJournal(dir, true),
    (e: unknown) => e instanceof AdapterJournalError && e.code === 'PROFILE_BUSY',
  );
  const worker = path.resolve('src/adapters/testing/worker.ts');
  const child = spawnSync(process.execPath, ['--import', 'tsx', worker, 'lock-probe', dir], { cwd: process.cwd(), encoding: 'utf8' });
  assert.equal(child.status, 2);
  assert.match(child.stdout, /PROFILE_BUSY/);
});

test('adapter journal recovers dispatching as unknown with unverified local stop and refuses corrupt history', (t) => {
  const dir = temp(t);
  const journal = new AdapterJournal(dir, true);
  const key = '23456789-abcd-4abc-8def-0123456789ab';
  journal.create(pendingRecord(key));
  journal.close();
  const recovered = new AdapterJournal(dir, true);
  t.after(() => recovered.close());
  const row = recovered.get(key);
  assert.equal(row.row.state, 'unknown');
  assert.equal(row.row.code, 'OUTCOME_UNKNOWN');
  assert.equal(row.attempts[0]?.localStop, 'unverified');
  recovered.close();
  fs.writeFileSync(path.join(dir, 'adapters', 'operations', `${key}.json`), '{broken');
  assert.throws(
    () => new AdapterJournal(dir, true),
    (e: unknown) => e instanceof AdapterJournalError && e.code === 'JOURNAL_CORRUPT',
  );
});

test('startup scan rejects duplicate persistent intent tuples but keeps separate principals distinct', (t) => {
  const dir = temp(t);
  const journal = new AdapterJournal(dir, true);
  const keyA = '23456789-abcd-4abc-8def-0123456789ab';
  const keyB = '3456789a-bcde-4abc-8def-0123456789ab';
  journal.create(pendingRecord(keyA));
  journal.close();
  const source = path.join(dir, 'adapters', 'operations', `${keyA}.json`);
  const duplicate = JSON.parse(fs.readFileSync(source, 'utf8')) as AdapterJournalRecord;
  duplicate.row.key = keyB;
  fs.writeFileSync(path.join(dir, 'adapters', 'operations', `${keyB}.json`), JSON.stringify(duplicate));
  assert.throws(
    () => new AdapterJournal(dir, true),
    (error: unknown) => error instanceof AdapterJournalError && error.code === 'JOURNAL_CORRUPT',
  );

  const independent = temp(t);
  const secondJournal = new AdapterJournal(independent, true);
  const sameIntentDifferentPrincipal = pendingRecord(keyA);
  sameIntentDifferentPrincipal.row.context.principalId = 'agent-2';
  secondJournal.create(pendingRecord(keyA));
  secondJournal.create({ ...sameIntentDifferentPrincipal, row: { ...sameIntentDifferentPrincipal.row, key: keyB } });
  assert.equal(secondJournal.list().length, 2);
  secondJournal.close();
});

test('journal staging rename failure preserves prior record and never deletes foreign staging files', (t) => {
  const dir = temp(t);
  const journal = new AdapterJournal(dir, true);
  const key = '23456789-abcd-4abc-8def-0123456789ab';
  const created = journal.create(pendingRecord(key));
  const before = fs.readFileSync(path.join(dir, 'adapters', 'operations', `${key}.json`));
  const originalRename = fs.renameSync;
  let inject = true;
  Object.defineProperty(fs, 'renameSync', {
    configurable: true,
    value: ((from: fs.PathLike, to: fs.PathLike) => {
      if (inject && String(to).endsWith(`${key}.json`)) {
        inject = false;
        const error = new Error('injected EIO') as NodeJS.ErrnoException;
        error.code = 'EIO';
        throw error;
      }
      return originalRename(from, to);
    }) as typeof fs.renameSync,
  });
  try {
    created.row.state = 'failed';
    assert.throws(() => journal.save(created));
  } finally {
    Object.defineProperty(fs, 'renameSync', { configurable: true, value: originalRename });
  }
  assert.deepEqual(fs.readFileSync(path.join(dir, 'adapters', 'operations', `${key}.json`)), before);
  const staging = path.join(dir, 'adapters', 'staging');
  assert.deepEqual(fs.readdirSync(staging), []);
  const foreign = path.join(staging, 'foreign.tmp');
  fs.writeFileSync(foreign, 'foreign');
  journal.close();
  const reopened = new AdapterJournal(dir, true);
  assert.equal(reopened.get(key).row.state, 'unknown');
  assert.equal(fs.readFileSync(foreign, 'utf8'), 'foreign');
  reopened.close();
});

test('policy intersects scopes, defaults a write scope to ask, and Automatic accepts new inputs unless narrowed', (t) => {
  const dir = temp(t);
  const store = new AdapterPolicyStore(dir);
  const project = 'C:/work/project';
  const base = {
    connectionId: 'c1',
    revision: 'r1',
    destination: 'site-a',
    operation: 'reply',
    capability: 'site.reply',
  };
  const rights: AdapterPolicyScope[] = [{ ...base, mode: 'ask' }];
  const policy: ProjectAdapterPolicy = {
    version: 1,
    epoch: 1,
    git: {},
    trade: [],
  };
  store.write(project, policy);
  assert.equal(store.evaluate(project, rights, base, undefined, { text: 'one' }).mode, 'ask');
  policy.epoch++;
  rights[0] = { ...base, mode: 'automatic' };
  store.write(project, policy);
  assert.equal(store.evaluate(project, rights, base, undefined, { text: 'one' }).mode, 'automatic');
  assert.equal(store.evaluate(project, rights, base, 'ask', { text: 'new input' }).mode, 'ask');
  policy.epoch++;
  rights[0] = { ...base, mode: 'automatic', allowedInputs: [{ text: 'one' }] };
  store.write(project, policy);
  assert.equal(store.evaluate(project, rights, base, undefined, { text: 'one' }).allowed, true);
  assert.equal(store.evaluate(project, rights, base, undefined, { text: 'two' }).code, 'INPUT_NOT_ALLOWED');
  assert.equal(adapterModeIntersection(['automatic', 'ask', 'forbidden']), 'forbidden');
});
