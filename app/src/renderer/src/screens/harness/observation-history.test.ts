import assert from 'node:assert/strict';
import test from 'node:test';
import type { HarnessRun } from '@purpleflow/core';
import { emptyObservationFilter, filterObservedRuns } from './observation-history';

test('history filters compose within the supplied authorized projects and bind a reason to the selected stage', () => {
  const runs = [
    {
      id: 'one',
      projectPath: 'project1',
      status: 'running',
      workflow: { name: 'scenario1', stages: [{ id: 'a' }, { id: 'b' }] },
      attempts: [
        {
          stages: [
            { stageId: 'a', status: 'passed' },
            { stageId: 'b', status: 'waiting' },
          ],
        },
      ],
    },
    {
      id: 'two',
      projectPath: 'project2',
      status: 'interrupted',
      workflow: { name: 'scenario2', stages: [{ id: 'b' }] },
      attempts: [{ stages: [{ stageId: 'b', status: 'blocked' }] }],
    },
  ] as HarnessRun[];
  assert.equal(filterObservedRuns(runs, emptyObservationFilter()).length, 2);
  assert.deepEqual(
    filterObservedRuns(runs, { project: 'project1', scenario: 'scenario1', stage: 'b', reason: 'waiting' }).map((run) => run.id),
    ['one'],
  );
  assert.deepEqual(filterObservedRuns(runs, { ...emptyObservationFilter(), stage: 'a', reason: 'waiting' }), []);
  assert.deepEqual(
    filterObservedRuns(runs, { ...emptyObservationFilter(), reason: 'interrupted' }).map((run) => run.id),
    ['two'],
  );
  assert.deepEqual(filterObservedRuns(runs, { ...emptyObservationFilter(), project: 'unavailable-project' }), []);
});
