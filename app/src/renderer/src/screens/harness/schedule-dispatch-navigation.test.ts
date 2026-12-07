import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BackgroundApi, BackgroundDispatch, BackgroundScheduleView, HarnessRun } from '@purpleflow/core';
import { HarnessOperations } from './operations';
import { SchedulesOperations } from './schedules-operations';
import { prepareScheduleNavigation } from './schedule-navigation';

const project = 'C:/Projects/A';
function run(id: string): HarnessRun {
  return {
    id,
    projectPath: project,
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
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}
const view: BackgroundScheduleView = {
  state: {
    schedule: { id: 'schedule', revision: 1, enabled: true, firstDue: 0, periodMs: 60_000, timeZone: 'Europe/Moscow' },
    nextDue: 60_000,
    activeRunId: null,
    paused: false,
    pending: false,
    reason: null,
  },
  snapshot: {
    project,
    request: 'Import',
    workflow: { version: 2, name: 'Import', stages: [], edges: [] },
    baseSha: 'commit',
    digest: 'digest',
  },
  permission: { choice: 'allowExact', programs: [], grantDigest: 'grant' },
  participation: [],
};
function schedules(dispatch: () => Promise<BackgroundDispatch>) {
  const unused = async () => {
    throw new Error('Unexpected non-dispatch operation');
  };
  const api: BackgroundApi = {
    previewBackgroundSchedule: unused,
    saveBackgroundSchedule: unused,
    listBackgroundSchedules: async () => [view],
    runBackgroundSchedule: dispatch,
    resumeBackgroundSchedule: unused,
    revokeBackgroundSchedule: unused,
    stopBackgroundScheduleRun: unused,
  };
  return new SchedulesOperations(project, api);
}

test('real schedule dispatch and history retain the latest gesture across both gesture and response orders', async () => {
  for (const gestureOrder of ['manual-first', 'history-first'])
    for (const responseOrder of ['dispatch-first', 'history-first']) {
      const operations = new HarnessOperations(project);
      const selection = operations.selectionRef();
      const dispatch = deferred<BackgroundDispatch>();
      const historyRead = deferred<HarnessRun | null>();
      const controller = schedules(() => dispatch.promise);
      const commits: string[] = [];
      const reads: string[] = [];
      const prepare = () =>
        prepareScheduleNavigation({
          operations,
          selection,
          mounted: () => true,
          api: {
            getHarnessRun: async (id) => {
              reads.push(id);
              return id === 'history-Y' ? historyRead.promise : run(id);
            },
          },
          commit: (_generation, id) => commits.push(id),
          fail: () => assert.fail('unexpected addressed read failure'),
        });
      let manualNavigation: Promise<boolean> | undefined;
      const manualClick = () => {
        const intent = prepare();
        assert.ok(intent);
        return controller.run(view, (result) => {
          manualNavigation = intent.open(result.runId);
        });
      };
      const historyClick = () => {
        const intent = prepare();
        assert.ok(intent);
        return intent.open('history-Y');
      };
      let manual: Promise<void>;
      let history: Promise<boolean>;
      if (gestureOrder === 'manual-first') {
        manual = manualClick();
        assert.equal(controller.snapshot().busy, true);
        history = historyClick();
      } else {
        history = historyClick();
        manual = manualClick();
      }
      const result = { runId: 'manual-X', joined: gestureOrder === 'history-first' };
      if (responseOrder === 'dispatch-first') {
        dispatch.resolve(result);
        await manual;
        await manualNavigation;
        historyRead.resolve(run('history-Y'));
      } else {
        historyRead.resolve(run('history-Y'));
        await history;
        dispatch.resolve(result);
      }
      await manual;
      await history;
      await manualNavigation;
      const latest = gestureOrder === 'manual-first' ? 'history-Y' : 'manual-X';
      assert.deepEqual(commits, [latest], `${gestureOrder}/${responseOrder}`);
      assert.equal(operations.selectedRunId, latest);
      assert.match(controller.snapshot().notice, /manual-X/);
      assert.doesNotMatch(controller.snapshot().notice, /открыт/);
      if (gestureOrder === 'manual-first') assert.deepEqual(reads, ['history-Y']);
    }
});

test('a late dispatch-bound addressed error cannot overwrite a newer history selection', async () => {
  const operations = new HarnessOperations(project);
  const selection = operations.selectionRef();
  const dispatch = deferred<BackgroundDispatch>();
  const manualRead = deferred<HarnessRun | null>();
  const controller = schedules(() => dispatch.promise);
  const failures: string[] = [];
  const commits: string[] = [];
  const prepare = () =>
    prepareScheduleNavigation({
      operations,
      selection,
      mounted: () => true,
      api: { getHarnessRun: async (id) => (id === 'manual-X' ? manualRead.promise : run(id)) },
      commit: (_generation, id) => commits.push(id),
      fail: (error) => failures.push(String(error)),
    });
  const older = prepare();
  assert.ok(older);
  let manualNavigation: Promise<boolean> | undefined;
  const manual = controller.run(view, (result) => {
    manualNavigation = older.open(result.runId);
  });
  dispatch.resolve({ runId: 'manual-X', joined: true });
  await manual;
  const newer = prepare();
  assert.ok(newer);
  await newer.open('history-Y');
  manualRead.reject(new Error('old manual addressed read failed'));
  await manualNavigation;
  assert.deepEqual(failures, []);
  assert.deepEqual(commits, ['history-Y']);
  assert.equal(operations.selectedRunId, 'history-Y');
});

test('one prepared gesture cannot start two addressed reads or be reused after a project switch', async () => {
  const operations = new HarnessOperations(project);
  let reads = 0;
  const intent = prepareScheduleNavigation({
    operations,
    selection: operations.selectionRef(),
    mounted: () => true,
    api: {
      getHarnessRun: async (id) => {
        reads++;
        return run(id);
      },
    },
    commit: () => {},
    fail: () => assert.fail(),
  });
  assert.ok(intent);
  const first = intent.open('first');
  assert.equal(await intent.open('duplicate'), false);
  await first;
  assert.equal(reads, 1);
  const next = prepareScheduleNavigation({
    operations,
    selection: operations.selectionRef(),
    mounted: () => true,
    api: {
      getHarnessRun: async (id) => {
        reads++;
        return run(id);
      },
    },
    commit: () => assert.fail(),
    fail: () => assert.fail(),
  });
  assert.ok(next);
  operations.selectProject('C:/Projects/B');
  assert.equal(await next.open('old-project'), false);
  assert.equal(reads, 1);
});
