import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ProgramAdapters } from './services/program-adapters.js';
import type { AdapterService, AdapterServicePorts, AdapterServiceConnection } from './adapters/service.js';
import type { AdapterContext, AdapterOperationRow } from './model/adapters.js';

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
