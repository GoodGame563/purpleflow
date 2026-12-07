import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { HarnessService } from './harness.js';
import type { HarnessWorkflow } from './model/harness.js';
import type { HarnessInstructionPort } from './services/harness-instructions.js';
import type { HarnessAdapterPort } from './services/harness-adapters.js';

/** Qualifies Harness persistence/projection, with explicit injected admission and adapter ports. */
test('an unknown adapter result remains unknown in the stage and restored run and cannot start another cycle', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-stage-recovery-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  const data = path.join(root, 'data');
  fs.mkdirSync(project);
  const gitconfig = path.join(root, 'gitconfig');
  fs.writeFileSync(gitconfig, '[user]\nname = Recovery Control\nemail = recovery@example.invalid\n');
  const env = { ...process.env, GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args: string[]) => execFileSync('git', args, { cwd: project, env, windowsHide: true, encoding: 'utf8' }).trim();
  git('init', '-q');
  fs.writeFileSync(path.join(project, 'README.md'), 'Controlled stage projection');
  git('add', '.');
  git('commit', '-qm', 'control');
  const instructions: HarnessInstructionPort = {
    capture: async () => randomUUID(),
    snapshot: async () => null,
    check: async () => ({ state: 'ready' }),
    guard: (_run, _stage, _row, finalize) => (finalize() ? { state: 'ready' } : { state: 'unavailable', reason: 'control lost' }),
    executionText: () => '',
    answer: async () => {
      throw new Error('No instruction answer is expected in this projection control');
    },
  };
  const operationKey = randomUUID();
  let executeCalls = 0;
  const adapters: HarnessAdapterPort = {
    execute: async (projectPath, binding, _timeout, execution, admission) => {
      executeCalls++;
      admission(operationKey, 'preflight');
      admission(operationKey, 'execute');
      return {
        key: operationKey,
        seq: 1,
        state: 'unknown',
        code: 'OUTCOME_UNKNOWN',
        externalId: 'external-stage-42',
        call: {
          connectionId: binding.connectionId,
          revision: binding.revision,
          operation: binding.operation,
          input: binding.input,
          intent: execution.executionId,
        },
        context: { project: projectPath, source: 'stage', principalId: 'harness', ...execution },
        artifactIds: [],
        events: [{ id: 'stage-accepted', kind: 'accepted', at: new Date().toISOString(), externalId: 'external-stage-42' }],
      };
    },
    stop: async () => undefined,
  };
  const open = () => new HarnessService(data, env, undefined, undefined, undefined, instructions, adapters);
  const service = open();
  const workflow: HarnessWorkflow = {
    version: 1,
    name: 'Unknown external operation',
    stages: [
      {
        id: 'adapter',
        title: 'Controlled adapter',
        role: 'checks',
        kind: 'program',
        command: '@harness/adapter-operation',
        args: [],
        isolation: 'trusted-host',
        timeoutMs: 1000,
        adapterCall: {
          connectionId: randomUUID(),
          revision: 'r1',
          operation: 'reply',
          input: { text: 'exact-stage-request' },
          digest: 'a'.repeat(64),
          configHash: 'b'.repeat(64),
          accountId: 'control-account',
          destination: 'control-site',
          epoch: 1,
        },
      },
    ],
  };
  await service.saveWorkflow(project, workflow);
  const started = await service.start(project, 'Show unknown outcome honestly', workflow);
  const deadline = Date.now() + 10000;
  let settled = started;
  while (settled.status === 'running') {
    assert.ok(Date.now() < deadline, 'stage must reach the injected result');
    await delay(20);
    settled = (await service.get(started.id))!;
  }
  assert.equal(settled.status, 'blocked');
  const stage = settled.attempts[0]!.stages[0]!;
  assert.equal(stage.unknown, true);
  assert.equal(stage.adapterOperationKey, operationKey);
  assert.equal(stage.adapterOperation?.state, 'unknown');
  assert.equal(stage.adapterOperation?.externalId, 'external-stage-42');
  assert.equal(stage.exitCode, undefined);
  const reopened = open();
  const restored = await reopened.get(started.id);
  assert.equal(restored?.status, 'blocked');
  assert.deepEqual(restored?.attempts[0]?.stages[0]?.adapterOperation, stage.adapterOperation);
  await assert.rejects(reopened.retry(started.id), /Unknown adapter outcome requires reconciliation/);
  assert.equal(executeCalls, 1);
});
