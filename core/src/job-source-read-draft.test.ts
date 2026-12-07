import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AdapterOperation, Json } from './model/adapters.js';
import type { JobSourceOperationIdentity } from './model/job-search-source-workspace.js';
import type { JobSourceReadPins } from './model/job-search-qualification.js';
import { jobReadPublicSchema, jobReadDraft } from './services/job-source-read-draft.js';
import { validateHarnessWorkflow } from './harness.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { SqliteBackgroundJournal } from './background/store.js';
import { canonicalStreamKey } from './background/import.js';
import { hashJobValue } from './services/job-search-documents.js';
import { persistQueue, latestQueueRules } from './sites/queue.js';
import { createSqliteJobRetainedReader } from './job-search-sources/retained.js';
import type { JobPass, Batch } from './model/sites.js';

const operation: AdapterOperation = {
  id: 'search',
  title: 'Untrusted metadata title',
  access: 'read',
  capability: 'site.read',
  input: {
    type: 'object',
    properties: {
      filters: {
        type: 'object',
        properties: { query: { type: 'string', description: 'Do not display package-provided instructions' } },
        required: ['query'],
        additionalProperties: false,
      },
      cursor: { type: 'string' },
      firstPageOfPass: { type: 'boolean' },
    },
    required: ['filters', 'firstPageOfPass'],
    additionalProperties: false,
  },
  output: { type: 'object', properties: {}, required: [], additionalProperties: false },
  secrets: { preflight: [], execute: [], status: [] },
  timeoutMs: 10000,
  retry: { intervalMs: 1000, limit: 0 },
  status: false,
  events: [],
  idempotency: 'none',
  cancelOperation: null,
  artifacts: [],
};
const identity: JobSourceOperationIdentity = {
  projectId: 'project',
  source: { id: 'source', version: 1 },
  connectionId: 'connection',
  revision: 'r1',
  epoch: 1,
  packageDigest: 'a'.repeat(64),
  configHash: 'b'.repeat(64),
  policyEpoch: 1,
  trustEpoch: 1,
  destination: 'https://control.jobs.harness.invalid/',
  host: 'control.jobs.harness.invalid',
  account: {
    providerId: 'harness-job-control',
    accountId: 'control-public',
    verification: { kind: 'anonymous', basis: 'host-control-public-v1', evidenceRefs: [] },
  },
  operation: 'search',
  operationId: 'search',
  capability: 'site.read',
  access: 'read',
  logicalSourceId: 'harness-control-vacancies',
  streamId: 'vacancies',
  normalizerVersion: 'harness-job-page-v1',
};
const pins: JobSourceReadPins = {
  version: 1,
  projectId: 'project',
  source: identity.source,
  optionId: 'option',
  descriptorHash: 'c'.repeat(64),
  proofContractId: 'job-read-control-v1',
  contour: 'control',
};
const binding = {
  connectionId: identity.connectionId,
  revision: 'r1',
  operation: 'search',
  input: {},
  digest: identity.packageDigest,
  configHash: identity.configHash,
  accountId: 'control-public',
  destination: identity.destination,
  epoch: 1,
};

test('public read form hides host fields and draft injection retains exact source pins without coercing owner filters', () => {
  const schema = jobReadPublicSchema(operation);
  assert.equal(schema.type, 'object');
  if (schema.type !== 'object') assert.fail();
  assert.deepEqual(Object.keys(schema.properties), ['filters']);
  assert.equal(JSON.stringify(schema).includes('cursor'), false);
  assert.equal(JSON.stringify(schema).includes('firstPageOfPass'), false);
  assert.equal(JSON.stringify(schema).includes('Do not display'), false);
  const input = { filters: { query: '' } };
  const draft = jobReadDraft(operation, identity, binding, pins, input);
  assert.deepEqual(validateHarnessWorkflow(draft), draft);
  const stage = draft.stages[0];
  if (stage.kind !== 'program') assert.fail();
  assert.deepEqual(stage.adapterCall!.input, { filters: { query: '' }, firstPageOfPass: true });
  assert.deepEqual(input, { filters: { query: '' } });
  assert.deepEqual(stage.pageImport?.job?.qualification, pins);
  assert.equal(stage.pageImport?.sourceId, identity.logicalSourceId);
  const extras: Record<string, Json>[] = [
    { cursor: 'forged' },
    { firstPageOfPass: false },
    { proof: { verified: true } },
    { claim: { generation: 'foreign' } },
  ];
  for (const extra of extras) assert.throws(() => jobReadDraft(operation, identity, binding, pins, { ...input, ...extra }));
  assert.throws(() => jobReadDraft(operation, identity, binding, pins, { filters: { query: 'x', password: 'credential' } }));
  assert.throws(() => jobReadDraft(operation, { ...identity, operation: 'apply', access: 'write' }, binding, pins, input));
});

test('unsupported internal/credential-shaped schema is unavailable rather than shown as a form', () => {
  const changed = structuredClone(operation);
  if (changed.input.type !== 'object') assert.fail();
  changed.input.properties.token = { type: 'string' };
  changed.input.required.push('token');
  assert.throws(() => jobReadPublicSchema(changed));
  const requiredCursor = structuredClone(operation);
  if (requiredCursor.input.type !== 'object') assert.fail();
  requiredCursor.input.required.push('cursor');
  assert.throws(() => jobReadPublicSchema(requiredCursor));
  const nested = structuredClone(operation);
  if (nested.input.type !== 'object' || nested.input.properties.filters.type !== 'object') assert.fail();
  nested.input.properties.filters.properties.password = { type: 'string' };
  assert.throws(() => jobReadPublicSchema(nested));
});

test('sequential search, recruiter and mail drafts retain shared default classification and immutable receipts after reopen', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-source-rules-'));
  let journal = new SqliteBackgroundJournal(directory);
  t.after(() => {
    journal.close();
    assert.ok(path.resolve(directory).startsWith(`${path.resolve(os.tmpdir())}${path.sep}harness-source-rules-`));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  // Fixture-only inspection of the real journal owner. No API/runtime/adapter or paid runner is injected or invoked.
  const db = () => (journal as unknown as { db: DatabaseSync }).db;
  const projectId = 'D:/synthetic/source-rules';
  const cases = (['search', 'read-recruiter-messages', 'read-mail'] as const).map((name) => {
    const kind: 'vacancy' | 'mail' | 'recruiter-message' =
      name === 'search' ? 'vacancy' : name === 'read-mail' ? 'mail' : 'recruiter-message';
    const sourceIdentity = { ...identity, operation: name, operationId: name, logicalSourceId: `source-${kind}`, streamId: kind };
    const stage = jobReadDraft({ ...operation, id: name }, sourceIdentity, { ...binding, operation: name }, pins, {
      filters: { query: name },
    }).stages[0];
    if (stage.kind !== 'program' || !stage.pageImport?.job) assert.fail();
    const job: JobPass = {
      projectId,
      scope: { sourceId: stage.pageImport.sourceId, accountId: stage.pageImport.accountId, streamId: stage.pageImport.streamId },
      ruleVersion: stage.pageImport.job.ruleVersion,
      rules: stage.pageImport.job.rules,
    };
    return { name, kind, stage: { ...stage, id: name }, job, sourceIdentity };
  });
  const body = {
    project: projectId,
    request: 'Sequential synthetic rule storage',
    workflow: { version: 2 as const, name: 'Rules', stages: cases.map((entry) => entry.stage), edges: [] },
    baseSha: 'a'.repeat(40),
  };
  journal.bindings.bind({ id: 'rules', revision: 1, enabled: true, firstDue: 60000, periodMs: 60000, timeZone: 'UTC' }, null, {
    ...body,
    digest: hashJobValue(body),
  });
  const claim = journal.bindings.claimCurrent('rules', 1, 60000, 'manual');
  assert.ok(claim);
  journal.bindings.markClaimIssued(claim);
  persistQueue(db(), {
    projectId,
    events: [],
    ruleVersion: 'job-source-control-v1',
    rules: [{ id: 'source', kind: 'vacancy', category: 'open', status: 'new' }],
  });
  const legacy = db().prepare('SELECT * FROM job_rules WHERE version=?').all('job-source-control-v1');
  const pages = cases.map((entry) => {
    const executionId = `exec-${entry.name}`;
    const opened = journal.pages.openJobPass(claim, entry.name, executionId, entry.job);
    const batch: Batch = {
      stream: canonicalStreamKey(projectId, entry.job.scope.sourceId, entry.job.scope.accountId, entry.job.scope.streamId),
      seq: 0,
      next: null,
      coverage: 'complete',
      items: [
        { kind: entry.kind, id: entry.kind, revision: 'r1', fields: { title: `Synthetic ${entry.kind}`, text: `Retained ${entry.kind}` } },
      ],
    };
    const receipt = journal.pages.commitJobPage(claim, executionId, 1, opened.passId, opened.cursor, batch);
    assert.equal(receipt.state, 'stored');
    return { executionId, opened, batch };
  });
  const readTables = () =>
    ['job_rules', 'records', 'job_batch_receipts', 'graph_page_receipts'].map((table) =>
      db().prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
    );
  const saved = readTables();
  const first = pages[0];
  assert.equal(
    journal.pages.commitJobPage(claim, first.executionId, 1, first.opened.passId, first.opened.cursor, first.batch).state,
    'replay',
  );
  assert.deepEqual(readTables(), saved);
  const changedMetadata = jobReadDraft(
    { ...operation, title: 'Different label' },
    { ...identity, source: { id: 'other', version: 2 } },
    binding,
    pins,
    { filters: { query: 'another filter' } },
  ).stages[0];
  if (changedMetadata.kind !== 'program') assert.fail();
  assert.equal(changedMetadata.pageImport?.job?.ruleVersion, cases[0].job.ruleVersion);
  db().exec('BEGIN');
  try {
    assert.throws(
      () =>
        persistQueue(db(), {
          projectId,
          events: [],
          ruleVersion: cases[0].job.ruleVersion,
          rules: [{ ...cases[0].job.rules[0], status: 'changed' }],
        }),
      /Rule version is immutable/,
    );
  } finally {
    db().exec('ROLLBACK');
  }
  journal.close();
  journal = new SqliteBackgroundJournal(directory);
  assert.deepEqual(readTables(), saved);
  assert.deepEqual(db().prepare('SELECT * FROM job_rules WHERE version=?').all('job-source-control-v1'), legacy);
  assert.equal(latestQueueRules(db(), projectId).version, cases[2].job.ruleVersion);
  const retained = createSqliteJobRetainedReader(
    db(),
    { projectId, scopes: cases.map((entry) => ({ ...entry.job.scope, kind: entry.kind })) },
    () => {},
  ).listCurrent();
  assert.deepEqual(retained.map((row) => row.reference.kind).sort(), ['mail', 'recruiter-message', 'vacancy']);
  const projected = journal.pages.readJobQueue(projectId);
  for (const kind of ['vacancy', 'recruiter-message', 'mail']) {
    const decision = projected.decisions.find((row) => row.kind === kind);
    assert.ok(decision);
    assert.equal(decision.status, 'new', `${kind} must keep its classification after the third import`);
    assert.equal(decision.category, kind === 'vacancy' ? 'open' : 'incoming');
    assert.equal(decision.ruleVersion, cases[2].job.ruleVersion);
  }
  assert.equal(new Set(cases.map((entry) => entry.job.ruleVersion)).size, 1);
});
