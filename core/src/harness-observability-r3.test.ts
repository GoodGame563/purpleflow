import assert from 'node:assert/strict';
import test from 'node:test';
import type { HarnessRun } from './model/harness.js';
import { projectHarnessRun, updateHarnessObservation } from './services/harness-observability.js';

const at = (ms: number) => new Date(ms).toISOString();
const attempt = (cycle: number) => ({
  cycle,
  stages: ['a', 'b'].map((stageId) => ({ stageId, status: 'pending' as const, tools: [], artifacts: [] })),
});
function fixture(): HarnessRun {
  return {
    id: 'retry-time',
    projectPath: 'fixture',
    request: 'fixture',
    cycle: 1,
    status: 'running',
    createdAt: at(0),
    updatedAt: at(0),
    workflow: {
      version: 1,
      name: 'retry',
      stages: ['a', 'b'].map((id) => ({
        id,
        title: id,
        kind: 'program',
        role: 'executor',
        command: 'fixture',
        args: [],
        isolation: 'trusted-host',
        timeoutMs: 1000,
      })),
    },
    attempts: [attempt(1)],
  };
}
const witness = (run: HarnessRun, cycle: number, time: number) =>
  new Map(run.attempts.find((row) => row.cycle === cycle)!.stages.map((row) => [row, at(time)]));

test('a stopped attempt seals its pending rows before a later retry and excludes the between-attempt gap', () => {
  const run = fixture(),
    first = run.attempts[0];
  updateHarnessObservation(run, at(0), 'epoch', witness(run, 1, 0));
  first.stages[0].status = 'running';
  updateHarnessObservation(run, at(1), 'epoch');
  first.stages[0].status = 'failed';
  run.status = 'failed';
  run.updatedAt = at(5);
  updateHarnessObservation(run, at(5), 'epoch');
  assert.equal(projectHarnessRun(run, 5).rows[1].queuedMs, 5);
  run.cycle = 2;
  run.status = 'running';
  run.attempts.push(attempt(2));
  updateHarnessObservation(run, at(100), 'epoch', witness(run, 2, 100));
  const second = run.attempts[1];
  second.stages[0].status = 'running';
  updateHarnessObservation(run, at(101), 'epoch');
  second.stages[0].status = 'passed';
  second.stages[1].status = 'waiting';
  run.status = 'waiting';
  updateHarnessObservation(run, at(110), 'epoch');
  second.stages[1].status = 'passed';
  run.status = 'passed';
  run.updatedAt = at(111);
  updateHarnessObservation(run, at(111), 'epoch');
  const view = projectHarnessRun(run, 111);
  assert.equal(view.rows[1].queuedMs, 5);
  assert.equal(view.activeMs, 13);
  assert.equal(view.waitOnlyMs, 3);
  assert.equal(view.elapsedMs, 111);
  assert.equal(first.stages[1].status, 'pending');
});

test('an old unfinished interval without a captured attempt boundary remains unknown instead of using the next cycle', () => {
  const run = fixture();
  updateHarnessObservation(run, at(0), 'epoch', witness(run, 1, 0));
  // An imported snapshot has no observed terminal write for the first attempt.
  run.cycle = 2;
  run.attempts.push(attempt(2));
  updateHarnessObservation(run, at(100), 'epoch', witness(run, 2, 100));
  const view = projectHarnessRun(run, 111);
  assert.equal(view.rows[1].queuedMs, null);
  assert.equal(view.rows[1].complete, false);
  assert.equal(view.waitOnlyMs, null);
});
