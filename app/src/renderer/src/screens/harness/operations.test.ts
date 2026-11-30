import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HarnessOperations } from './operations';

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
