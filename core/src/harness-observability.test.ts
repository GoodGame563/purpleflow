import assert from 'node:assert/strict';
import test from 'node:test';
import type { HarnessRun } from './model/harness.js';
import {
  exportHarnessObservation,
  observedTimes,
  projectHarnessRun,
  recordHarnessToolObservation,
  updateHarnessObservation,
} from './services/harness-observability.js';

const at = (ms: number) => new Date(ms).toISOString();
function run(): HarnessRun {
  return {
    id: 'private-run',
    projectPath: 'D:/private/person@example.org',
    request: 'SECRET-CONTROL',
    cycle: 1,
    createdAt: at(0),
    updatedAt: at(0),
    status: 'running',
    workflow: {
      version: 2,
      name: 'private-workflow',
      stages: [
        {
          id: 'left',
          title: 'Private Name',
          role: 'executor',
          kind: 'program',
          command: 'secret-command',
          args: [],
          isolation: 'trusted-host',
          timeoutMs: 100,
        },
        {
          id: 'right',
          title: 'Private Name',
          role: 'executor',
          kind: 'external',
          profile: { model: 'private-model', effort: '', instructions: '', skills: [], tools: [] },
          timeoutMs: 100,
        },
      ],
      edges: [],
    },
    attempts: [
      {
        cycle: 1,
        stages: ['left', 'right'].map((stageId) => ({
          stageId,
          executionId: `private-${stageId}`,
          status: 'pending',
          tools: [],
          artifacts: ['D:/private/SECRET-CONTROL'],
          events: [{ at: at(0), stream: 'stdout', text: 'person@example.org SECRET-CONTROL' }],
        })),
      },
    ],
  };
}
test('parallel active intervals are unioned and waiting concurrent with active is not added', () => {
  assert.deepEqual(
    observedTimes(
      [
        [0, 5],
        [2, 8],
      ],
      [[5, 10]],
    ),
    { activeMs: 8, waitOnlyMs: 2 },
  );
  assert.deepEqual(
    observedTimes(
      [
        [5, 5],
        [8, 2],
        [NaN, 10],
      ],
      [
        [0, 2],
        [1, 4],
      ],
    ),
    { activeMs: 0, waitOnlyMs: 4 },
  );
});

test('queued/running/waiting/terminal transitions produce wall durations without double count', () => {
  const value = run(),
    [left, right] = value.attempts[0].stages;
  updateHarnessObservation(value, at(0), 'epoch1', new Map(value.attempts[0].stages.map((row) => [row, at(0)])));
  left.status = 'running';
  left.startedAt = at(2);
  updateHarnessObservation(value, at(2), 'epoch1');
  right.status = 'waiting';
  right.startedAt = at(4);
  updateHarnessObservation(value, at(4), 'epoch1');
  left.status = 'passed';
  left.finishedAt = at(8);
  left.durationMs = 6;
  updateHarnessObservation(value, at(8), 'epoch1');
  right.status = 'passed';
  right.finishedAt = at(10);
  value.status = 'passed';
  value.updatedAt = at(10);
  updateHarnessObservation(value, at(10), 'epoch1');
  const view = projectHarnessRun(value, 99);
  assert.equal(view.elapsedMs, 10);
  assert.equal(view.activeMs, 6);
  assert.equal(view.waitOnlyMs, 4);
  assert.equal(view.rows[0].processMs, 6);
  assert.equal(view.scriptShare, 1);
  assert.equal(view.rows[1].waitOnlyMs, 6);
});

test('a process restart never credits downtime as active; terminal history is stable', () => {
  const value = run(),
    row = value.attempts[0].stages[0];
  updateHarnessObservation(value, at(0), 'epoch1');
  row.status = 'running';
  row.startedAt = at(1);
  updateHarnessObservation(value, at(1), 'epoch1');
  updateHarnessObservation(value, at(5), 'epoch1');
  const reopened = JSON.parse(JSON.stringify(value)) as HarnessRun;
  reopened.attempts[0].stages[0].status = 'blocked';
  reopened.updatedAt = at(100);
  reopened.status = 'blocked';
  updateHarnessObservation(reopened, at(100), 'epoch2');
  assert.equal(projectHarnessRun(reopened).activeMs, null);
  assert.equal(projectHarnessRun(reopened).observedActiveMs, 4);
  const snapshot = JSON.stringify(reopened.attempts[0].stages[0]);
  updateHarnessObservation(reopened, at(200), 'epoch3');
  assert.equal(JSON.stringify(reopened.attempts[0].stages[0]), snapshot);
});

test('legacy completed/running histories and zero unreported usage are unknown, not zero', () => {
  const value = run(),
    row = value.attempts[0].stages[0];
  row.status = 'passed';
  row.startedAt = at(1);
  row.finishedAt = at(5);
  updateHarnessObservation(value, at(20), 'epoch1');
  const view = projectHarnessRun(value, 20);
  assert.equal(view.rows[0].activeMs, null);
  assert.equal(view.rows[0].usage, null);
  assert.equal(view.rows[0].modelCalls, null);
  assert.equal(view.cost, null);
  assert.equal(view.scriptShare, null);
  assert.deepEqual(view.rows[0].tools, []);
});

test('trusted lifecycle events update one row per ID; completion-only duration remains unknown', () => {
  const value = run(),
    row = value.attempts[0].stages[0];
  updateHarnessObservation(value, at(0), 'epoch');
  recordHarnessToolObservation(row, { id: 'call', operation: 'shell', phase: 'started' }, at(1));
  recordHarnessToolObservation(row, { id: 'call', operation: 'shell', phase: 'started' }, at(2));
  recordHarnessToolObservation(row, { id: 'call', operation: 'shell', phase: 'completed', ok: true }, at(5));
  recordHarnessToolObservation(row, { id: 'call', operation: 'shell', phase: 'completed', ok: true }, at(6));
  recordHarnessToolObservation(row, { id: 'only-result', operation: 'file-change', phase: 'completed', ok: false }, at(7));
  const tools = projectHarnessRun(value, 10).rows[0].tools;
  assert.equal(tools.length, 2);
  assert.equal(tools[0].durationMs, 4);
  assert.equal(tools[0].status, 'passed');
  assert.equal(tools[1].durationMs, null);
  assert.equal(tools[1].status, 'failed');
});

test('anonymized export omits raw text, personal paths, IDs and configuration', () => {
  const value = run();
  updateHarnessObservation(value, at(0), 'epoch');
  const serialized = JSON.stringify(exportHarnessObservation(value, 10));
  for (const secret of [
    'SECRET-CONTROL',
    'person@example.org',
    'private-run',
    'private-model',
    'secret-command',
    'private-left',
    'Private Name',
  ])
    assert.ok(!serialized.includes(secret), secret);
});

test('known usage/cost keep their CLI source while extra receipt fields never enter export', () => {
  const value = run(),
    row = value.attempts[0].stages[0];
  row.agentExecution = {
    backend: 'purpleflow-codex-v1',
    usage: { input: 7, output: 2, cacheRead: 1, cacheWrite: 0, costUsd: 0, private: 'SECRET-CONTROL' },
    terminal: { durationMs: 3 },
  } as unknown as typeof row.agentExecution;
  const view = projectHarnessRun(value, 10).rows[0];
  assert.deepEqual(view.usage, { input: 7, output: 2, cacheRead: 1, cacheWrite: 0 });
  assert.equal(view.cost, 0);
  assert.equal(view.costSource, 'Codex CLI · USD');
  assert.ok(!JSON.stringify(exportHarnessObservation(value, 10)).includes('SECRET-CONTROL'));
});

test('terminal stages cannot display unfinished tools as active or invent their completion time', () => {
  const value = run(),
    row = value.attempts[0].stages[0];
  updateHarnessObservation(value, at(0), 'epoch');
  row.status = 'running';
  updateHarnessObservation(value, at(1), 'epoch');
  recordHarnessToolObservation(row, { id: 'unfinished', operation: 'shell', phase: 'started' }, at(2));
  row.status = 'failed';
  value.status = 'failed';
  value.updatedAt = at(10);
  updateHarnessObservation(value, at(10), 'epoch');
  const tool = projectHarnessRun(value, 10).rows[0].tools[0];
  assert.equal(tool.status, 'unknown');
  assert.equal(tool.finishedAt, undefined);
  assert.equal(tool.durationMs, null);
});

test('imported history has an observation start but no invented queue timestamp', () => {
  const value = run(),
    row = value.attempts[0].stages[0];
  row.status = 'passed';
  row.startedAt = at(1);
  row.finishedAt = at(20);
  updateHarnessObservation(value, at(999), 'epoch');
  const view = projectHarnessRun(value, 999).rows[0];
  assert.equal(view.queuedAt, undefined);
  assert.equal(view.trackedAt, at(999));
  assert.equal(view.activeMs, null);
});

test('only an explicit host creation witness establishes queue time, including for a still-pending legacy row', () => {
  const legacy = run();
  updateHarnessObservation(legacy, at(999), 'new-process');
  const unknown = projectHarnessRun(legacy, 1000).rows[0];
  assert.equal(unknown.queuedAt, undefined);
  assert.equal(unknown.queuedMs, null);
  assert.equal(unknown.activeMs, null);
  const fresh = run(),
    row = fresh.attempts[0].stages[0];
  updateHarnessObservation(fresh, at(999), 'new-process', new Map([[row, at(500)]]));
  const known = projectHarnessRun(fresh, 1000).rows[0];
  assert.equal(known.queuedAt, at(500));
  assert.equal(known.trackedAt, at(999));
  assert.equal(known.queuedMs, 500);
  assert.equal(known.activeMs, 0);
  assert.equal(projectHarnessRun(fresh, 1000).rows[1].queuedAt, undefined);
});

test('adapter reservation and service latency are not execution proof or tool duration', () => {
  const value = run(),
    stage = value.workflow.stages[0],
    row = value.attempts[0].stages[0];
  assert.equal(stage.kind, 'program');
  if (stage.kind !== 'program') return;
  stage.adapterCall = {} as NonNullable<typeof stage.adapterCall>;
  row.status = 'blocked';
  row.launchState = 'reserved';
  row.tools = ['adapter:demo/read'];
  row.durationMs = 25;
  const view = projectHarnessRun(value, 30);
  assert.equal(view.knownToolCalls, 0);
  assert.equal(view.rows[0].processMs, null);
  assert.equal(view.rows[0].adapterServiceMs, 25);
});
