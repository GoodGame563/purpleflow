import assert from 'node:assert/strict';
import test from 'node:test';
import type { HarnessRun } from './model/harness.js';
import { projectHarnessRun, updateHarnessObservation } from './services/harness-observability.js';

const at = (ms: number) => new Date(ms).toISOString();
const attempt = (cycle: number) => ({
  cycle,
  stages: ['a', 'b'].map((stageId) => ({ stageId, status: 'pending' as const, tools: [], artifacts: [] })),
});
const compact = (row: ReturnType<typeof projectHarnessRun>['rows'][number]) => ({
  complete: row.complete,
  activeMs: row.activeMs,
  queuedMs: row.queuedMs,
  waitOnlyMs: row.waitOnlyMs,
  elapsedMs: row.elapsedMs,
  observedActiveMs: row.observedActiveMs,
});
function mixedHistory(witness: boolean) {
  const first = attempt(1);
  const run: HarnessRun = {
    id: 'mixed',
    projectPath: 'fixture',
    request: 'fixture',
    cycle: 1,
    status: 'running',
    createdAt: at(0),
    updatedAt: at(0),
    attempts: [first],
    workflow: {
      version: 1,
      name: 'mixed',
      stages: [
        {
          id: 'a',
          title: 'A',
          kind: 'program',
          role: 'executor',
          command: 'fixture',
          args: [],
          isolation: 'trusted-host',
          timeoutMs: 1000,
        },
        {
          id: 'b',
          title: 'B',
          kind: 'external',
          role: 'reviewer',
          timeoutMs: 1000,
          profile: { model: 'fixture', effort: '', instructions: '', skills: [], tools: [] },
        },
      ],
    },
  };
  updateHarnessObservation(run, at(0), 'one', witness ? new Map(run.attempts[0].stages.map((row) => [row, at(0)])) : undefined);
  const [a, b] = run.attempts[0].stages;
  a.status = 'running';
  a.startedAt = at(2);
  updateHarnessObservation(run, at(2), 'one');
  a.status = 'passed';
  a.finishedAt = at(7);
  b.status = 'waiting';
  b.startedAt = at(7);
  updateHarnessObservation(run, at(7), 'one');
  return run;
}

test('a retired terminal row preserves closed measured time without guessing the open sibling boundary', () => {
  const run = mixedHistory(true),
    closed = run.attempts[0].stages[0],
    stored = JSON.stringify(closed);
  const before = compact(projectHarnessRun(run, 7).rows[0]);
  assert.deepEqual(before, { complete: true, activeMs: 5, queuedMs: 2, waitOnlyMs: 0, elapsedMs: 5, observedActiveMs: 5 });
  run.cycle = 2;
  run.attempts.push(attempt(2));
  updateHarnessObservation(run, at(100), 'two', new Map(run.attempts[1].stages.map((row) => [row, at(100)])));
  const view = projectHarnessRun(run, 105);
  assert.deepEqual(compact(view.rows[0]), before);
  assert.equal(JSON.stringify(closed), stored);
  assert.deepEqual(compact(view.rows[1]), {
    complete: false,
    activeMs: null,
    queuedMs: null,
    waitOnlyMs: null,
    elapsedMs: null,
    observedActiveMs: 0,
  });
  assert.equal(view.activeMs, null);
  assert.equal(view.waitOnlyMs, null);
});

test('closing a row does not upgrade an unobserved queue or incomplete measurement in old history', () => {
  const run = mixedHistory(false);
  run.cycle = 2;
  run.attempts.push(attempt(2));
  updateHarnessObservation(run, at(100), 'two');
  const row = projectHarnessRun(run, 105).rows[0];
  assert.equal(row.complete, false);
  assert.equal(row.activeMs, null);
  assert.equal(row.queuedMs, null);
});
