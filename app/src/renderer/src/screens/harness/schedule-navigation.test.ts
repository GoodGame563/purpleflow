import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { HarnessRun } from '@purpleflow/core';
import { HarnessOperations } from './operations';
import { selectScheduleRun } from './schedule-navigation';

const project = 'C:/Projects/A';
function run(id = 'schedule-run', projectPath = project): HarnessRun {
  return {
    id,
    projectPath,
    request: 'Import',
    workflow: { version: 2, name: 'Import', stages: [], edges: [] },
    cycle: 1,
    status: 'passed',
    attempts: [],
    createdAt: '2026-12-05T16:00:00Z',
    updatedAt: '2026-12-05T16:00:00Z',
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((a) => {
    resolve = a;
  });
  return { promise, resolve };
}

test('old project callback before passive child cleanup cannot start a read or select its run under the new project', async () => {
  const operations = new HarnessOperations(project);
  const selection = operations.selectionRef();
  let reads = 0;
  let commits = 0;
  // This closure is the callback held by project A's pending schedule dispatch. It is still mounted.
  const oldCompletion = () =>
    selectScheduleRun({
      operations,
      selection,
      runId: 'schedule-run',
      mounted: () => true,
      api: {
        getHarnessRun: async () => {
          reads++;
          return run();
        },
      },
      commit: () => {
        commits++;
      },
    });
  operations.selectProject('C:/Projects/B');
  assert.equal(await oldCompletion(), false);
  assert.equal(reads, 0);
  assert.equal(commits, 0);
  assert.equal(operations.selectedProject, 'C:/Projects/B');
  assert.equal(operations.selectedRunId, '');
});

test('project switch while the addressed read is pending leaves new project and selection untouched', async () => {
  const operations = new HarnessOperations(project);
  const response = deferred<HarnessRun | null>();
  let commits = 0;
  const pending = selectScheduleRun({
    operations,
    selection: operations.selectionRef(),
    runId: 'schedule-run',
    mounted: () => true,
    api: { getHarnessRun: () => response.promise },
    commit: () => {
      commits++;
    },
  });
  operations.selectProject('C:/Projects/B');
  operations.selectRun('new-project-run');
  const generation = operations.selectedGeneration;
  response.resolve(run());
  assert.equal(await pending, false);
  assert.equal(commits, 0);
  assert.equal(operations.selectedProject, 'C:/Projects/B');
  assert.equal(operations.selectedRunId, 'new-project-run');
  assert.equal(operations.selectedGeneration, generation);
});

test('late same-project callback and pending read cannot steal a newer selection, including reselection of the same ID', async () => {
  for (const newer of ['newer-run', 'old-run']) {
    const operations = new HarnessOperations(project);
    operations.selectRun('old-run');
    const selection = operations.selectionRef();
    const response = deferred<HarnessRun | null>();
    let commits = 0;
    let reads = 0;
    const oldCompletion = () =>
      selectScheduleRun({
        operations,
        selection,
        runId: 'schedule-run',
        mounted: () => true,
        api: {
          getHarnessRun: () => {
            reads++;
            return response.promise;
          },
        },
        commit: () => {
          commits++;
        },
      });
    const pending = oldCompletion();
    operations.selectRun(newer, true);
    const generation = operations.selectedGeneration;
    assert.equal(await oldCompletion(), false);
    assert.equal(reads, 1);
    response.resolve(run());
    assert.equal(await pending, false);
    assert.equal(commits, 0);
    assert.equal(operations.selectedRunId, newer);
    assert.equal(operations.selectedGeneration, generation);
  }
});

test('project A to B to A cannot revive a previous callback even with the original selected run', async () => {
  const operations = new HarnessOperations(project);
  operations.selectRun('old-run');
  const selection = operations.selectionRef();
  operations.selectProject('C:/Projects/B');
  operations.selectProject(project);
  operations.selectRun('old-run');
  assert.equal(
    await selectScheduleRun({
      operations,
      selection,
      runId: 'schedule-run',
      mounted: () => true,
      api: { getHarnessRun: async () => assert.fail('obsolete callback must not read') },
      commit: () => assert.fail('obsolete callback must not commit'),
    }),
    false,
  );
  assert.equal(operations.selectedRunId, 'old-run');
});

test('current canonical Windows result selects pending run and performs UI commit in the same continuation without admitting the read', async () => {
  const operations = new HarnessOperations(project);
  operations.selectRun('old-run');
  let commits = 0;
  const opened = await selectScheduleRun({
    operations,
    selection: operations.selectionRef(),
    runId: 'schedule-run',
    mounted: () => true,
    api: {
      getHarnessRun: async (id) => {
        assert.equal(id, 'schedule-run');
        return run(id, 'c:\\projects\\a\\');
      },
    },
    commit: (generation) => {
      commits++;
      assert.equal(operations.selectedRunId, 'schedule-run');
      assert.equal(operations.selectedGeneration, generation);
    },
  });
  assert.equal(opened, true);
  assert.equal(commits, 1);
  assert.equal(operations.selectionStatus, 'pending');
  assert.equal(operations.canOperateSelectedRun(), false);
  assert.equal(operations.getRun(project, 'schedule-run'), null);
});

test('foreign project, wrong ID, missing run, unmounted observer and active parent action cannot navigate', async () => {
  for (const result of [run('schedule-run', 'C:/Projects/B'), run('wrong-id'), null]) {
    const operations = new HarnessOperations(project);
    operations.selectRun('old-run');
    const generation = operations.selectedGeneration;
    assert.equal(
      await selectScheduleRun({
        operations,
        selection: operations.selectionRef(),
        runId: 'schedule-run',
        mounted: () => true,
        api: { getHarnessRun: async () => result },
        commit: () => assert.fail('unverified run cannot select'),
      }),
      false,
    );
    assert.equal(operations.selectedGeneration, generation);
    assert.equal(operations.selectedRunId, 'old-run');
  }
  const operations = new HarnessOperations(project);
  const selection = operations.selectionRef();
  for (const mounted of [false, true]) {
    if (mounted) operations.begin();
    assert.equal(
      await selectScheduleRun({
        operations,
        selection,
        runId: 'schedule-run',
        mounted: () => mounted,
        api: { getHarnessRun: async () => assert.fail('unmounted/busy observer cannot read') },
        commit: () => assert.fail('cannot select'),
      }),
      false,
    );
  }
});
