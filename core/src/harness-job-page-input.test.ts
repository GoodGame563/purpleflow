import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { HarnessStage } from './model/harness.js';
import type { Json } from './model/adapters.js';
import { jobInvocationStage } from './services/harness-job-sources.js';

const stage = (input: Json): Extract<HarnessStage, { kind: 'program' }> => ({
  id: 'read',
  title: 'Read',
  role: 'executor',
  timeoutMs: 10000,
  kind: 'program',
  command: '@harness/adapter-operation',
  args: [],
  isolation: 'trusted-host',
  pageImport: { version: 1, sourceId: 'hh', accountId: 'public', streamId: 'snippets', job: { ruleVersion: 'v1', rules: [] } },
  adapterCall: {
    input,
    connectionId: 'fixture',
    revision: 'r1',
    operation: 'search',
    digest: 'a'.repeat(64),
    configHash: 'b'.repeat(64),
    accountId: 'public',
    destination: 'https://api.hh.ru',
    epoch: 1,
  },
});

test('existing owner page number controls HH first-page flag even with a retained watermark', () => {
  const saved = stage({ text: 'Engineer', firstPageOfPass: false });
  assert.deepEqual(jobInvocationStage(saved, 'retained-watermark', 1).adapterCall?.input, {
    text: 'Engineer',
    firstPageOfPass: true,
    cursor: 'retained-watermark',
  });
  const next = stage({ text: 'Engineer', firstPageOfPass: true });
  assert.deepEqual(jobInvocationStage(next, 'next-page', 2).adapterCall?.input, {
    text: 'Engineer',
    firstPageOfPass: false,
    cursor: 'next-page',
  });
  assert.deepEqual(saved.adapterCall?.input, { text: 'Engineer', firstPageOfPass: false });
  assert.deepEqual(jobInvocationStage(stage({ filters: {} }), null, 1).adapterCall?.input, { filters: {} });
  assert.throws(() => jobInvocationStage(stage({ cursor: 'renderer', firstPageOfPass: true }), null, 1));
  assert.throws(() => jobInvocationStage(stage({ firstPageOfPass: true }), null, 0));
});
