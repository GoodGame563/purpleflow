import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { canonical } from './adapters/schema.js';
import type { AdapterOperationRow, Json } from './model/adapters.js';
import type { JobApplicationMaterial, JobPreparedApplication } from './model/job-search-applications.js';
import type { JobSourceAuthority } from './model/job-search-source-authority.js';
import type { JobSourceRecord, JobSourceQualificationReceipt } from './model/job-search-source-workspace.js';
import { controlApplyMaterial, controlApplicationTarget, CONTROL_APPLY } from './services/job-control-apply-contract.js';
import { readControlApplyReceipt } from './services/job-control-recipient.js';
import { JobControlApplyHost } from './services/job-control-apply-host.js';
import type { JobSourceHost } from './services/job-source-host.js';
const stringify = (value: unknown) => canonical(value as Json);
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

function recipient(t: test.TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'job-control-readback-'));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  fs.mkdirSync(path.join(root, 'acks'));
  fs.mkdirSync(path.join(root, 'attempts'));
  const key = randomUUID(),
    attemptId = randomUUID(),
    inputDigest = hash('exact synthetic payload');
  const vacancy = { id: 'control-qualification-probe', version: 'v1' };
  const target = [CONTROL_APPLY.providerId, CONTROL_APPLY.accountId, vacancy.id];
  const at = new Date().toISOString();
  const ack = {
    version: 1,
    key,
    providerId: target[0],
    accountId: target[1],
    destination: CONTROL_APPLY.destination,
    vacancy,
    target: { providerId: target[0], accountId: target[1], vacancyId: target[2] },
    inputDigest,
    externalId: 'control-app-' + hash(stringify(target)),
    acceptedAt: at,
  };
  const ackFile = path.join(root, 'acks', hash(key) + '.json');
  fs.writeFileSync(ackFile, stringify(ack));
  const start = { version: 1, id: attemptId, key, inputDigest, vacancyId: vacancy.id, attemptedAt: at };
  const startFile = path.join(root, 'attempts', attemptId + '.json');
  fs.writeFileSync(startFile, stringify(start));
  const db = new DatabaseSync(path.join(root, 'recipient.sqlite3'));
  db.exec(
    'PRAGMA user_version=1; CREATE TABLE effects (key TEXT,target TEXT,input_digest TEXT,ack_json TEXT); CREATE TABLE execute_attempts(seq INTEGER PRIMARY KEY,attempt_id TEXT,key TEXT,input_digest TEXT,vacancy_id TEXT,disposition TEXT,attempted_at TEXT)',
  );
  db.prepare('INSERT INTO effects VALUES (?,?,?,?)').run(key, stringify(target), inputDigest, stringify(ack));
  db.prepare('INSERT INTO execute_attempts VALUES (1,?,?,?,?,?,?)').run(attemptId, key, inputDigest, vacancy.id, 'accepted', at);
  db.close();
  return { root, key, inputDigest, vacancy, ack, ackFile, start, startFile, dbFile: path.join(root, 'recipient.sqlite3') };
}

test('independent recipient proof binds exact key, account, target, payload, ACK, committed acceptance and start', (t) => {
  const f = recipient(t);
  const filesBefore = fs.readdirSync(f.root);
  const proof = readControlApplyReceipt(f.root, f.key, f.inputDigest, f.vacancy);
  assert.equal(proof.externalId, f.ack.externalId);
  assert.equal(proof.targetAttempts, 1);
  assert.equal(proof.keyAttempts, 1);
  assert.equal(proof.committedAttempts, 1);
  assert.deepEqual(fs.readdirSync(f.root), filesBefore, 'Readback never creates a receipt/database sidecar');
  assert.throws(() => readControlApplyReceipt(f.root, f.key, hash('other payload'), f.vacancy));
  assert.throws(() => readControlApplyReceipt(f.root, f.key, f.inputDigest, { ...f.vacancy, version: 'other' }));
});

test('ACK or accepted/start corruption cannot certify a write', (t) => {
  for (const change of ['account', 'extra', 'missing-start', 'changed-start', 'second-acceptance'] as const) {
    const f = recipient(t);
    if (change === 'account') fs.writeFileSync(f.ackFile, stringify({ ...f.ack, accountId: 'other-account' }));
    if (change === 'extra') fs.writeFileSync(f.ackFile, stringify({ ...f.ack, unexpected: 'private' }));
    if (change === 'missing-start') fs.unlinkSync(f.startFile);
    if (change === 'changed-start') fs.writeFileSync(f.startFile, stringify({ ...f.start, inputDigest: hash('changed') }));
    if (change === 'second-acceptance') {
      const db = new DatabaseSync(f.dbFile);
      db.exec(
        'INSERT INTO execute_attempts SELECT 2,attempt_id,key,input_digest,vacancy_id,disposition,attempted_at FROM execute_attempts',
      );
      db.close();
    }
    assert.throws(() => readControlApplyReceipt(f.root, f.key, f.inputDigest, f.vacancy), Error, change);
  }
});

test('starts without committed provider admission and foreign receipts are not absence/success proof', (t) => {
  const f = recipient(t);
  const db = new DatabaseSync(f.dbFile);
  db.exec('DELETE FROM execute_attempts');
  db.close();
  assert.throws(() => readControlApplyReceipt(f.root, f.key, f.inputDigest, f.vacancy));
  assert.throws(() => readControlApplyReceipt(f.root, randomUUID(), f.inputDigest, f.vacancy));
});

test('material projection sends selected representation only and rejects unsafe/bounded fields', () => {
  const material: JobApplicationMaterial = {
    reference: { id: randomUUID(), version: 1 },
    documentHash: 'a'.repeat(64),
    representation: { format: 'fields', fields: { summary: 'Selected summary', custom: 'Owner field' } },
  };
  assert.deepEqual(controlApplyMaterial(material), { format: 'fields', content: '{"custom":"Owner field","summary":"Selected summary"}' });
  assert.equal(controlApplyMaterial({ ...material, representation: { format: 'markdown', text: 'Saved text' } }).content, 'Saved text');
  for (const fields of [JSON.parse('{"__proto__":"denied"}'), { constructor: 'denied' }, { oversized: 'x'.repeat(16 * 1024 + 1) }])
    assert.throws(() => controlApplyMaterial({ ...material, representation: { format: 'fields', fields } }));
  assert.equal(
    controlApplicationTarget('control-success'),
    hash(stringify([CONTROL_APPLY.providerId, CONTROL_APPLY.accountId, 'control-success'])),
  );
});

test('host qualification lookup never probes, explicit action keeps one immutable intent and stale selection refuses dispatch', async () => {
  const projectId = randomUUID(),
    root = 'D:/controlled-project';
  const source = { id: randomUUID(), version: 1 };
  const candidate = {
    root,
    descriptorHash: 'b'.repeat(64),
    descriptor: {},
    contour: 'control',
    option: { optionId: 'a'.repeat(64), identity: { projectId, source, connectionId: randomUUID(), revision: 'r1', operationId: 'apply' } },
  } as unknown as ReturnType<JobSourceHost['selectedApply']>;
  const issued: { intent: string; input: Json; association: unknown }[] = [];
  let current = true;
  const host = new JobControlApplyHost({
    members: () => ({ getMembers: () => ({ members: [{ root }] }), verifyMember: () => undefined }) as never,
    sources: () =>
      ({
        selectedApply: () => {
          if (!current) throw new Error('PRIVATE_REMOVED_PATH');
          return candidate;
        },
      }) as never,
    adapters: () =>
      ({
        readNativeWriteProof: () => null,
        submitControlProbe: async (_root: string, call: { intent: string; input: Json }, association: unknown) => {
          issued.push({ ...call, association });
          return { state: 'ask' };
        },
      }) as never,
  });
  assert.equal(host.lookup(projectId, candidate).state, 'unavailable');
  assert.equal(host.lookup(projectId, candidate).state, 'unavailable');
  assert.equal(issued.length, 0);
  assert.equal((await host.qualify(projectId, candidate)).state, 'unavailable');
  assert.equal((await host.qualify(projectId, candidate)).state, 'unavailable');
  assert.equal(issued.length, 2, 'Only the explicit action reaches the existing idempotent 05 submit');
  assert.deepEqual(issued[0], issued[1], 'The service sees the exact same original intent and association');
  assert.equal((issued[0].input as { vacancy: { id: string } }).vacancy.id, CONTROL_APPLY.probeVacancy);
  current = false;
  await assert.rejects(host.qualify(projectId, candidate));
  assert.equal(issued.length, 2);
  assert.equal(JSON.stringify(host.lookup(projectId, candidate)).includes('PRIVATE_'), false);
});

test('managed raw write is unavailable before probe association while an ordinary generic connection stays ordinary', () => {
  const projectId = randomUUID(),
    root = 'D:/controlled-project';
  let managed = true;
  const host = new JobControlApplyHost({
    members: () => ({ getMembers: () => ({ members: [{ root }, { root: 'D:/second-member' }] }), verifyMember: () => undefined }) as never,
    sources: () => {
      throw new Error('No source read is required for an ordinary connection');
    },
    adapters: () =>
      ({
        jobSourceConnection: () => ({
          preview: { manifest: { id: managed ? CONTROL_APPLY.packageId : 'generic', operations: [], files: [] }, fileHashes: [] },
        }),
      }) as never,
  });
  const context = { project: projectId, source: 'owner' as const, principalId: 'owner' };
  const call = { connectionId: randomUUID(), revision: 'r1', operation: 'apply', intent: 'raw-control', input: {} };
  assert.throws(() => host.targets.entry!(context, call));
  managed = false;
  assert.equal(host.targets.entry!(context, call), undefined, 'Generic multi-member projects do not inherit control restrictions');
});

test('application port binds only retained selected materials, rechecks stored pins and keeps reconciliation after qualification loss', async () => {
  // Trusted source/receipt/adapter ports are injected here. This is not Native or recipient qualification proof.
  const projectId = randomUUID(),
    root = 'D:/controlled-project';
  const source: JobSourceRecord = {
    id: randomUUID(),
    version: 1,
    address: CONTROL_APPLY.destination,
    desiredOperations: ['search', 'apply'],
    existingConnectionId: null,
  };
  const identity = {
    projectId,
    source: { id: source.id, version: 1 },
    connectionId: randomUUID(),
    revision: 'r1',
    epoch: 1,
    packageDigest: CONTROL_APPLY.packageDigest,
    configHash: 'c'.repeat(64),
    policyEpoch: 1,
    trustEpoch: 1,
    destination: CONTROL_APPLY.destination,
    host: 'control.jobs.harness.invalid',
    account: {
      providerId: CONTROL_APPLY.providerId,
      accountId: CONTROL_APPLY.accountId,
      verification: { kind: 'verified' as const, basis: 'host-provisioned-control-recipient-v1', evidenceRefs: ['control:fixture'] },
    },
    operation: 'apply' as const,
    operationId: 'apply',
    capability: 'site.apply',
    access: 'write' as const,
    logicalSourceId: 'harness-control-applications',
    streamId: 'applications',
    normalizerVersion: 'harness-job-application-v1',
  };
  const candidate = {
    root,
    descriptorHash: 'd'.repeat(64),
    descriptor: {},
    contour: 'control',
    option: { optionId: 'e'.repeat(64), identity, operation: 'apply', state: 'available' },
  } as unknown as ReturnType<JobSourceHost['selectedApply']>;
  const receipt: JobSourceQualificationReceipt = {
    id: 'f'.repeat(64),
    identity,
    contour: 'control',
    checkedAt: new Date().toISOString(),
    evidenceRefs: ['control:accepted'],
  };
  const vacancy = {
    reference: { sourceId: 'harness-control-vacancies', accountId: 'control-public', id: 'control-success', version: 'v1' },
    title: 'Control job',
    text: 'Synthetic',
    company: 'Control',
    location: 'Local',
    employment: 'Test',
  };
  const material: JobApplicationMaterial = {
    reference: { id: randomUUID(), version: 1 },
    documentHash: 'a'.repeat(64),
    representation: { format: 'fields', fields: { summary: 'Selected summary' } },
  };
  let retained: JobPreparedApplication | null = null,
    qualified = true,
    submits = 0,
    acts = 0;
  const rows: {
    key: string;
    seq: number;
    state: 'unknown';
    context: { project: string; source: 'owner'; principalId: string };
    call: { intent: string };
    artifactIds: [];
  }[] = [];
  const host = new JobControlApplyHost({
    members: () => ({ getMembers: () => ({ members: [{ root }] }), verifyMember: () => undefined }) as never,
    sources: () =>
      ({ selectedApply: () => candidate, listSourceOptions: async () => ({ state: 'ready', options: [candidate.option] }) }) as never,
    adapters: () =>
      ({
        jobSourceConnection: () => ({ record: { rights: [{ operation: 'apply', capability: 'site.apply', mode: 'automatic' }] } }),
        submit: async (_root: string, call: unknown) => {
          submits++;
          const row = {
            key: randomUUID(),
            seq: 1,
            state: 'unknown' as const,
            context: { project: projectId, source: 'owner' as const, principalId: 'owner' },
            call,
            artifactIds: [],
          };
          rows.push(row as never);
          return row;
        },
        history: async () => rows,
        action: async () => {
          acts++;
          return rows[0];
        },
      }) as never,
    records: async () => [source],
    vacancy: async () => vacancy,
    authority: () =>
      ({
        workspaceRevision: 1,
        source,
        selection: { kind: 'selection', source: identity.source, operation: 'apply', optionId: candidate.option.optionId, identity },
        qualification: receipt,
        prepared: retained
          ? {
              intent: retained.intent,
              fingerprint: retained.fingerprint,
              bindingHash: retained.bindingHash,
              source: identity.source,
              optionId: retained.option.id,
              targetKey: retained.targetKey,
              vacancy: retained.vacancy.reference,
            }
          : null,
      }) as JobSourceAuthority,
    prepared: (_id, request) => {
      if (!retained || request.intent !== retained.intent || request.bindingHash !== retained.bindingHash) return null;
      const { title: _title, ...option } = retained.option;
      return {
        fingerprint: retained.fingerprint,
        bindingHash: retained.bindingHash,
        option,
        vacancy: retained.vacancy.reference,
        targetKey: retained.targetKey,
      };
    },
  });
  host.lookup = () =>
    qualified ? { state: 'qualified', receipt } : { state: 'unavailable', reason: 'Expired control evidence', manualStep: null };
  const options = await host.applications.listOptions(projectId);
  assert.equal(options.length, 1);
  const bound = await host.applications.bind(projectId, {
    source: identity.source,
    optionId: options[0].id,
    vacancy,
    resume: material,
    letter: null,
  });
  assert.deepEqual(bound.binding.input, {
    vacancy: { id: 'control-success', version: 'v1' },
    resume: { format: 'fields', content: '{"summary":"Selected summary"}' },
  });
  for (const bad of ['NUL\0text', '\ud800', '\udfff', 'high\ud800x', 'low\udc00x']) {
    const representations: JobApplicationMaterial['representation'][] = [
      { format: 'markdown', text: bad },
      { format: 'fields', fields: { summary: bad } },
      { format: 'fields', fields: { [bad]: 'Synthetic value' } },
    ];
    for (const representation of representations) {
      const invalid = { ...material, representation };
      for (const materials of [
        { resume: invalid, letter: null },
        { resume: material, letter: invalid },
      ]) {
        await assert.rejects(
          host.applications.bind(projectId, {
            source: identity.source,
            optionId: options[0].id,
            vacancy,
            ...materials,
          }),
          /JOB_TARGET_UNAVAILABLE/,
        );
      }
    }
  }
  assert.equal(submits, 0, 'Invalid material never returns a binding or invokes submit');
  assert.notEqual(bound.targetKey, controlApplicationTarget('control-success'), 'Workspace target reference is project-scoped');
  retained = {
    id: randomUUID(),
    intent: 'stored-control-application',
    createdAt: new Date().toISOString(),
    fingerprint: 'b'.repeat(64),
    ...bound,
    bindingHash: hash(stringify(bound.binding)),
    vacancy,
    resume: material,
    letter: null,
    resumeTemplate: null,
  };
  await host.applications.submit(projectId, retained);
  assert.equal(submits, 1);
  await assert.rejects(
    host.applications.submit(projectId, {
      ...retained,
      binding: { ...retained.binding, input: { vacancy: { id: 'control-status-unavailable', version: 'v1' } } },
    }),
  );
  assert.equal(submits, 1);
  await assert.rejects(
    host.applications.bind(projectId, {
      source: identity.source,
      optionId: options[0].id,
      vacancy: { ...vacancy, reference: { ...vacancy.reference, id: CONTROL_APPLY.probeVacancy } },
      resume: material,
      letter: null,
    }),
  );
  qualified = false;
  await assert.rejects(host.applications.submit(projectId, retained));
  assert.equal(submits, 1);
  assert.equal((await host.applications.listOperations(projectId, [retained.intent])).length, 1);
  await host.applications.act(projectId, rows[0].key, 1, 'reconcile');
  assert.equal(acts, 1);
  await assert.rejects(host.applications.act(projectId, rows[0].key, 1, 'approve'));
  assert.equal(acts, 1);
});

function historicalApplications() {
  const projectId = randomUUID();
  let members = [{ root: 'D:/synthetic-member-a' }];
  const invalidRoots = new Set<string>();
  const verified: string[] = [],
    historyReads: string[] = [];
  const actions: { root: string; key: string; seq: number; action: string }[] = [];
  const hooks: { history?: () => Promise<void> } = {};
  const call = {
    connectionId: 'original-connection',
    revision: 'original-revision',
    operation: 'apply',
    intent: 'original-intent',
    input: { vacancy: { id: 'control-success', version: 'v1' } },
  };
  const owner: AdapterOperationRow = {
    key: 'original-key',
    seq: 1,
    state: 'unknown',
    call,
    context: { project: projectId, source: 'owner', principalId: 'owner' },
    artifactIds: [],
  };
  let rows = [owner],
    preparedReads = 0;
  const host = new JobControlApplyHost({
    members: () =>
      ({
        getMembers: (id: string) => {
          if (id !== projectId) throw Error('Foreign project');
          return { projectId, version: 1, members };
        },
        verifyMember: (member: { root: string }) => {
          verified.push(member.root);
          if (invalidRoots.has(member.root)) throw Error('SYNTHETIC_PRIVATE_IDENTITY');
        },
      }) as never,
    adapters: () =>
      ({
        history: async (root: string) => {
          historyReads.push(root);
          await hooks.history?.();
          return rows;
        },
        action: async (root: string, key: string, seq: number, action: string) => {
          actions.push({ root, key, seq, action });
          return rows.find((row) => row.key === key)!;
        },
      }) as never,
    sources: () => {
      throw Error('History must not qualify a new target');
    },
    prepared: (id, request) => {
      preparedReads++;
      const { intent, ...binding } = call;
      return id === projectId && request.intent === intent && request.bindingHash === hash(stringify(binding)) ? ({} as never) : null;
    },
  });
  return {
    host,
    projectId,
    owner,
    actions,
    hooks,
    verified,
    historyReads,
    invalidRoots,
    members: (value: { root: string }[]) => {
      members = value;
    },
    rows: (value: AdapterOperationRow[]) => {
      rows = value;
    },
    preparedReads: () => preparedReads,
  };
}

test('adding or reordering current members preserves owner history/reconcile without enabling approve', async () => {
  const f = historicalApplications();
  assert.deepEqual(await f.host.applications.listOperations(f.projectId, [f.owner.call.intent]), [f.owner]);
  f.members([{ root: 'D:/synthetic-member-b' }, { root: 'D:/synthetic-member-a' }]);
  assert.deepEqual(await f.host.applications.listOperations(f.projectId, [f.owner.call.intent]), [f.owner]);
  await f.host.applications.act(f.projectId, f.owner.key, f.owner.seq, 'reconcile');
  await f.host.applications.act(f.projectId, f.owner.key, f.owner.seq, 'deny');
  assert.deepEqual(
    f.actions.map((row) => [row.root, row.key, row.action]),
    [
      ['D:/synthetic-member-b', f.owner.key, 'reconcile'],
      ['D:/synthetic-member-b', f.owner.key, 'deny'],
    ],
  );
  assert.ok(f.verified.includes('D:/synthetic-member-a') && f.verified.includes('D:/synthetic-member-b'));
  await assert.rejects(f.host.applications.act(f.projectId, f.owner.key, f.owner.seq, 'approve'), /JOB_TARGET_UNAVAILABLE/);
  assert.equal(f.actions.length, 2);
  await assert.rejects(f.host.applications.listOperations('foreign-project', [f.owner.call.intent]), /JOB_TARGET_UNAVAILABLE/);
});

test('only the exact original owner context is projected or selected for an action with a colliding intent', async () => {
  const f = historicalApplications();
  const foreign: AdapterOperationRow[] = [
    { ...f.owner, key: 'stage-key', context: { project: f.projectId, source: 'stage', principalId: 'harness', runId: 'run' } },
    { ...f.owner, key: 'agent-key', context: { project: f.projectId, source: 'agent', principalId: 'agent' } },
    { ...f.owner, key: 'other-owner', context: { project: f.projectId, source: 'owner', principalId: 'other-owner' } },
    { ...f.owner, key: 'other-project', context: { ...f.owner.context, project: 'foreign-project' } },
    { ...f.owner, key: 'extra-owner-context', context: { ...f.owner.context, runId: 'unexpected-owner-run' } },
  ];
  f.rows([...foreign, f.owner]);
  assert.deepEqual(await f.host.applications.listOperations(f.projectId, [f.owner.call.intent]), [f.owner]);
  const before = f.preparedReads();
  for (const row of foreign)
    await assert.rejects(f.host.applications.act(f.projectId, row.key, row.seq, 'reconcile'), /JOB_TARGET_UNAVAILABLE/);
  assert.equal(f.actions.length, 0);
  assert.equal(f.preparedReads(), before);
  f.rows([foreign[0]]);
  assert.deepEqual(await f.host.applications.listOperations(f.projectId, [f.owner.call.intent]), []);
  await assert.rejects(f.host.applications.act(f.projectId, foreign[0].key, 1, 'reconcile'));
  f.rows([f.owner]);
  await f.host.applications.act(f.projectId, f.owner.key, 1, 'reconcile');
  assert.equal(f.actions.length, 1);
  f.rows([f.owner, { ...f.owner }]);
  await assert.rejects(f.host.applications.act(f.projectId, f.owner.key, 1, 'reconcile'));
  assert.equal(f.actions.length, 1, 'An ambiguous key is never chosen arbitrarily');
});

test('history and action recheck every current physical member after awaits and retain exact binding checks', async () => {
  const f = historicalApplications();
  f.hooks.history = async () => {
    f.hooks.history = undefined;
    f.members([]);
  };
  await assert.rejects(f.host.applications.listOperations(f.projectId, [f.owner.call.intent]));
  f.members([{ root: 'D:/synthetic-member-a' }, { root: 'D:/synthetic-member-b' }]);
  f.hooks.history = async () => {
    f.hooks.history = undefined;
    f.invalidRoots.add('D:/synthetic-member-b');
  };
  await assert.rejects(f.host.applications.act(f.projectId, f.owner.key, 1, 'reconcile'), /JOB_TARGET_UNAVAILABLE/);
  assert.equal(f.actions.length, 0);
  f.invalidRoots.clear();
  f.hooks.history = async () => {
    f.hooks.history = undefined;
    f.members([{ root: 'D:/synthetic-member-b' }]);
  };
  await f.host.applications.act(f.projectId, f.owner.key, 1, 'reconcile');
  assert.equal(f.actions[0].root, 'D:/synthetic-member-b', 'Action resolves a current authorized context, not a removed root');
  f.rows([{ ...f.owner, call: { ...f.owner.call, input: { changed: 'not-stored-binding' } } }]);
  await assert.rejects(f.host.applications.act(f.projectId, f.owner.key, 1, 'reconcile'));
  assert.equal(f.actions.length, 1);
});

test('material Unicode matches the parser for Markdown, fields values and keys without rejecting valid pairs', () => {
  const base = { reference: { id: 'material', version: 1 }, documentHash: 'a'.repeat(64) };
  for (const invalid of ['\0', '\ud800', '\udc00', 'prefix\ud800tail', '\udffftext']) {
    for (const representation of [
      { format: 'markdown' as const, text: invalid },
      { format: 'fields' as const, fields: { summary: invalid } },
      { format: 'fields' as const, fields: { [invalid]: 'Synthetic text' } },
    ])
      assert.throws(() => controlApplyMaterial({ ...base, representation }), /JOB_TARGET_UNAVAILABLE/);
  }
  for (const valid of ['', 'Строка\nс переносом', 'Astral \u{1F600}\u{10000}\u{10FFFF}']) {
    assert.equal(controlApplyMaterial({ ...base, representation: { format: 'markdown', text: valid } }).content, valid);
    assert.equal(
      controlApplyMaterial({ ...base, representation: { format: 'fields', fields: { summary: valid } } }).content,
      canonical({ summary: valid }),
    );
  }
  const key = '\u{1F600}'.repeat(128);
  assert.equal(
    controlApplyMaterial({ ...base, representation: { format: 'fields', fields: { [key]: 'valid' } } }).content,
    canonical({ [key]: 'valid' }),
  );
  const maximum = '\u{1F600}'.repeat(32768);
  assert.equal(controlApplyMaterial({ ...base, representation: { format: 'markdown', text: maximum } }).content, maximum);
  assert.throws(() => controlApplyMaterial({ ...base, representation: { format: 'markdown', text: maximum + '\u{1F600}' } }));
});
