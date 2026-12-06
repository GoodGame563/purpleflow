import assert from 'node:assert/strict';
import test from 'node:test';
import type { HarnessRun } from './model/harness.js';
import { harnessExecutionRef, indexHarnessExecutions } from './services/harness-execution-ref.js';
import { synchronizeHarnessParticipation } from './services/harness-participation-projection.js';

function history(count: number, onRead: () => void = () => {}): HarnessRun {
  return {
    id: 'history',
    projectPath: 'fixture',
    request: 'fixture',
    cycle: 1,
    status: 'passed',
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(1).toISOString(),
    workflow: {
      version: 2,
      name: 'history',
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
      ],
      edges: [],
    },
    attempts: [
      {
        cycle: 1,
        stages: Array.from({ length: count }, (_, index) => ({
          stageId: 'a',
          get executionId() {
            onRead();
            return `e${index}`;
          },
          status: 'passed',
          tools: [],
          artifacts: [],
        })),
      },
    ],
  };
}

test('one participation projection reads execution identities linearly without SQLite work', (t) => {
  for (const count of [50, 100, 200, 2000]) {
    let reads = 0;
    const run = history(count, () => {
      reads++;
    });
    synchronizeHarnessParticipation(
      run,
      {
        observe() {
          throw new Error('Unexpected request');
        },
      },
      {
        projectionSequence() {
          return null;
        },
      },
      1,
    );
    t.diagnostic(JSON.stringify({ rows: count, executionIdReads: reads }));
    assert.ok(reads <= 2 * count, `${reads} reads for ${count} rows`);
  }
});

test('duplicate execution IDs, duplicate cycles and ambiguous legacy positions remain rejected', () => {
  const run = history(2);
  Object.defineProperty(run.attempts[0].stages[1], 'executionId', { value: 'e0', configurable: true });
  assert.equal(harnessExecutionRef(run, 1, 0), null);
  assert.equal(harnessExecutionRef(run, 1, 1), null);
  const duplicate = history(1);
  duplicate.attempts.push(duplicate.attempts[0]);
  assert.equal(harnessExecutionRef(duplicate, 1, 0), null);
  const legacy = history(2);
  legacy.workflow = { version: 1, name: 'legacy', stages: [legacy.workflow.stages[0], { ...legacy.workflow.stages[0], id: 'b' }] };
  legacy.attempts[0].stages = [
    { stageId: 'a', status: 'pending', tools: [], artifacts: [] },
    { stageId: 'b', status: 'pending', tools: [], artifacts: [] },
  ];
  assert.equal(harnessExecutionRef(legacy, 1, 0), 'legacy-linear-1-0-a');
  legacy.attempts[0].stages[1].executionId = 'legacy-linear-1-0-a';
  assert.equal(harnessExecutionRef(legacy, 1, 0), null);
  delete legacy.attempts[0].stages[1].executionId;
  legacy.attempts[0].stages[1].stageId = 'a';
  assert.equal(harnessExecutionRef(legacy, 1, 0), null);
});

test('an index is local to one snapshot and a new operation observes changed identities and cycles', () => {
  const run = history(2),
    first = indexHarnessExecutions(run);
  assert.equal(first.get(1, 0), 'e0');
  assert.equal(first.ordinal(1, 1), 2);
  Object.defineProperty(run.attempts[0].stages[0], 'executionId', { value: 'changed', configurable: true });
  run.attempts[0].cycle = 2;
  const next = indexHarnessExecutions(run);
  assert.equal(next.get(1, 0), null);
  assert.equal(next.get(2, 0), 'changed');
  assert.equal(first.get(1, 0), 'e0');
  assert.equal(harnessExecutionRef(run, 2, 0), 'changed');
  assert.equal(next.get(2, -1), null);
  assert.equal(next.get(2, NaN), null);
});
