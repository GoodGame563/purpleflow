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
  assertObservedClose,
  capturePng,
} from './accept11-hidden.mjs';

const root = 'D:/CodexAcceptance/h11-hidden-ef75c57-e9638be7-c5c6-40da-a311-d22f4191af62';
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
  assert.equal(env.PURPLEFLOW_E2E_OFFSCREEN, '1');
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
          { stageId: 'gate', executionId: 'gate-A', observation: { intervals: [{ status: 'running', from: at(0), to: at(10) }] } },
          { stageId: 'left', executionId: 'left-A', observation: { intervals: [{ status: 'running', from: at(5), to: at(15) }] } },
          {
            stageId: 'external-report',
            executionId: 'external-A',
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
  assert.doesNotThrow(() => assertTiming(value, run, 'external-A'));
  for (const field of Object.keys(value))
    assert.throws(() => assertTiming({ ...value, [field]: value[field] + 1 }, run, 'external-A'), field);
  const noWait = structuredClone(run);
  noWait.attempts[0].stages[2].observation.intervals.pop();
  assert.throws(() => assertTiming({ ...value, waitOnlyMs: 0 }, noWait, 'external-A'));
  assert.throws(() => assertTiming(value, run, 'different-external'));
  const gateOnly = {
    status: 'passed',
    createdAt: at(0),
    updatedAt: at(40),
    attempts: [
      {
        stages: [
          {
            stageId: 'gate',
            executionId: 'gate-A',
            observation: {
              intervals: [
                { status: 'pending', from: at(0), to: at(8) },
                { status: 'running', from: at(10), to: at(20) },
              ],
            },
          },
          { stageId: 'external-report', executionId: 'external-A', observation: { intervals: [] } },
        ],
      },
    ],
  };
  assert.throws(() => assertTiming({ activeMs: 10, waitOnlyMs: 8, elapsedMs: 40 }, gateOnly, 'external-A'), /no observed waiting/);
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
  let closeCalls = 0;
  const exit = (code, signal = null) => {
    child.exitCode = code;
    child.signalCode = signal;
    child.emit('exit', code, signal);
  };
  child.kill = () => assert.fail('Neither main nor wrapper may be killed');
  return {
    child,
    exit,
    count: () => closeCalls,
    app: {
      process: () => child,
      evaluate: async () => 22222, // Actual main and Windows cmd-wrapper are distinct.
      async close() {
        closeCalls++;
        return close?.(exit);
      },
    },
  };
}
const absent = () => {
  throw Object.assign(new Error('gone'), { code: 'ESRCH' });
};
test('SOURCE hidden failure still attempts qualified main/wrapper close and retains the inspection error', async () => {
  const f = ownedApplication((exit) => exit(0));
  const proof = await closeOwnedApplication(
    f.app,
    async () => {
      throw new Error('visibility failed');
    },
    30,
    absent,
  );
  assert.equal(f.count(), 1);
  assert.equal(proof.wrapper.pid, 12345);
  assert.equal(proof.wrapper.code, 0);
  assert.equal(proof.main.pid, 22222);
  assert.equal(proof.main.state, 'not-running-observed');
  assert.equal(proof.main.exitCode, null);
  assert.equal(proof.inspectionError, 'Error: visibility failed');
  assert.throws(() => assertObservedClose(proof));
});
test('a hanging app.close remains bounded and STOP without killing either process', { timeout: 1000 }, async () => {
  const f = ownedApplication(() => new Promise(() => {}));
  const proof = await closeOwnedApplication(
    f.app,
    async () => {},
    5,
    () => true,
  );
  assert.equal(f.count(), 1);
  assert.equal(proof.close, 'pending');
  assert.equal(proof.main.state, 'running-observed');
  assert.equal(proof.main.exitCode, null);
  assert.throws(() => assertObservedClose(proof));
});
test('a hanging inspection cannot prevent the already bounded normal close attempt', { timeout: 1000 }, async () => {
  const f = ownedApplication((exit) => exit(0));
  const proof = await closeOwnedApplication(f.app, () => new Promise(() => {}), 5, absent);
  assert.equal(f.count(), 1);
  assert.equal(proof.inspectionTimedOut, true);
  assert.throws(() => assertObservedClose(proof));
});
test('ESRCH proves only main absence; live, reused, EPERM and unknown main never pass on wrapper exit0', async () => {
  const f = ownedApplication((exit) => exit(0));
  const normal = await closeOwnedApplication(f.app, async () => {}, 30, absent);
  assert.doesNotThrow(() => assertObservedClose(normal));
  assert.equal(normal.main.exitCode, null);
  assert.equal(normal.wrapper.code, 0);
  for (const exists of [
    () => true,
    () => {
      throw Object.assign(new Error('denied'), { code: 'EPERM' });
    },
    () => undefined,
  ]) {
    const other = ownedApplication((exit) => exit(0));
    const proof = await closeOwnedApplication(other.app, async () => {}, 5, exists);
    assert.equal(proof.wrapper.code, 0);
    assert.notEqual(proof.main.state, 'not-running-observed');
    assert.throws(() => assertObservedClose(proof));
    assert.equal(other.count(), 1);
  }
});
test('already signalled wrapper exit is recorded separately and cannot be relabelled main exit0', async () => {
  const f = ownedApplication();
  f.child.signalCode = 'SIGKILL';
  const proof = await closeOwnedApplication(f.app, async () => {}, 30, absent);
  assert.equal(proof.wrapper.signal, 'SIGKILL');
  assert.equal(proof.wrapper.code, null);
  assert.equal(proof.main.exitCode, null);
  assert.throws(() => assertObservedClose(proof));
});
test('copied H6 R6 capture rejects visible, non-offscreen and empty image without writing any PNG', async () => {
  const page = {},
    file = path.join(root, 'not-created.png');
  let visible = true,
    offscreen = false,
    disposed = 0,
    captures = 0;
  const win = {
    isVisible: () => visible,
    isFocused: () => false,
    webContents: {
      isOffscreen: () => offscreen,
      async capturePage(rect, options) {
        captures++;
        assert.deepEqual(rect, { x: 0, y: 0, width: 0, height: 0 });
        assert.deepEqual(options, { stayHidden: true, stayAwake: true });
        return { isEmpty: () => true };
      },
    },
  };
  const app = {
    async browserWindow(selected) {
      assert.equal(selected, page);
      return {
        evaluate: async (fn) => fn(win),
        dispose: async () => {
          disposed++;
        },
      };
    },
  };
  await assert.rejects(capturePng(app, page, file), /VISIBLE_OR_FOCUSED/);
  visible = false;
  await assert.rejects(capturePng(app, page, file), /OFFSCREEN_REQUIRED/);
  offscreen = true;
  await assert.rejects(capturePng(app, page, file), /EMPTY_CAPTURE/);
  assert.equal(disposed, 3);
  assert.equal(captures, 1);
  assert.equal(fs.existsSync(file), false);
});
