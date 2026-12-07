import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ProgramAdapters } from './services/program-adapters.js';
import type { AdapterService, AdapterServicePorts, AdapterServiceConnection } from './adapters/service.js';
import type { AdapterContext, AdapterOperationRow, Json } from './model/adapters.js';
import { JobSourceHost } from './services/job-source-host.js';
import type { JobSourceQualificationReceipt } from './model/job-search-source-workspace.js';

test('actual private facade binds an agent submission and its final callback across await, then retires the association', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'job-agent-admission-'));
  const adapter = new ProgramAdapters({
    dataDir: dir,
    authorizedHost: true,
    gitHead: async () => {
      throw Error('unused injected Git boundary');
    },
    members: () => {
      throw Error('unused injected metadata boundary');
    },
  });
  const service = Reflect.get(adapter, 'operations') as AdapterService;
  const original = service.submit;
  const ports = Reflect.get(service, 'ports') as AdapterServicePorts;
  const context: AdapterContext = { project: 'logical-project', source: 'agent', principalId: 'jobs:chat:answer' };
  const binding = { connectionId: 'connection', revision: 'r1', operation: 'search', input: { filters: { query: 'control' } } };
  const snapshot = {
    epoch: 'epoch',
    digest: 'digest',
    config: {},
    preview: { manifest: { operations: [{ id: 'search', access: 'read' }] } },
  } as unknown as AdapterServiceConnection;
  // Only metadata resolution and the service dispatch are substituted. Invoke the actual constructor's final admission callback.
  Reflect.set(adapter, 'context', () => ({ project: context.project, source: 'owner', principalId: 'owner' }));
  Reflect.set(adapter, 'resolve', () => snapshot);
  let release!: (row: AdapterOperationRow) => void,
    entered!: () => void,
    allowed = true,
    admissions = 0;
  let called: AdapterContext | undefined;
  const enteredPromise = new Promise<void>((resolve) => {
    entered = resolve;
  });
  service.submit = async (ctx) => {
    called = ctx;
    entered();
    return new Promise((resolve) => {
      release = resolve;
    });
  };
  const admit = () => {
    admissions++;
    if (!allowed) throw Error('PRIVATE_REVOKED');
  };
  const pending = adapter.submitJobAgentRead('D:/control', context.principalId, { ...binding, intent: 'internal-intent' }, admit);
  try {
    await enteredPromise;
    assert.deepEqual(called, context);
    assert.doesNotThrow(() => ports.authorizeSpawn(context, binding, snapshot, { key: 'key', method: 'preflight' }));
    await Promise.resolve();
    allowed = false;
    assert.throws(() => ports.authorizeSpawn(context, binding, snapshot, { key: 'key', method: 'execute' }), /PRIVATE_REVOKED/);
    assert.equal(admissions, 2);
    allowed = true;
    assert.throws(
      () =>
        ports.authorizeSpawn(context, { ...binding, input: { filters: { query: 'changed' } } }, snapshot, {
          key: 'key',
          method: 'execute',
        }),
      /JOB_AGENT_TURN_UNAVAILABLE/,
    );
    release({ key: 'key', seq: 1, state: 'ask', call: { ...binding, intent: 'internal-intent' }, context, artifactIds: [] });
    await pending;
    assert.throws(
      () => ports.authorizeSpawn(context, binding, snapshot, { key: 'key', method: 'execute' }),
      /JOB_AGENT_TURN_UNAVAILABLE/,
      'A later owner decision cannot revive the retired turn association',
    );
    Reflect.set(adapter, 'resolve', () => ({ ...snapshot, preview: { manifest: { operations: [{ id: 'search', access: 'write' }] } } }));
    await assert.rejects(
      adapter.submitJobAgentRead('D:/control', context.principalId, { ...binding, intent: 'write' }, admit),
      /JOB_AGENT_READ_REQUIRED/,
    );
  } finally {
    service.submit = original;
    await adapter.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('agent snapshot requires the complete current read receipt and schema-valid public filters', async () => {
  const source = { id: 'source', version: 1 };
  const identity = { projectId: 'project', source, connectionId: 'connection', operationId: 'search', operation: 'search' };
  const candidate = {
    root: 'D:/control',
    descriptorHash: 'a'.repeat(64),
    descriptor: { proofContractId: 'job-read-control-v1' },
    contour: 'control',
    option: { optionId: 'option', identity },
  };
  const operation = {
    id: 'search',
    access: 'read',
    input: {
      type: 'object',
      additionalProperties: false,
      properties: {
        filters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false },
        cursor: { type: 'string' },
        firstPageOfPass: { type: 'boolean' },
      },
      required: ['filters', 'firstPageOfPass'],
    },
  };
  let stored: JobSourceQualificationReceipt | null = null;
  const host = new JobSourceHost({
    members: () => {
      throw Error('unused injected selection boundary');
    },
    authority: () => ({ qualification: stored }) as never,
    adapters: () =>
      ({
        jobSourceConnection: () => ({
          record: {},
          members: {},
          access: {},
          policy: {},
          preview: { manifest: { operations: [operation] } },
        }),
      }) as never,
    evidence: () => ({
      operationKey: 'key',
      runId: 'run',
      stageId: 'stage',
      executionId: 'execution',
      cycle: 1,
      pageNo: 1,
      passId: 'pass',
      contentDigest: 'b'.repeat(64),
      receiptDigest: 'c'.repeat(64),
      checkedAt: '2026-12-07T00:00:00.000Z',
    }),
  });
  // The already admitted selection/evidence are controlled fixtures; use both actual receipt generation and agent comparison.
  Reflect.set(host, 'selected', () => candidate);
  const proof = await host.getQualifiedJobOperation('project', source, 'connection', 'search', 'option');
  assert.equal(proof.state, 'qualified');
  if (proof.state !== 'qualified') throw Error('expected qualification');
  stored = proof.receipt;
  const snapshot = host.agentRead('project', source, 'search', 'option', proof.receipt.id, { filters: { query: 'control' } });
  assert.deepEqual(snapshot.binding.input, { filters: { query: 'control' }, firstPageOfPass: true });
  for (const mutation of [{ contour: 'live' as const }, { checkedAt: '2026-12-08T00:00:00.000Z' }, { evidenceRefs: ['unrelated'] }]) {
    stored = { ...proof.receipt, ...mutation };
    assert.throws(() => host.agentRead('project', source, 'search', 'option', proof.receipt.id, { filters: { query: 'control' } }));
  }
  stored = proof.receipt;
  const invalidInputs: Json[] = [
    { filters: { query: 'control', cursor: 'hidden' } },
    { filters: { query: 'control' }, cursor: 'hidden' },
    { filters: { query: 42 } },
    { filters: { query: 'control' }, firstPageOfPass: 'true' },
  ];
  for (const input of invalidInputs) assert.throws(() => host.agentRead('project', source, 'search', 'option', proof.receipt.id, input));
});
