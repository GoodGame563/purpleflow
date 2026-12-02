import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { HarnessRun } from '@purpleflow/core';
import { HarnessOperations } from './operations';

function snapshot(id: string, quarantineReason?: string): HarnessRun {
  return {
    id,
    updatedAt: 42,
    status: 'passed',
    quarantineReason,
  } as unknown as HarnessRun;
}

test('start and evidence IPC operations cannot overlap or release another operation', () => {
  const operations = new HarnessOperations('project-a');
  operations.selectRun('waiting-a');
  const start = operations.begin();
  assert.throws(() => operations.begin(), /Дождитесь/);
  assert.equal(operations.busy, true);
  assert.equal(operations.finish(start), true);
  const evidence = operations.begin();
  assert.equal(operations.finish(start), false);
  assert.equal(operations.busy, true);
  assert.equal(operations.finish(evidence), true);
  assert.equal(operations.busy, false);
});

test('late replies retain their captured project and are invalid after switching away and back', () => {
  const operations = new HarnessOperations('project-a');
  const request = operations.begin();
  operations.selectProject('project-b');
  assert.equal(request.project, 'project-a');
  assert.equal(operations.isCurrent(request), false);
  operations.selectProject('project-a');
  assert.equal(operations.isCurrent(request), false);
});

test('evidence and retry replies must still belong to the selected run', () => {
  const operations = new HarnessOperations('project-a');
  operations.selectRun('waiting-a');
  const request = operations.begin();
  assert.equal(request.runId, 'waiting-a');
  assert.equal(operations.isCurrent(request, true), true);
  operations.selectRun('waiting-b');
  assert.equal(operations.isCurrent(request, true), false);
  assert.equal(operations.isSelectedRun('waiting-a'), false);
});

test('only a selected get issued after the latest quarantine observation can clear it', () => {
  const operations = new HarnessOperations('project-a');
  operations.selectRun('run-a');
  const delayedPoll = operations.issueRead('run-a');
  const listRead = operations.issueRead();
  const listed = operations.mergeHistory([snapshot('run-a', 'unresolved storage write')], listRead);
  assert.equal(listed?.[0].quarantineReason, 'unresolved storage write');

  const delayedHealthy = operations.reconcileSelectedRun(snapshot('run-a'), delayedPoll);
  assert.equal(delayedHealthy?.quarantineReason, 'unresolved storage write');
  assert.equal(operations.acceptActionRun(snapshot('run-a')).quarantineReason, 'unresolved storage write');
  const missingRead = operations.issueRead('run-a');
  assert.equal(operations.reconcileSelectedRun(null, missingRead)?.quarantineReason, 'unresolved storage write');

  const freshRead = operations.issueRead('run-a');
  const reconciled = operations.reconcileSelectedRun(snapshot('run-a'), freshRead);
  assert.equal(reconciled?.quarantineReason, undefined);
  assert.equal(operations.knownQuarantine('project-a', 'run-a'), null);
});

test('history and late replies cannot clear quarantine across a row reselection or project switch', () => {
  const operations = new HarnessOperations('project-a');
  operations.selectRun('run-a');
  const beforeReselect = operations.issueRead('run-a');
  const quarantineRead = operations.issueRead();
  operations.mergeHistory([snapshot('run-a', 'dirty fence')], quarantineRead);
  assert.equal(operations.acceptActionRun(snapshot('run-a')).quarantineReason, 'dirty fence');
  const lateAction = operations.begin();
  operations.selectRun('run-a', true);
  assert.equal(operations.isCurrent(lateAction, true), false);
  operations.finish(lateAction);
  assert.equal(operations.reconcileSelectedRun(snapshot('run-a'), beforeReselect), null);

  operations.selectRun('run-a');
  const operation = operations.begin();
  operations.selectProject('project-b');
  assert.equal(operations.isCurrent(operation, true), false);
  const oldProjectRead = operations.issueRead();
  operations.mergeHistory([snapshot('run-a')], oldProjectRead);
  assert.equal(operations.knownQuarantine('project-a', 'run-a')?.quarantineReason, 'dirty fence');
  assert.equal(operations.knownQuarantine('project-b', 'run-a'), null);
});
