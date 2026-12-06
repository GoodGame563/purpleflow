import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { HarnessEvidence, HarnessRun } from '@purpleflow/core';
import { HarnessOperations, hasUnlimitedCycles, hasUnknownAdapterOutcome, isOrdinaryRun } from './operations';

const time = (seconds: number) => new Date(Date.UTC(2026, 11, 3, 0, 0, seconds)).toISOString();

function snapshot(id: string, status: HarnessRun['status'] = 'passed', updatedAt = time(1), quarantineReason?: string): HarnessRun {
  return {
    id,
    projectPath: `project-${id}`,
    request: id,
    workflow: { version: 2, name: id, stages: [], edges: [] },
    cycle: 1,
    status,
    createdAt: time(0),
    updatedAt,
    attempts: [],
    quarantineReason,
  } as unknown as HarnessRun;
}

test('known pre-send failure can retry, while any unknown adapter receipt prevents a new cycle', () => {
  const operations = new HarnessOperations('project-adapter');
  operations.selectRun('adapter-run');
  const run = snapshot('adapter-run', 'interrupted');
  run.projectPath = 'project-adapter';
  run.workflow = { version: 1, name: 'adapter', stages: [] };
  run.attempts = [
    { cycle: 1, stages: [{ stageId: 'read', status: 'blocked', adapterOperationKey: 'key', unknown: false, tools: [], artifacts: [] }] },
  ];
  operations.mergeSnapshot(run, operations.issueRequest('get', run.id));
  assert.equal(hasUnknownAdapterOutcome(run), false);
  assert.equal(operations.canRetrySelectedRun(), true);
  const unknown = structuredClone(run);
  unknown.updatedAt = time(2);
  unknown.attempts[0].stages[0].unknown = true;
  operations.mergeSnapshot(unknown, operations.issueRequest('get', run.id));
  assert.equal(hasUnknownAdapterOutcome(unknown), true);
  assert.equal(operations.canRetrySelectedRun(), false);
});

test('ordinary retry remains admitted after cycle six while unchanged graph policy keeps its bound', () => {
  const operations = new HarnessOperations('project-cap');
  operations.selectRun('run-cap');
  const run = snapshot('run-cap', 'blocked');
  run.projectPath = 'project-cap';
  run.cycle = 6;
  run.workflow = {
    version: 1,
    name: 'Ordinary',
    stages: [
      {
        id: 'executor',
        title: 'Executor',
        role: 'executor',
        kind: 'agent',
        adapter: 'codex',
        timeoutMs: 1000,
        isolation: 'read-only',
        profile: { model: 'legacy', effort: 'legacy', instructions: '', skills: [], tools: [] },
        runtime: { kind: 'purpleflow', model: 'gpt-6.1-sol', effort: 'high', instructions: '', access: 'builtin-workspace-write' },
      },
    ],
  };
  operations.mergeSnapshot(run, operations.issueRequest('get', run.id));
  assert.equal(operations.canRetrySelectedRun(), true);
  const graph = { ...run, workflow: { version: 2 as const, name: 'Held graph', stages: [], edges: [] }, updatedAt: time(2) };
  operations.mergeSnapshot(graph, operations.issueRequest('get', graph.id));
  assert.equal(operations.canRetrySelectedRun(), false);
});

test('new workflow remains startable, while selecting or reselecting a cached row revokes admission synchronously', () => {
  const operations = new HarnessOperations('project-a');
  assert.equal(operations.canStart(), true);

  operations.selectRun('run-a');
  assert.equal(operations.selectionStatus, 'pending');
  assert.equal(operations.canStart(), false);
  const firstGet = operations.issueRequest('get', 'run-a');
  const admitted = operations.mergeSnapshot(snapshot('run-a'), firstGet);
  assert.equal(admitted?.selectionConfirmed, true);
  assert.equal(operations.canStart(), true);

  const oldGeneration = operations.issueRequest('get', 'run-a');
  operations.selectRun('run-a', true);
  assert.equal(operations.selectionStatus, 'pending');
  assert.equal(operations.canStart(), false);
  const stale = operations.mergeSnapshot(snapshot('run-a'), oldGeneration);
  assert.equal(stale?.accepted, false);
  assert.equal(stale?.selectionConfirmed, false);
});

test('only a current selected get after the quarantine cutoff clears quarantine, even at equal updatedAt', () => {
  const operations = new HarnessOperations('project-a');
  operations.selectRun('run-a');
  const pendingGet = operations.issueRequest('get', 'run-a');
  const quarantineList = operations.issueRequest('list');
  const listed = operations.mergeHistory([snapshot('run-a', 'passed', time(7), 'dirty lock')], quarantineList);
  assert.equal(listed?.runs[0].quarantineReason, 'dirty lock');
  assert.equal(operations.selectionStatus, 'quarantined');
  assert.equal(operations.canStart(), false);

  const staleHealthy = operations.mergeSnapshot(snapshot('run-a', 'passed', time(7)), pendingGet);
  assert.equal(staleHealthy?.run.quarantineReason, 'dirty lock');
  assert.equal(operations.canStart(), false);
  const staleAction = operations.issueRequest('action', 'run-a');
  assert.equal(operations.mergeSnapshot(snapshot('run-a', 'passed', time(7)), staleAction)?.run.quarantineReason, 'dirty lock');
  assert.equal(operations.canStart(), false);

  const freshGet = operations.issueRequest('get', 'run-a');
  const cleared = operations.mergeSnapshot(snapshot('run-a', 'passed', time(7)), freshGet);
  assert.equal(cleared?.selectionConfirmed, true);
  assert.equal(cleared?.run.quarantineReason, undefined);
  assert.equal(operations.selectionStatus, 'confirmed');
  assert.equal(operations.canStart(), true);
});

test('list merges by run ID and preserves newer action snapshots and newly created runs', () => {
  const operations = new HarnessOperations('project-a');
  const initialList = operations.issueRequest('list');
  operations.mergeHistory([snapshot('run-a', 'waiting', time(1))], initialList);
  operations.selectRun('run-a');
  operations.mergeSnapshot(snapshot('run-a', 'waiting', time(1)), operations.issueRequest('get', 'run-a'));
  const completionAction = operations.issueRequest('action', 'run-a');
  operations.mergeSnapshot(snapshot('run-a', 'passed', time(2)), completionAction);

  const newRunAction = operations.issueRequest('action');
  operations.mergeSnapshot(snapshot('run-b', 'running', time(3)), newRunAction);
  const delayedList = operations.mergeHistory([snapshot('run-a', 'waiting', time(1))], initialList);
  assert.equal(delayedList?.runs.find((run) => run.id === 'run-a')?.status, 'passed');
  assert.equal(delayedList?.runs.find((run) => run.id === 'run-b')?.status, 'running');
});

test('conflicting request order and updatedAt keep the accepted snapshot and revoke admission for a fresh read', () => {
  const operations = new HarnessOperations('project-a');
  operations.selectRun('run-a');
  const first = operations.issueRequest('get', 'run-a');
  operations.mergeSnapshot(snapshot('run-a', 'passed', time(5)), first);
  assert.equal(operations.canStart(), true);

  const conflicting = operations.issueRequest('get', 'run-a');
  const result = operations.mergeSnapshot(snapshot('run-a', 'waiting', time(4)), conflicting);
  assert.equal(result?.conflict, true);
  assert.equal(result?.accepted, false);
  assert.equal(result?.run.status, 'passed');
  assert.equal(operations.canStart(), false);

  const refresh = operations.issueRequest('get', 'run-a');
  assert.equal(operations.mergeSnapshot(snapshot('run-a', 'passed', time(5)), refresh)?.selectionConfirmed, true);
  assert.equal(operations.canStart(), true);
});

test('error, null, wrong ID, row/project generation changes and late action replies cannot admit cached data', () => {
  const operations = new HarnessOperations('project-a');
  operations.selectRun('run-a');
  const failedGet = operations.issueRequest('get', 'run-a');
  assert.equal(operations.failSelectionRead(failedGet, 'read failed'), true);
  assert.equal(operations.selectionStatus, 'error');
  assert.equal(operations.canStart(), false);

  const retryGet = operations.issueRequest('get', 'run-a');
  assert.equal(operations.failSelectionRead(retryGet, 'run missing'), true);
  assert.equal(operations.canStart(), false);
  const wrongGet = operations.issueRequest('get', 'run-a');
  assert.equal(operations.mergeSnapshot(snapshot('other-run'), wrongGet), null);
  assert.equal(operations.canStart(), false);

  const pendingAction = operations.issueRequest('action', 'run-a');
  operations.selectRun('run-a', true);
  assert.equal(operations.mergeSnapshot(snapshot('run-a'), pendingAction)?.accepted, false);
  const pendingProjectRead = operations.issueRequest('get', 'run-a');
  operations.selectProject('project-b');
  operations.selectProject('project-a');
  operations.selectRun('run-a');
  assert.equal(operations.mergeSnapshot(snapshot('run-a'), pendingProjectRead), null);
  assert.equal(operations.canStart(), false);
});

test('evidence and retry handlers require a confirmed current run and matching execution ID', () => {
  const operations = new HarnessOperations('project-a');
  const waiting = {
    ...snapshot('run-a', 'waiting'),
    workflow: {
      version: 2,
      name: 'waiting',
      stages: [
        {
          id: 'external',
          title: 'Review',
          role: 'checks',
          kind: 'external',
          timeoutMs: 1000,
          profile: { model: 'm', effort: 'low', instructions: '', skills: [], tools: [] },
        },
      ],
      edges: [],
    },
    attempts: [{ cycle: 1, stages: [{ stageId: 'external', status: 'waiting', executionId: 'exec-1' }] }],
  } as unknown as HarnessRun;
  operations.selectRun('run-a');
  assert.equal(operations.canSubmitEvidence('external', { cycle: 1 } as HarnessEvidence), false);
  const get = operations.issueRequest('get', 'run-a');
  operations.mergeSnapshot(waiting, get);
  assert.equal(operations.canSubmitEvidence('external', { cycle: 1, executionId: 'wrong' } as HarnessEvidence), false);
  assert.equal(operations.canSubmitEvidence('external', { cycle: 1, executionId: 'exec-1' } as HarnessEvidence), true);
  assert.equal(operations.canRetrySelectedRun(), false);

  const failed = { ...waiting, status: 'failed' } as HarnessRun;
  const action = operations.issueRequest('action', 'run-a');
  operations.mergeSnapshot(failed, action);
  assert.equal(operations.canRetrySelectedRun(), true);
  operations.selectRun('run-a', true);
  assert.equal(operations.canRetrySelectedRun(), false);
});

test('joint cycle policy permits seventh known retry without changing ordinary status or unknown admission', () => {
  const operations = new HarnessOperations('project-joint');
  operations.selectRun('joint');
  const run = snapshot('joint', 'failed');
  run.projectPath = 'project-joint';
  run.cycle = 7;
  run.workflow = {
    version: 1,
    name: 'Joint',
    stages: [
      {
        id: 'check',
        title: 'Checks',
        role: 'checks',
        kind: 'program',
        isolation: 'trusted-host',
        timeoutMs: 1000,
        command: 'node',
        args: [],
      },
      {
        id: 'report',
        title: 'Report',
        role: 'reviewer',
        kind: 'external',
        timeoutMs: 1000,
        profile: { model: 'm', effort: 'high', instructions: '', skills: [], tools: [] },
      },
    ],
  };
  run.selection = {
    producers: [
      { runId: 'a', executionId: 'a' },
      { runId: 'b', executionId: 'b' },
    ],
  };
  run.joint = { phase: 'preparing', cycle: 7, checkExecutionId: 'next' };
  assert.equal(hasUnlimitedCycles(run), true);
  assert.equal(isOrdinaryRun(run), false);
  operations.mergeSnapshot(run, operations.issueRequest('get', run.id));
  assert.equal(operations.canRetrySelectedRun(), true);
  const interrupted = { ...run, status: 'interrupted' as const, updatedAt: time(2) };
  operations.mergeSnapshot(interrupted, operations.issueRequest('get', run.id));
  assert.equal(operations.canRetrySelectedRun(), false);
  const issued = structuredClone(run);
  Object.assign(issued.joint!, { phase: 'issued' });
  issued.updatedAt = time(3);
  operations.mergeSnapshot(issued, operations.issueRequest('get', run.id));
  assert.equal(operations.canRetrySelectedRun(), false);
  const malformed = { ...run, selection: undefined };
  assert.equal(hasUnlimitedCycles(malformed), false);
});
