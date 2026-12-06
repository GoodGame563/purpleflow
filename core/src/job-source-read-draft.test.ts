import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AdapterOperation, Json } from './model/adapters.js';
import type { JobSourceOperationIdentity } from './model/job-search-source-workspace.js';
import type { JobSourceReadPins } from './model/job-search-qualification.js';
import { jobReadPublicSchema, jobReadDraft } from './services/job-source-read-draft.js';
import { validateHarnessWorkflow } from './harness.js';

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
