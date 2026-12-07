import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { SOURCE, options, paths, environment, rebaseWorkflow, unionMs, assertExport } from './accept11-hidden.mjs';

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

test('export checks reject plain and JSON-escaped private paths, requests and artifact strings; unknown remains null', () => {
  const run = {
    projectPath: 'D:\\synthetic\\private',
    request: 'H11_PRIVATE_REQUEST_MARKER_NEVER_EXPORT A',
    attempts: [{ stages: [{ artifacts: ['h11-evidence/run-a.txt'] }] }],
  };
  const value = { version: 1, modelCalls: null, cost: null, rows: [{ kind: 'external', modelCalls: null, cost: null, tools: [] }] };
  assert.doesNotThrow(() => assertExport(value, run));
  for (const privateText of [run.projectPath, run.request, 'h11-evidence/run-a.txt'])
    assert.throws(() => assertExport(JSON.parse(JSON.stringify({ ...value, leaked: privateText })), run));
  assert.throws(() => assertExport({ ...value, cost: 0 }, run));
  assert.throws(() => assertExport({ ...value, modelCalls: 1 }, run));
});
