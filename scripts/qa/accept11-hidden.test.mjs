import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import {
  SOURCE,
  options,
  paths,
  environment,
  rebaseWorkflow,
  unionMs,
  assertExport,
  assertTiming,
  captureCurrentCenter,
  assertRequestNavigation,
  requestTargetGeometry,
  closeOwnedApplication,
} from './accept11-hidden.mjs';

const root = 'D:/CodexAcceptance/h11-hidden-220ad98-24b80130-c51a-4388-aa7b-fc0117b3f58b';
const original = 'D:/CodexAcceptance/h11-gui-0acf0fc/trial-1';

test('default CLI and module import have no SDK/product/profile effects; run requires the exact explicit source GO', () => {
  assert.equal(fs.existsSync(root), false);
  assert.deepEqual(options(['--root', root]), { root, run: false });
  assert.deepEqual(options(['--root', root, '--run', '--go', SOURCE]), { root, run: true, go: SOURCE });
  for (const args of [
    [],
    ['--root'],
    ['--root', root, '--run'],
    ['--root', root, '--go', SOURCE],
    ['--root', root, '--run', '--go', 'wrong'],
    ['--root', root, '--unknown'],
    ['--root', root, '--root', root],
    ['--root', root, '--run', '--run'],
  ])
    assert.throws(() => options(args));
  assert.equal(fs.existsSync(root), false);
  const source = fs.readFileSync(new URL('./accept11-hidden.mjs', import.meta.url), 'utf8');
  assert.equal(source.includes("from '@playwright"), false);
  assert.equal(source.includes("from '@purpleflow/core'"), false);
  assert.ok(source.indexOf("require('@playwright/test')") > source.indexOf('async function run('));
});

test('outputs are scoped to a new H11 D root, never the original fixture or another acceptance', () => {
  const p = paths(root);
  for (const value of Object.values(p)) assert.ok(path.relative(root, value) && !path.relative(root, value).startsWith('..'));
  for (const invalid of [
    original,
    'D:/CodexAcceptance/h09-profile',
    'C:/CodexAcceptance/h11-hidden-220ad98-24b80130-c51a-4388-aa7b-fc0117b3f58b',
    root + '/../../trial-1',
    root + '/profile',
    '//server/share/' + root,
    root + ':stream',
    root + ' ',
    root.replace('h11-hidden', 'h06-hidden'),
  ])
    assert.throws(() => paths(invalid));
});

test('launch environment is a closed H11 whitelist, with no inherited model, proxy, renderer or Node flags', () => {
  const env = environment(root),
    p = paths(root);
  for (const field of [
    'CODEX_HOME',
    'OPENAI_API_KEY',
    'GEMINI_API_KEY',
    'NODE_OPTIONS',
    'NODE_COMPILE_CACHE',
    'ELECTRON_RUN_AS_NODE',
    'ELECTRON_RENDERER_URL',
    'PURPLEFLOW_CAPTURE',
    'PURPLEFLOW_E2E_SHOW',
    'HTTP_PROXY',
    'HTTPS_PROXY',
  ])
    assert.equal(Object.hasOwn(env, field), false);
  assert.equal(env.PURPLEFLOW_USER_DATA, p.profile);
  assert.equal(env.TEMP, p.temp);
  assert.equal(env.TMP, p.temp);
  assert.equal(env.HOME, p.home);
  assert.equal(env.PURPLEFLOW_HIDDEN, '1');
  assert.equal(env.PURPLEFLOW_E2E_NATIVE_BACKGROUND, '1');
  assert.equal(env.GIT_CONFIG_NOSYSTEM, '1');
  assert.equal(env.GIT_CONFIG_GLOBAL, path.join(p.temp, 'empty.gitconfig'));
});

test('reviewed graph rebasing is immutable and keeps exactly the fixed Python commands, routes and manual profile', () => {
  const graph = JSON.parse(fs.readFileSync(path.join(original, 'evidence/workflow.json'), 'utf8'));
  const frozen = JSON.stringify(graph),
    project = paths(root).project,
    rebased = rebaseWorkflow(graph, project);
  assert.equal(JSON.stringify(graph), frozen);
  assert.deepEqual(rebased.edges, graph.edges);
  for (const stage of rebased.stages) {
    if (stage.kind === 'external') {
      assert.deepEqual(
        stage,
        graph.stages.find((s) => s.id === stage.id),
      );
      continue;
    }
    assert.equal(stage.args[2], project);
    assert.ok(stage.args[1].startsWith(path.join(project, 'scripts') + path.sep));
    assert.equal(stage.command, 'C:\\Python312\\python.exe');
    assert.equal(stage.isolation, 'trusted-host');
  }
  const altered = structuredClone(graph);
  altered.stages[0].args[1] = 'D:\\unreviewed\\other.py';
  assert.throws(() => rebaseWorkflow(altered, project));
  const extra = structuredClone(graph);
  extra.stages[0].args.push('extra');
  assert.throws(() => rebaseWorkflow(extra, project));
  assert.equal(fs.existsSync(root), false);
});

test('independent interval union does not add parallel work or modify input', () => {
  const intervals = [
      [5, 10],
      [0, 7],
      [10, 12],
      [20, 25],
    ],
    before = structuredClone(intervals);
  assert.equal(unionMs(intervals), 17);
  assert.deepEqual(intervals, before);
  assert.equal(unionMs([]), 0);
  assert.throws(() => unionMs([[8, 3]]));
  assert.throws(() => unionMs([[0, Infinity]]));
});

function exportFixture() {
  const stages = [...Array.from({ length: 6 }, (_v, i) => ({ id: `program-${i}`, kind: 'program' })), { id: 'external', kind: 'external' }];
  const run = {
    projectPath: 'D:\\synthetic\\private',
    request: 'H11_PRIVATE_REQUEST_MARKER_NEVER_EXPORT A',
    workflow: { stages },
    attempts: [
      {
        cycle: 1,
        stages: stages.map((s, i) => ({ stageId: s.id, status: i === 3 ? 'failed' : 'passed', artifacts: ['h11-evidence/run-a.txt'] })),
      },
    ],
  };
  const value = {
    version: 1,
    modelCalls: null,
    cost: null,
    rows: stages.map((s, i) => ({
      stage: i + 1,
      cycle: 1,
      kind: s.kind,
      status: i === 3 ? 'failed' : 'passed',
      modelCalls: null,
      cost: null,
      costSource: null,
      usage: null,
      usageSource: null,
      tools: [],
    })),
  };
  return { run, value };
}
test('export checks reject plain and JSON-escaped private paths, requests and artifact strings; unknown remains null', () => {
  const { run, value } = exportFixture();
  assert.doesNotThrow(() => assertExport(value, run));
  for (const privateText of [run.projectPath, run.request, 'h11-evidence/run-a.txt'])
    assert.throws(() => assertExport(JSON.parse(JSON.stringify({ ...value, leaked: privateText })), run));
  assert.throws(() => assertExport({ ...value, cost: 0 }, run));
  assert.throws(() => assertExport({ ...value, modelCalls: 1 }, run));
});

test('SOURCE missing-external counterexample and changed order/outcomes cannot satisfy the export check', () => {
  const { run, value } = exportFixture();
  assert.throws(() => assertExport({ ...value, rows: value.rows.slice(0, 6) }, run));
  const wrongKind = structuredClone(value);
  wrongKind.rows[6].kind = 'program';
  assert.throws(() => assertExport(wrongKind, run));
  const changed = structuredClone(value);
  changed.rows[3].status = 'passed';
  assert.throws(() => assertExport(changed, run));
  const unknown = structuredClone(value);
  unknown.rows[6].cost = 0;
  assert.throws(() => assertExport(unknown, run));
  const tools = structuredClone(value);
  tools.rows[6].tools = [{ operation: 'shell' }];
  assert.throws(() => assertExport(tools, run));
});

test('all three exported times are independently checked, including positive wait outside parallel active work', () => {
  const at = (n) => new Date(1700000000000 + n).toISOString();
  const run = {
    status: 'passed',
    createdAt: at(0),
    updatedAt: at(40),
    attempts: [
      {
        stages: [
          { observation: { intervals: [{ status: 'running', from: at(0), to: at(10) }] } },
          { observation: { intervals: [{ status: 'running', from: at(5), to: at(15) }] } },
          {
            observation: {
              intervals: [
                { status: 'pending', from: at(0), to: at(3) },
                { status: 'waiting', from: at(15), to: at(30) },
              ],
            },
          },
        ],
      },
    ],
  };
  const value = { activeMs: 15, waitOnlyMs: 15, elapsedMs: 40 };
  assert.doesNotThrow(() => assertTiming(value, run));
  for (const field of Object.keys(value)) assert.throws(() => assertTiming({ ...value, [field]: value[field] + 1 }, run), field);
  const noWait = structuredClone(run);
  noWait.attempts[0].stages[2].observation.intervals.pop();
  assert.throws(() => assertTiming({ ...value, waitOnlyMs: 0 }, noWait));
});

test('restart capture obtains the current page locator and refuses a disposed first generation', async () => {
  const first = { closed: false, generation: 1 },
    second = { closed: false, generation: 2 };
  const page = (owner) => ({
    getByRole(role, options) {
      assert.equal(role, 'region');
      assert.equal(options.name, 'Уведомления и центр запросов');
      return { owner };
    },
  });
  const capture = async (locator) => {
    assert.equal(locator.owner.closed, false, 'closed Page locator');
    return locator.owner.generation;
  };
  const old = page(first).getByRole('region', { name: 'Уведомления и центр запросов' });
  assert.equal(await captureCurrentCenter(page(first), capture, 'first'), 1);
  first.closed = true;
  await assert.rejects(capture(old), /closed Page locator/);
  assert.equal(await captureCurrentCenter(page(second), capture, 'restart'), 2);
});

test('a no-op request button, preselected B or an offscreen target cannot pass A to exact B navigation', () => {
  const expected = { from: 'request A', to: 'request B', targetId: 'stage-B' };
  const before = { selection: 'request A', targetPresent: false };
  const after = { selection: 'request B', targetId: 'stage-B', intersectionArea: 10 };
  assert.doesNotThrow(() => assertRequestNavigation(before, after, expected));
  assert.throws(() => assertRequestNavigation(before, { ...after, selection: 'request A' }, expected));
  assert.throws(() => assertRequestNavigation({ ...before, selection: 'request B' }, after, expected));
  assert.throws(() => assertRequestNavigation({ ...before, targetPresent: true }, after, expected));
  assert.throws(() => assertRequestNavigation(before, { ...after, intersectionArea: 0 }, expected));
});

test('navigation geometry reads both ancestor clip axes without scrolling the target', () => {
  const saved = ['innerWidth', 'innerHeight', 'getComputedStyle'].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
  Object.assign(globalThis, { innerWidth: 800, innerHeight: 600, getComputedStyle: () => ({ overflowX: 'hidden', overflowY: 'auto' }) });
  let box = { left: 500, right: 600, top: 20, bottom: 60 };
  const node = {
    id: 'stage-B',
    scrollIntoView() {
      assert.fail('pre-navigation geometry must not scroll');
    },
    getBoundingClientRect: () => box,
    parentElement: {
      parentElement: null,
      clientLeft: 0,
      clientTop: 0,
      clientWidth: 400,
      clientHeight: 200,
      getBoundingClientRect: () => ({ left: 0, top: 0 }),
    },
  };
  try {
    assert.equal(requestTargetGeometry(node).intersectionArea, 0);
    box = { left: 20, right: 120, top: 300, bottom: 340 };
    assert.equal(requestTargetGeometry(node).intersectionArea, 0);
    box = { left: 20, right: 120, top: 20, bottom: 60 };
    assert.equal(requestTargetGeometry(node).intersectionArea, 4000);
  } finally {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

function ownedApplication(close) {
  const child = Object.assign(new EventEmitter(), { pid: 12345, exitCode: null, signalCode: null });
  let closeCalls = 0,
    kills = 0;
  const exit = (code, signal = null) => {
    child.exitCode = code;
    child.signalCode = signal;
    child.emit('exit', code, signal);
  };
  child.kill = () => {
    kills++;
    exit(null, 'SIGTERM');
    return true;
  };
  return {
    child,
    exit,
    counts: () => ({ closeCalls, kills }),
    app: {
      process: () => child,
      async close() {
        closeCalls++;
        return close?.(exit);
      },
    },
  };
}
test('SOURCE hidden failure still closes the owned process and retains the original visibility error', async () => {
  const f = ownedApplication((exit) => exit(0));
  const proof = await closeOwnedApplication(
    f.app,
    async () => {
      throw new Error('visibility failed');
    },
    30,
    10,
  );
  assert.deepEqual(f.counts(), { closeCalls: 1, kills: 0 });
  assert.equal(proof.exitObserved, true);
  assert.equal(proof.exitCode, 0);
  assert.equal(proof.inspectionError, 'Error: visibility failed');
  assert.equal(proof.forcedKill, false);
  assert.equal(proof.timedOut, false);
});
test('a hanging app.close is bounded and forced owned cleanup is recorded as failure, never normal exit0', { timeout: 1000 }, async () => {
  const f = ownedApplication(() => new Promise(() => {}));
  const proof = await closeOwnedApplication(f.app, async () => {}, 5, 10);
  assert.deepEqual(f.counts(), { closeCalls: 1, kills: 1 });
  assert.equal(proof.timedOut, true);
  assert.equal(proof.forcedKill, true);
  assert.equal(proof.wrapperClosed, false);
  assert.equal(proof.exitObserved, true);
  assert.equal(proof.exitCode, null);
  assert.equal(proof.signalCode, 'SIGTERM');
});
test('a hanging inspection cannot prevent the already bounded owned close attempt', { timeout: 1000 }, async () => {
  const f = ownedApplication((exit) => exit(0));
  const proof = await closeOwnedApplication(f.app, () => new Promise(() => {}), 5, 10);
  assert.equal(f.counts().closeCalls, 1);
  assert.equal(proof.exitObserved, true);
  assert.equal(proof.timedOut, true);
});
test('an already signalled exit and an exit emitted inside close preserve their actual reasons without extra kill', async () => {
  const prior = ownedApplication();
  prior.child.signalCode = 'SIGKILL';
  const dead = await closeOwnedApplication(prior.app, () => assert.fail('already exited'), 30, 10);
  assert.equal(dead.preExited, true);
  assert.equal(dead.exitCode, null);
  assert.equal(dead.signalCode, 'SIGKILL');
  assert.equal(prior.counts().kills, 0);
  const live = ownedApplication((exit) => exit(0));
  const normal = await closeOwnedApplication(live.app, async () => {}, 30, 10);
  assert.equal(normal.preExited, false);
  assert.equal(normal.wrapperClosed, true);
  assert.equal(normal.exitObserved, true);
  assert.equal(normal.exitCode, 0);
  assert.equal(live.counts().kills, 0);
});
