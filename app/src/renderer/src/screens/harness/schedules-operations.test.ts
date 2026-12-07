import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BackgroundApi, BackgroundSchedulePreview, BackgroundScheduleView, HarnessRun } from '@purpleflow/core';
import { newScheduleDraft, scheduleFromDraft, scheduleHistory, SchedulesOperations } from './schedules-operations';

const preview = (project = 'project', request = 'Import'): BackgroundSchedulePreview => ({
  snapshot: { project, request, baseSha: 'commit', digest: 'snapshot', workflow: { version: 2, name: 'Import', stages: [], edges: [] } },
  programs: [
    { stageId: 'python', interpreter: { path: 'python.exe', sha256: 'python-sha' }, script: { path: 'import.py', sha256: 'script-sha' } },
  ],
  grantDigest: 'grant',
});
const view = (): BackgroundScheduleView => ({
  state: {
    schedule: { id: 'schedule', revision: 3, enabled: true, firstDue: 0, periodMs: 60_000, timeZone: 'Europe/Moscow' },
    nextDue: 60_000,
    activeRunId: 'exact-run',
    paused: false,
    pending: false,
    reason: null,
  },
  snapshot: preview().snapshot,
  permission: { choice: 'allowExact', programs: preview().programs, grantDigest: 'grant' },
  participation: [],
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}
function api(overrides: Partial<BackgroundApi> = {}): BackgroundApi {
  return {
    previewBackgroundSchedule: async (project, request) => preview(project, request),
    saveBackgroundSchedule: async () => view(),
    listBackgroundSchedules: async () => [view()],
    runBackgroundSchedule: async () => ({ runId: 'exact-run', joined: true }),
    resumeBackgroundSchedule: async () => view(),
    revokeBackgroundSchedule: async () => view(),
    stopBackgroundScheduleRun: async () => view(),
    ...overrides,
  };
}
function edit(ops: SchedulesOperations) {
  ops.edit();
  ops.change({ request: 'Import' });
}

test('schedule history includes only the selected project and schedule, newest first', () => {
  const run = (id: string, projectPath: string, scheduleId: string): HarnessRun => ({
    id,
    projectPath,
    request: 'Import',
    workflow: preview().snapshot.workflow,
    cycle: 1,
    status: 'passed',
    attempts: [],
    createdAt: `2026-12-05T${id === 'newer' ? '16' : '15'}:00:00Z`,
    updatedAt: '2026-12-05T16:00:00Z',
    background: { claim: { scheduleId, revision: 3, runId: id, slot: 1, generation: 'internal' }, snapshotDigest: 'digest' },
  });
  const ordinary = run('ordinary', 'project', 'schedule');
  delete ordinary.background;
  const runs = [
    run('older', 'project', 'schedule'),
    run('foreign-project', 'other-project', 'schedule'),
    run('foreign-schedule', 'project', 'other-schedule'),
    ordinary,
    run('newer', 'project', 'schedule'),
  ];
  assert.deepEqual(
    scheduleHistory(runs, 'project', 'schedule').map((item) => item.id),
    ['newer', 'older'],
  );
  assert.equal(runs[0].id, 'older');
  const windows = run('windows', 'C:\\Projects\\Import', 'schedule');
  assert.deepEqual(
    scheduleHistory([windows], 'c:/projects/import/', 'schedule').map((item) => item.id),
    ['windows'],
  );
  assert.deepEqual(scheduleHistory([windows], 'c:/projects/other', 'schedule'), []);
  assert.deepEqual(scheduleHistory([run('linux', '/Projects/Import', 'schedule')], '/projects/import', 'schedule'), []);
  const unc = run('unc', '\\\\Server\\Share\\Import', 'schedule');
  assert.deepEqual(
    scheduleHistory([unc], '//server/share/import', 'schedule').map((item) => item.id),
    ['unc'],
  );
});

test('new schedule starts in the future; ISO offset and elapsed minutes survive conversion independently of display zone', () => {
  const draft = {
    ...newScheduleDraft(0),
    request: 'Import',
    firstDue: '2026-12-05T18:00:00+03:00',
    minutes: '15',
    timeZone: 'America/New_York',
  };
  assert.ok(Date.parse(newScheduleDraft(1234).firstDue) > 1234);
  const schedule = scheduleFromDraft(draft);
  assert.equal(new Date(schedule.firstDue).toISOString(), '2026-12-05T15:00:00.000Z');
  assert.equal(schedule.periodMs, 900_000);
  assert.equal(schedule.revision, 1);
  for (const minutes of ['', '0', '-1', '1.1', '1e3', '9999999999999999']) assert.throws(() => scheduleFromDraft({ ...draft, minutes }));
  assert.throws(() => scheduleFromDraft({ ...draft, firstDue: '2026-12-05T18:00' }), /смещением/);
  assert.throws(() => scheduleFromDraft({ ...draft, timeZone: 'Invalid/Zone' }), /пояс/);
});

test('save defaults to deny and sends exact preview with expected revision; editing never inherits old allowExact', async () => {
  const calls: unknown[][] = [];
  const ops = new SchedulesOperations(
    'project',
    api({
      saveBackgroundSchedule: async (...args) => {
        calls.push(args);
        return view();
      },
    }),
  );
  ops.edit(view());
  assert.equal(ops.snapshot().choice, 'deny');
  assert.equal(ops.snapshot().preview, null);
  await ops.preview();
  const checked = ops.snapshot().preview;
  await ops.save();
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'project');
  assert.equal(calls[0][2], 3);
  assert.equal(calls[0][3], checked);
  assert.equal(calls[0][4], 'deny');
  assert.equal((calls[0][1] as { revision: number }).revision, 4);
});

test('any draft edit and each preview invalidate explicit permission, including racing previews', async () => {
  const older = deferred<BackgroundSchedulePreview>();
  let count = 0;
  const ops = new SchedulesOperations(
    'project',
    api({ previewBackgroundSchedule: async () => (++count === 1 ? older.promise : preview()) }),
  );
  edit(ops);
  const first = ops.preview();
  await ops.preview();
  ops.choose('allowExact');
  assert.equal(ops.snapshot().choice, 'allowExact');
  older.resolve({ ...preview(), grantDigest: 'old-grant' });
  await first;
  assert.equal(ops.snapshot().preview?.grantDigest, 'grant');
  ops.change({ minutes: '5' });
  assert.equal(ops.snapshot().choice, 'deny');
  assert.equal(ops.snapshot().preview, null);
  await ops.preview();
  ops.choose('allowExact');
  const next = ops.preview();
  assert.equal(ops.snapshot().choice, 'deny');
  await next;
});

test('stale preview cannot authorize edited request, new editor, disposed project, or foreign project', async () => {
  const pending = deferred<BackgroundSchedulePreview>();
  const ops = new SchedulesOperations('project', api({ previewBackgroundSchedule: () => pending.promise }));
  edit(ops);
  const check = ops.preview();
  ops.change({ request: 'Another import' });
  pending.resolve(preview());
  await check;
  assert.equal(ops.snapshot().preview, null);
  const other = new SchedulesOperations('another-project', api({ previewBackgroundSchedule: async () => preview() }));
  edit(other);
  await other.preview();
  other.choose('allowExact');
  assert.equal(other.snapshot().choice, 'deny');
  assert.match(other.snapshot().error, /другой проект/);
  const disposed = new SchedulesOperations('project', api());
  edit(disposed);
  const checkDisposed = disposed.preview();
  disposed.dispose();
  await checkDisposed;
  assert.equal(disposed.snapshot().preview, null);
});

test('canonical casing of the same Windows project retains the exact Core preview without allowing a foreign root', async () => {
  const checked = preview('C:\\Projects\\Import');
  const ops = new SchedulesOperations('c:/projects/import/', api({ previewBackgroundSchedule: async () => checked }));
  edit(ops);
  await ops.preview();
  ops.choose('allowExact');
  assert.equal(ops.snapshot().preview, checked);
  assert.equal(ops.snapshot().choice, 'allowExact');
  const foreign = new SchedulesOperations('c:/projects/other', api({ previewBackgroundSchedule: async () => checked }));
  edit(foreign);
  await foreign.preview();
  foreign.choose('allowExact');
  assert.equal(foreign.snapshot().preview, null);
  assert.equal(foreign.snapshot().choice, 'deny');
});

test('busy prevents duplicate command and editing; joined manual result opens exactly returned run', async () => {
  const pending = deferred<{ runId: string; joined: boolean }>();
  const opened: string[] = [];
  let calls = 0;
  const ops = new SchedulesOperations(
    'project',
    api({
      runBackgroundSchedule: async (project, id, revision) => {
        assert.deepEqual([project, id, revision], ['project', 'schedule', 3]);
        calls++;
        return pending.promise;
      },
    }),
  );
  const first = ops.run(view(), (result) => opened.push(result.runId));
  await ops.run(view(), () => assert.fail('duplicate'));
  ops.edit();
  assert.equal(ops.snapshot().draft, null);
  assert.equal(calls, 1);
  pending.resolve({ runId: 'existing-run', joined: true });
  await first;
  assert.deepEqual(opened, ['existing-run']);
  assert.match(ops.snapshot().notice, /Уже выполняется.*existing-run/);
});

test('older list cannot overwrite mutation refresh and a successful refresh cannot hide action failure', async () => {
  const older = deferred<BackgroundScheduleView[]>();
  let count = 0;
  const ops = new SchedulesOperations(
    'project',
    api({
      listBackgroundSchedules: () => (++count === 1 ? older.promise : Promise.resolve([view()])),
      resumeBackgroundSchedule: async () => {
        throw new Error('BLOCKER_UNRESOLVED');
      },
    }),
  );
  const first = ops.refresh();
  await ops.resume(view());
  older.resolve([]);
  await first;
  assert.equal(ops.snapshot().items.length, 1);
  assert.equal(ops.snapshot().error, 'BLOCKER_UNRESOLVED');
});

test('revoke, resume and stop are separate project-scoped actions; stop targets exact active run and preserves unknown state', async () => {
  const calls: unknown[][] = [];
  const ops = new SchedulesOperations(
    'project',
    api({
      revokeBackgroundSchedule: async (...args) => {
        calls.push(['revoke', ...args]);
        return view();
      },
      resumeBackgroundSchedule: async (...args) => {
        calls.push(['resume', ...args]);
        return view();
      },
      stopBackgroundScheduleRun: async (...args) => {
        calls.push(['stop', ...args]);
        return view();
      },
    }),
  );
  edit(ops);
  await ops.preview();
  ops.choose('allowExact');
  await ops.revoke(view());
  assert.equal(ops.snapshot().choice, 'deny');
  assert.equal(ops.snapshot().preview, null);
  await ops.resume(view());
  await ops.stop(view());
  assert.deepEqual(calls, [
    ['revoke', 'project', 'schedule', 3],
    ['resume', 'project', 'schedule', 3],
    ['stop', 'project', 'schedule', 'exact-run'],
  ]);
  assert.match(ops.snapshot().notice, /завершение не подтверждено/);
});

test('failed save keeps editor with denial decision and reports failure instead of success', async () => {
  const ops = new SchedulesOperations(
    'project',
    api({
      saveBackgroundSchedule: async () => {
        throw new Error('REVISION_CONFLICT');
      },
    }),
  );
  edit(ops);
  await ops.preview();
  await ops.save();
  assert.ok(ops.snapshot().draft);
  assert.equal(ops.snapshot().choice, 'deny');
  assert.equal(ops.snapshot().notice, '');
  assert.equal(ops.snapshot().error, 'REVISION_CONFLICT');
});
