// Bounded H11 QA only. Default is read-only. SDK/Core/Native/profile creation require SOURCE and Root's explicit GO.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { closeObserved } from './accept09-selected-run.mjs';

export const SOURCE = 'bd2d9f4e6f40ae574003cdea23611f2ee36c475d';
const PRODUCT = 'D:/CodexAcceptance/h06-h09-build-bd2d9f4/product';
const ORIGINAL = 'D:/CodexAcceptance/h11-gui-0acf0fc/trial-1';
const OLD_PRODUCT = 'D:/CodexAcceptance/h11-build-0acf0fc/product';
const NODE = 'C:/Users/radio/.codex/tools/node-v22.23.5-win-x64/node.exe';
const GIT = 'C:/Program Files/Git/cmd/git.exe';
const PYTHON = 'C:/Python312/python.exe';
const marker = 'H11_PRIVATE_REQUEST_MARKER_NEVER_EXPORT';
const expectedCounts = { left: 1, right: 1, join: 2, 'after-report': 0 };
const hashes = {
  seal: '6962b473d53f39f7fac431844257cbc701a95a96328766800d75b70028e90c06',
  artifacts: 'b0f6b817fc5c2c1548703b2a393763ed69d3052d867989b516ff950e87a92af8',
  node: '247e9693d316da9857e44990e5e11709f596f18112251b8026ec6eed80bdf38a',
  git: '055d45062709673dae69f5de1e46b8279aa77a5807c07171d70aa54f9c8cb0d3',
  python: 'ca60cf785b2314a6d6599eced15bdf094e6db171bec996b97a70b995942c3c37',
  owner: 'ae767ba57d330cb74179dc4d74debbdb44ade824da753d4bdda0c7bc23b6d114',
  settings: 'a653e8df8bbe15a6542e91a9c67fb8d9867a387097faca6a5da36919e7d93226',
  workflow: 'da76de0213fcf723b9b6740ddd78688424da56fe9ce9686c8c61e57f43adbc11',
};
const fixture = {
  'README.md': 'bfa0870ba01fecd48b09a12dcdccb30844cb712add789b19cf2e28df207750be',
  '.gitignore': 'c70db661bb502aea9f1886c39f3d7a2a371babaf29e02250ea88c856e848132a',
  'scripts/after_report.py': '21a4a9c9cb47d6fa83532890b219bb64b129b5723f9d190243f28cbd9151dcbf',
  'scripts/common.py': '8eaa4f868e09431dcf697100dc5c2738e57613bf167ba0df31fbeb8d491be1ab',
  'scripts/gate.py': 'fb2c9c777b58f2ea239acc9d17070d0db6585dc44d384938194647960355a5f6',
  'scripts/join.py': '0ea344e22d40da569aaad087726a728a164443c4f2b6dbf778633e2318c5889e',
  'scripts/peer.py': '46722045feb5baa497e6811b4a1acf01db949484b77958558ee393fa596c633c',
};
const blobs = {
  'core/src/services/harness-observability.ts': '171ac18e25bd65e66f6f62cedcd061a743376c25',
  'core/src/services/harness-notifications.ts': 'f33e29efba64ebafb0108f945e848383ef480894',
  'core/src/services/harness-notification-coordinator.ts': 'd9dc4b177e2eb6d3974eec0ca2e65d2b10a2d02e',
  'core/src/background/notification-delivery.ts': 'cd9888d0aa807ea5908d771227ae795742b54817',
  'core/src/background/participation.ts': 'b5776b2e47240acdfa82de459cd2d08e55c90db5',
  'core/src/services/harness-purpleflow-codex.ts': '035ba0d0077f8838ae77f9ecd5dd41455543b6d1',
  'core/src/model/harness-owner.ts': 'e823dcb4c992e628954c23e5c3fd3e3e7439e623',
  'app/src/renderer/src/screens/harness/HarnessScreen.tsx': 'be12c0c5014c23e8ef28aadc0c585458a53e0085',
  'app/src/renderer/src/screens/harness/Notifications.tsx': '87d4ddd3b77af131cc50d92646bf7fdf99b1184f',
  'app/src/renderer/src/screens/harness/RunDetails.tsx': 'b17712167470109752028e7743e678a8d37ca9c6',
  'app/src/renderer/src/screens/harness/RunObservability.tsx': '550659118d67844b72573859a103026af7122e6b',
  'app/src/renderer/src/screens/harness/observation-history.ts': 'b5fa769db87aa169ea2dec137c5c96cc45ea965b',
  'app/src/renderer/src/screens/harness/notification-navigation.ts': '2e3472b693b3e687fc26000a21518ba45cb9b845',
  'app/src/preload/index.ts': '528209f5a3638a1bbe0c2f52240e10035acef5c1',
  'app/e2e/harness-graph.spec.ts': 'b8a065d00eadbb4337966dbf11c2adb99822019f',
  'app/src/main/harness-owner-ui.ts': 'dcf9479fe492772e610eb97ed2b84053c8e10479',
  'app/src/main/harness-navigation.ts': 'd987ba98f127a73093818d17edc3f63de84496c6',
  'app/src/main/background-timer.ts': '9d74ab162e384b3c2b1a812e029f8cb1761caf34',
};
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const artifact = (file) => {
  const bytes = fs.readFileSync(file);
  return { path: file, bytes: bytes.length, sha256: sha(bytes) };
};
const samePath = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const physical = (directory) => {
  assert.ok(fs.lstatSync(directory).isDirectory() && !fs.lstatSync(directory).isSymbolicLink());
  assert.ok(samePath(fs.realpathSync.native(directory), directory), 'Redirected directory');
};
const verified = (file, digest) => {
  assert.ok(fs.lstatSync(file).isFile() && !fs.lstatSync(file).isSymbolicLink());
  const bytes = fs.readFileSync(file);
  assert.equal(sha(bytes), digest, `PIN_MISMATCH ${file}`);
  return bytes;
};
export function options(args) {
  const result = { run: false };
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (key === '--run') {
      assert.equal(result.run, false);
      result.run = true;
    } else {
      assert.ok(key === '--root' || key === '--go', 'Unknown argument');
      assert.equal(result[key.slice(2)], undefined, 'Duplicate argument');
      assert.ok(args[i + 1] && !args[i + 1].startsWith('--'), 'Missing argument');
      result[key.slice(2)] = args[++i];
    }
  }
  assert.equal(typeof result.root, 'string', 'Missing --root');
  assert.equal(result.go, result.run ? SOURCE : undefined, 'Explicit --run --go <source> required together');
  paths(result.root);
  return result;
}
export function paths(root) {
  assert.match(
    root.replaceAll('\\', '/'),
    /^D:\/CodexAcceptance\/h11-hidden-bd2d9f4-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/,
  );
  return Object.fromEntries(['project', 'profile', 'home', 'temp', 'evidence'].map((name) => [name, path.join(root, name)]));
}
export function environment(root) {
  const p = paths(root);
  return {
    SystemRoot: 'C:\\Windows',
    WINDIR: 'C:\\Windows',
    COMSPEC: 'C:\\Windows\\System32\\cmd.exe',
    PATH: [path.dirname(NODE), path.dirname(GIT), 'C:\\Windows\\System32'].join(';'),
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    HOME: p.home,
    USERPROFILE: p.home,
    APPDATA: p.home,
    LOCALAPPDATA: p.home,
    TEMP: p.temp,
    TMP: p.temp,
    GIT_CONFIG_GLOBAL: path.join(p.temp, 'empty.gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'H11 synthetic QA',
    GIT_AUTHOR_EMAIL: 'h11@harness.invalid',
    GIT_COMMITTER_NAME: 'H11 synthetic QA',
    GIT_COMMITTER_EMAIL: 'h11@harness.invalid',
    PURPLEFLOW_USER_DATA: p.profile,
    PURPLEFLOW_HIDDEN: '1',
    PURPLEFLOW_E2E_NATIVE_BACKGROUND: '1',
    PURPLEFLOW_E2E_OFFSCREEN: '1',
    PURPLEFLOW_MUTE: '1',
    PURPLEFLOW_CHAT_BROWSER: 'off',
  };
}
export function rebaseWorkflow(original, project) {
  const graph = structuredClone(original);
  assert.deepEqual(
    graph.stages.map((s) => s.id),
    ['gate', 'left', 'right', 'join', 'external-report', 'after-report'],
  );
  assert.equal(graph.version, 2);
  for (const stage of graph.stages) {
    if (stage.kind === 'external') {
      assert.equal(stage.profile.model, 'manual-scripted-observer');
      continue;
    }
    assert.equal(stage.kind, 'program');
    assert.equal(stage.isolation, 'trusted-host');
    assert.equal(stage.command, 'C:\\Python312\\python.exe');
    const script = { gate: 'gate.py', left: 'peer.py', right: 'peer.py', join: 'join.py', 'after-report': 'after_report.py' }[stage.id];
    assert.equal(path.win32.basename(stage.args[1]), script);
    assert.equal(stage.args[0], '-B');
    assert.equal(stage.args.length, ['left', 'right'].includes(stage.id) ? 4 : 3);
    if (stage.args.length === 4) assert.equal(stage.args[3], stage.id);
    assert.ok(stage.args[1].startsWith(path.win32.join(ORIGINAL, 'project', 'scripts') + '\\'));
    stage.args[1] = path.join(project, 'scripts', path.win32.basename(stage.args[1]));
    stage.args[2] = project;
  }
  assert.equal(JSON.stringify(graph).includes(ORIGINAL.replaceAll('/', '\\')), false);
  return graph;
}
export function unionMs(intervals) {
  const sorted = intervals.map(([a, b]) => [a, b]).sort((a, b) => a[0] - b[0]);
  let total = 0,
    end = -Infinity;
  for (const [a, b] of sorted) {
    assert.ok(Number.isFinite(a) && Number.isFinite(b) && b >= a);
    total += Math.max(0, b - Math.max(a, end));
    end = Math.max(end, b);
  }
  return total;
}
export function assertExport(value, run) {
  assert.equal(value.version, 1);
  assert.equal(value.modelCalls, null);
  assert.equal(value.cost, null);
  const strings = [];
  const collect = (value) => {
    if (typeof value === 'string') strings.push(value);
    else if (value && typeof value === 'object') Object.values(value).forEach(collect);
  };
  collect(value);
  for (const forbidden of [marker, run.projectPath, run.request, ...run.attempts.flatMap((a) => a.stages.flatMap((r) => r.artifacts))])
    if (forbidden)
      assert.equal(
        strings.some((text) => text.includes(forbidden)),
        false,
        'Export contains private fixture data',
      );
  const stages = new Map(run.workflow.stages.map((stage) => [stage.id, stage]));
  const actual = run.attempts.flatMap((attempt) =>
    attempt.stages.map((row) => ({ cycle: attempt.cycle, kind: stages.get(row.stageId)?.kind, status: row.status })),
  );
  assert.equal(actual.filter((row) => row.kind === 'external').length, 1, 'Fixture must contain exactly one actual external row');
  assert.equal(value.rows.length, actual.length, 'Export omitted or added rows');
  for (const [index, row] of value.rows.entries()) {
    assert.equal(row.stage, index + 1);
    for (const field of ['cycle', 'kind', 'status']) assert.equal(row[field], actual[index][field]);
  }
  const external = value.rows.filter((row) => row.kind === 'external');
  assert.equal(external.length, 1);
  for (const field of ['modelCalls', 'cost', 'costSource', 'usage', 'usageSource'])
    assert.equal(external[0][field], null, `External ${field} must remain unknown`);
  assert.deepEqual(external[0].tools, []);
}

const observedIntervals = (run, statuses) =>
  run.attempts.flatMap((attempt) =>
    attempt.stages.flatMap((row) =>
      row.observation.intervals
        .filter((interval) => statuses.includes(interval.status))
        .map((interval) => [Date.parse(interval.from), Date.parse(interval.to)]),
    ),
  );
export function assertTiming(value, run, externalExecutionId) {
  assert.equal(run.status, 'passed');
  assert.ok(typeof externalExecutionId === 'string' && externalExecutionId.length > 0);
  const active = unionMs(observedIntervals(run, ['running']));
  const waitOnly = unionMs(observedIntervals(run, ['running', 'waiting', 'pending'])) - active;
  assert.equal(value.activeMs, active);
  assert.equal(value.waitOnlyMs, waitOnly);
  assert.ok(waitOnly > 0, 'Actual external waiting must be positive');
  const external = run.attempts
    .flatMap((attempt) => attempt.stages)
    .filter((row) => row.stageId === 'external-report' && row.executionId === externalExecutionId);
  assert.equal(external.length, 1, 'Expected one exact external execution');
  assert.ok(
    unionMs(
      external[0].observation.intervals
        .filter((interval) => interval.status === 'waiting')
        .map((interval) => [Date.parse(interval.from), Date.parse(interval.to)]),
    ) > 0,
    'Exact external execution has no observed waiting',
  );
  assert.equal(value.elapsedMs, Date.parse(run.updatedAt) - Date.parse(run.createdAt));
}
export async function captureCurrentCenter(page, capture, name) {
  return capture(page.getByRole('region', { name: 'Уведомления и центр запросов', exact: true }), name);
}
export function assertRequestNavigation(before, after, expected) {
  assert.ok(before.selection.includes(expected.from));
  assert.equal(before.targetPresent, false, 'Target must be absent before actual navigation');
  assert.ok(after.selection.includes(expected.to));
  assert.equal(after.targetId, expected.targetId);
  assert.ok(after.intersectionArea > 0, 'Navigation must expose target before QA capture scrolls it');
}
export function requestTargetGeometry(node) {
  const r = node.getBoundingClientRect(),
    clip = { left: 0, top: 0, right: globalThis.innerWidth, bottom: globalThis.innerHeight };
  for (let parent = node.parentElement; parent; parent = parent.parentElement) {
    const style = globalThis.getComputedStyle(parent),
      p = parent.getBoundingClientRect();
    if (/auto|scroll|clip|hidden/.test(style.overflowX)) {
      clip.left = Math.max(clip.left, p.left + parent.clientLeft);
      clip.right = Math.min(clip.right, p.left + parent.clientLeft + parent.clientWidth);
    }
    if (/auto|scroll|clip|hidden/.test(style.overflowY)) {
      clip.top = Math.max(clip.top, p.top + parent.clientTop);
      clip.bottom = Math.min(clip.bottom, p.top + parent.clientTop + parent.clientHeight);
    }
  }
  return {
    targetId: node.id,
    intersectionArea:
      Math.max(0, Math.min(r.right, clip.right) - Math.max(r.left, clip.left)) *
      Math.max(0, Math.min(r.bottom, clip.bottom) - Math.max(r.top, clip.top)),
    clip,
    rect: { left: r.left, right: r.right, top: r.top, bottom: r.bottom },
  };
}
/** Inspection cannot prevent bounded normal close; the qualified observer never kills main or wrapper. */
export async function closeOwnedApplication(application, inspectHidden, waitMs = 30_000, exists) {
  const started = globalThis.performance.now();
  let inspectionError = null,
    inspectionTimedOut = false,
    timer;
  try {
    await Promise.race([
      Promise.resolve()
        .then(inspectHidden)
        .catch((error) => {
          inspectionError = String(error);
        }),
      new Promise((resolve) => {
        timer = setTimeout(() => {
          inspectionTimedOut = true;
          resolve();
        }, waitMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
  const observed = await closeObserved(application, Math.max(1, waitMs - (globalThis.performance.now() - started)), exists);
  return { ...observed, inspectionError, inspectionTimedOut, shutdownWindowsAfterLastSnapshotObserved: false };
}
export function assertObservedClose(proof) {
  assert.equal(proof.inspectionError, null);
  assert.equal(proof.inspectionTimedOut, false);
  assert.equal(proof.close, 'fulfilled');
  assert.ok(Number.isSafeInteger(proof.main.pid) && proof.main.pid > 0);
  assert.equal(proof.main.state, 'not-running-observed', 'Live/reused/EPERM/unverified main PID requires STOP');
  assert.equal(proof.main.exitCode, null, 'Signal0/ESRCH observes absence, not main exit code');
  assert.equal(proof.wrapper.state, 'observed');
  assert.equal(proof.wrapper.code, 0);
  assert.equal(proof.wrapper.signal, null);
}
// Capture transport copied from H6 R6 02184bfe. No renderer/paint framework; original native PNG bytes.
export async function capturePng(app, page, file) {
  const handle = await app.browserWindow(page);
  try {
    const shot = await handle.evaluate(async (win) => {
      if (win.isVisible() || win.isFocused()) throw new Error('VISIBLE_OR_FOCUSED');
      if (!win.webContents.isOffscreen()) throw new Error('OFFSCREEN_REQUIRED');
      const image = await win.webContents.capturePage({ x: 0, y: 0, width: 0, height: 0 }, { stayHidden: true, stayAwake: true });
      if (image.isEmpty()) throw new Error('EMPTY_CAPTURE');
      if (win.isVisible() || win.isFocused()) throw new Error('VISIBLE_OR_FOCUSED');
      return { png: image.toPNG().toString('base64'), size: image.getSize(), offscreen: win.webContents.isOffscreen() };
    });
    fs.writeFileSync(file, Buffer.from(shot.png, 'base64'), { flag: 'wx' });
    return {
      ...artifact(file),
      method: 'webContents.capturePage',
      options: { stayHidden: true, stayAwake: true },
      size: shot.size,
      offscreen: shot.offscreen,
    };
  } finally {
    await handle.dispose();
  }
}
export function preflight(root) {
  paths(root);
  physical(path.dirname(root));
  assert.equal(fs.existsSync(root), false, 'Fresh root required; never overwrite/reuse a trial');
  assert.equal(process.platform, 'win32');
  assert.ok(samePath(process.execPath, NODE));
  assert.deepEqual(process.execArgv, []);
  physical(PRODUCT);
  verified(NODE, hashes.node);
  verified(GIT, hashes.git);
  verified(PYTHON, hashes.python);
  const sealBytes = verified(path.join(PRODUCT, '../evidence/handoff-freeze.json'), hashes.seal);
  const seal = JSON.parse(sealBytes);
  assert.equal(seal.source.commit, SOURCE);
  verified(path.join(PRODUCT, 'app/native-bin/win32-x64/ProcessOwner.exe'), hashes.owner);
  verified(seal.electron.path, seal.electron.sha256);
  const artifacts = JSON.parse(verified(path.join(PRODUCT, '../evidence/artifacts.json'), hashes.artifacts));
  assert.equal(artifacts.sourceCommit, SOURCE);
  for (const entry of artifacts.files) {
    const file = path.resolve(PRODUCT, entry.relative),
      relative = path.relative(PRODUCT, file);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    verified(file, entry.sha256);
  }
  for (const [file, blob] of Object.entries(blobs))
    for (const product of [PRODUCT, OLD_PRODUCT]) {
      const bytes = fs.readFileSync(path.join(product, file));
      assert.equal(createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex'), blob, 'H11 source changed');
    }
  const files = Object.fromEntries(
    Object.entries(fixture).map(([file, digest]) => [file, verified(path.join(ORIGINAL, 'project', file), digest)]),
  );
  const settings = JSON.parse(verified(path.join(ORIGINAL, 'profile/settings.json'), hashes.settings));
  const graph = JSON.parse(verified(path.join(ORIGINAL, 'evidence/workflow.json'), hashes.workflow));
  assert.equal(settings.proxy.enabled, false);
  assert.equal(settings.proxy.apiKeyEnc, '');
  return { seal, files, settings, graph, sourceBlobs: Object.keys(blobs).length, artifactCount: artifacts.files.length };
}

async function run(input, checked) {
  const root = input.root,
    p = paths(root),
    env = environment(root),
    calls = [];
  fs.mkdirSync(root);
  physical(root);
  for (const directory of Object.values(p)) fs.mkdirSync(directory);
  fs.mkdirSync(path.join(p.project, 'scripts'));
  const save = (name, value) => fs.writeFileSync(path.join(p.evidence, name), JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
  for (const [file, bytes] of Object.entries(checked.files)) fs.writeFileSync(path.join(p.project, file), bytes, { flag: 'wx' });
  fs.writeFileSync(path.join(p.temp, 'empty.gitconfig'), '', { flag: 'wx' });
  const settings = structuredClone(checked.settings);
  for (const name of Object.keys(settings.toolPaths))
    settings.toolPaths[name] = name === 'git' ? GIT : path.join(root, 'disabled-tools', `${name}.exe`);
  fs.writeFileSync(path.join(p.profile, 'settings.json'), JSON.stringify(settings, null, 2), { flag: 'wx' });
  const git = (...args) => execFileSync(GIT, args, { cwd: p.project, env, encoding: 'utf8', windowsHide: true, timeout: 15_000 }).trim();
  git('init', '-b', 'main');
  git('add', '.');
  git('commit', '-m', 'H11 synthetic reviewed Python fixture');
  const head = git('rev-parse', 'HEAD'),
    graph = rebaseWorkflow(checked.graph, p.project);
  save('fixture.json', {
    source: SOURCE,
    root,
    head,
    graph,
    originalUntouched: ORIGINAL,
    ownerConsent: 'Root explicitly authorized these fixed Python commands with rebased D args',
  });
  const require = createRequire(path.join(PRODUCT, 'app/package.json'));
  const { _electron } = require('@playwright/test');
  assert.ok(samePath(require('electron'), checked.seal.electron.path));
  const result = {
    source: SOURCE,
    root,
    head,
    state: 'STOP',
    calls,
    runs: [],
    captures: [],
    exits: [],
    pageErrors: [],
    coverage: {
      actualDOM: false,
      publicCoreUnpatched: true,
      mouseKeyboardCU: false,
      windowsToastClick: false,
      osArtifactReveal: false,
      visualAcceptance: false,
      pixelCorrespondence: 'H11 pending Terra; uses bd2 offscreen + H6 R6 native capture, not the stale hidden-page transport',
      attemptFilterAcrossCycles: false,
      attemptFilterBoundary: 'Fixture A has one cycle; control activation is observed, cross-cycle filtering is not qualified here',
    },
  };
  let app, page;
  const core = async (method, ...args) => {
    assert.ok(
      [
        'attachProject',
        'previewHarnessWorkflow',
        'previewHarnessInstructions',
        'saveHarnessWorkflow',
        'startHarnessRun',
        'getHarnessRun',
        'listHarnessRuns',
        'getHarnessNotifications',
        'openHarnessNotification',
      ].includes(method),
    );
    const value = await page.evaluate(({ method, args }) => globalThis.purpleflow.core[method](...args), { method, args });
    calls.push({ method, at: new Date().toISOString() });
    return value;
  };
  const until = async (work, predicate) => {
    const deadline = Date.now() + 90_000;
    do {
      const value = await work();
      if (predicate(value)) return value;
      await new Promise((resolve) => setTimeout(resolve, 300));
    } while (Date.now() < deadline);
    throw new Error('H11_WAIT_TIMEOUT');
  };
  const click = async (locator) => {
    await locator.waitFor({ state: 'visible' });
    assert.equal(await locator.count(), 1);
    const element = await locator.elementHandle();
    assert.ok(element);
    try {
      await page.waitForFunction((node) => node.isConnected && !node.disabled, element);
    } finally {
      await element.dispose();
    }
    assert.equal(await locator.isEnabled(), true);
    await locator.evaluate((node) => node.click());
  };
  const hidden = async () => {
    const state = await app.evaluate(({ app, BrowserWindow }) => ({
      profile: app.getPath('userData'),
      packaged: app.isPackaged,
      hidden: process.env.PURPLEFLOW_HIDDEN,
      native: process.env.PURPLEFLOW_E2E_NATIVE_BACKGROUND,
      offscreen: process.env.PURPLEFLOW_E2E_OFFSCREEN,
      windows: BrowserWindow.getAllWindows().map((w) => ({
        visible: w.isVisible(),
        focused: w.isFocused(),
        offscreen: w.webContents.isOffscreen(),
      })),
      observation: globalThis.__h11Windows,
    }));
    assert.ok(samePath(state.profile, p.profile));
    assert.equal(state.hidden, '1');
    assert.equal(state.packaged, false);
    assert.equal(state.native, '1');
    assert.equal(state.offscreen, '1');
    assert.ok(state.windows.length > 0 && state.windows.every((w) => !w.visible && !w.focused && w.offscreen));
    assert.ok(state.observation.attached.every((w) => !w.visible && !w.focused && w.offscreen));
    assert.deepEqual(state.observation.events, []);
    return state;
  };
  const launch = async () => {
    verified(path.join(PRODUCT, '../evidence/handoff-freeze.json'), hashes.seal);
    verified(path.join(PRODUCT, 'app/native-bin/win32-x64/ProcessOwner.exe'), hashes.owner);
    app = await _electron.launch({
      executablePath: checked.seal.electron.path,
      cwd: path.join(PRODUCT, 'app'),
      args: [path.join(PRODUCT, 'app')],
      env,
      timeout: 60_000,
    });
    await app.evaluate(({ app, BrowserWindow }) => {
      const state = { attached: [], events: [], startupBeforeObserverObserved: false };
      globalThis.__h11Windows = state;
      const attach = (w) => {
        state.attached.push({ id: w.id, visible: w.isVisible(), focused: w.isFocused(), offscreen: w.webContents.isOffscreen() });
        for (const kind of ['show', 'focus']) w.on(kind, () => state.events.push({ id: w.id, kind }));
      };
      app.on('browser-window-created', (_e, w) => attach(w));
      BrowserWindow.getAllWindows().forEach(attach);
    });
    page = await app.firstWindow();
    page.setDefaultTimeout(30_000);
    page.on('pageerror', (error) => result.pageErrors.push(error.message));
    await page.waitForFunction(() => Boolean(globalThis.purpleflow?.core));
    await hidden();
  };
  const close = async () => {
    const proof = await closeOwnedApplication(app, hidden);
    app = undefined; // Bounded close was attempted. Any unverified process chain is reported to Root, never killed/restarted.
    result.exits.push(proof);
    assertObservedClose(proof);
    return proof;
  };
  const navigate = async () => {
    await click(page.getByRole('button', { name: 'Сценарии', exact: true }));
    await click(page.getByRole('button', { name: 'Проект сценария', exact: true }));
    await click(page.getByRole('option').filter({ hasText: p.project }));
    await page.getByRole('region', { name: 'Уведомления и центр запросов', exact: true }).waitFor({ state: 'visible' });
  };
  const selectRun = async (run) => {
    const history = page.getByRole('region', { name: 'История прогонов', exact: true });
    await click(history.getByRole('button', { name: 'Обновить', exact: true }));
    const choice = history.locator('.harness-run-choice').filter({ hasText: run.request });
    await choice.waitFor({ state: 'visible' });
    await click(choice);
    await page.locator(`#harness-stage-${run.id}-${run.cycle}-0`).waitFor({ state: 'attached' });
  };
  const capture = async (locator, name) => {
    const frames = [];
    for (const block of ['start', 'end']) {
      const pendingGeometry = locator.evaluate(async (element, block) => {
        element.scrollIntoView({ block, inline: 'nearest', behavior: 'instant' });
        let timer,
          firstFrame,
          secondFrame,
          stopped = false;
        try {
          await Promise.race([
            (async () => {
              await globalThis.document.fonts.ready;
              if (stopped) return;
              await new Promise((resolve) => {
                firstFrame = globalThis.requestAnimationFrame(() => {
                  if (!stopped) secondFrame = globalThis.requestAnimationFrame(resolve);
                });
              });
            })(),
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(new Error('PAINT_READY_TIMEOUT')), 10_000);
            }),
          ]);
        } finally {
          stopped = true;
          clearTimeout(timer);
          if (firstFrame !== undefined) globalThis.cancelAnimationFrame(firstFrame);
          if (secondFrame !== undefined) globalThis.cancelAnimationFrame(secondFrame);
        }
        const r = element.getBoundingClientRect(),
          clip = { left: 0, top: 0, right: globalThis.innerWidth, bottom: globalThis.innerHeight };
        for (let parent = element.parentElement; parent; parent = parent.parentElement) {
          const style = globalThis.getComputedStyle(parent),
            b = parent.getBoundingClientRect();
          if (/auto|scroll|clip|hidden/.test(style.overflowX)) {
            clip.left = Math.max(clip.left, b.left + parent.clientLeft);
            clip.right = Math.min(clip.right, b.left + parent.clientLeft + parent.clientWidth);
          }
          if (/auto|scroll|clip|hidden/.test(style.overflowY)) {
            clip.top = Math.max(clip.top, b.top + parent.clientTop);
            clip.bottom = Math.min(clip.bottom, b.top + parent.clientTop + parent.clientHeight);
          }
        }
        return {
          paintReady: { fonts: true, animationFrames: 2, timeoutMs: 10_000, hostTimeoutMs: 12_000 },
          target: { x: r.x, y: r.y, width: r.width, height: r.height },
          clip,
          intersectionArea:
            Math.max(0, Math.min(r.right, clip.right) - Math.max(r.left, clip.left)) *
            Math.max(0, Math.min(r.bottom, clip.bottom) - Math.max(r.top, clip.top)),
          fullTargetVisible:
            r.width > 0 && r.height > 0 && r.left >= clip.left && r.right <= clip.right && r.top >= clip.top && r.bottom <= clip.bottom,
        };
      }, block);
      // Locator.evaluate has no execution timeout in this SDK; retain the qualified H6 R7 host bound as well.
      let deadlineTimer, geometry;
      try {
        geometry = await Promise.race([
          pendingGeometry,
          new Promise((_, reject) => {
            deadlineTimer = setTimeout(() => reject(new Error('PAINT_READY_HOST_TIMEOUT')), 12_000);
          }),
        ]);
      } finally {
        clearTimeout(deadlineTimer);
      }
      assert.ok(geometry.intersectionArea > 0, 'No target pixels');
      const file = path.join(p.evidence, `${name}-${block}.png`);
      const shot = await capturePng(app, page, file);
      frames.push({ ...shot, file, block, ...geometry });
      if (geometry.fullTargetVisible) break;
    }
    save(`${name}.dom.json`, {
      text: await locator.innerText(),
      frames,
      allTargetPixelsProven: frames.some((frame) => frame.fullTargetVisible),
    });
    result.coverage.actualDOM = true;
    result.captures.push({ name, frames });
    await hidden();
  };
  const configure = async (windows, telegram) => {
    const previous = await core('getHarnessNotifications', p.project);
    for (const [label, value] of [
      ['Центр Harness', true],
      ['Уведомления Windows', windows],
      ['Telegram', telegram],
    ]) {
      const control = page.getByLabel(label, { exact: true });
      await control.evaluate((node, value) => {
        if (node.checked !== value) node.click();
      }, value);
    }
    await click(page.getByRole('button', { name: 'Сохранить каналы', exact: true }));
    return until(
      () => core('getHarnessNotifications', p.project),
      (view) =>
        view.config.revision > previous.config.revision &&
        view.config.center &&
        view.config.windows === windows &&
        view.config.telegramEnabled === telegram &&
        view.config.telegramConnectionId === null,
    );
  };
  const counters = (trial) => {
    const base = path.join(p.project, 'h11-evidence/trials', trial),
      snapshot = read(path.join(base, 'waiting.json'));
    const actual = Object.fromEntries(
      Object.keys(expectedCounts).map((name) => [
        name,
        fs.existsSync(path.join(base, 'counts', `${name}.count`))
          ? Number(fs.readFileSync(path.join(base, 'counts', `${name}.count`), 'utf8'))
          : 0,
      ]),
    );
    return { snapshot, actual };
  };
  const waiting = async (trial) => {
    const request = `${marker} ${trial}`,
      instructions = await core('previewHarnessInstructions', p.project, request, graph);
    const started = await core('startHarnessRun', p.project, request, graph, undefined, instructions.digest);
    const run = await until(
      () => core('getHarnessRun', started.id),
      (run) => run?.status === 'waiting',
    );
    const rows = run.attempts.flatMap((a) => a.stages),
      joins = rows.filter((r) => r.stageId === 'join');
    assert.deepEqual(
      joins.map((r) => r.exitCode),
      [9, 0],
    );
    assert.notEqual(joins[0].executionId, joins[1].executionId);
    assert.equal(run.background, undefined, 'This is an ordinary graph, never a scheduled claim');
    assert.equal(
      rows.some((row) => row.status === 'running'),
      false,
      'No unfinished Python process may be mistaken for external waiting',
    );
    const counts = counters(trial);
    assert.deepEqual(counts.actual, expectedCounts);
    assert.deepEqual(counts.snapshot.countsAtExternalWait, expectedCounts);
    assert.ok(counts.snapshot.parallelOverlapNs > 0);
    assert.equal(git('status', '--porcelain'), '');
    assert.equal(git('rev-parse', 'HEAD'), head);
    save(`run-${trial}-waiting.json`, { run, counts });
    result.runs.push(run.id);
    await selectRun(run);
    for (const index of rows.map((_row, i) => i))
      await capture(page.locator(`#harness-stage-${run.id}-${run.cycle}-${index}`), `${trial}-stage-${index}`);
    return run;
  };
  const requestFor = async (run) =>
    until(
      () => core('getHarnessNotifications', p.project),
      (view) => {
        const request = view.requests.find((r) => r.state === 'open' && r.blocker.link?.runId === run.id);
        const rows = view.deliveries.filter((d) => d.requestId === request?.ref.id);
        return Boolean(request && rows.length === 3 && rows.every((d) => !['queued', 'sending'].includes(d.state)));
      },
    );
  const runningIntervals = (run) => observedIntervals(run, ['running']);
  try {
    await launch();
    await core('attachProject', p.project);
    assert.deepEqual(
      await core('previewHarnessWorkflow', graph),
      graph.stages.map((s) => s.id),
    );
    await core('saveHarnessWorkflow', p.project, graph); // Explicit future synthetic owner consent authorized by Root, never a read side effect.
    await navigate();
    save('A-config.json', await configure(false, false));
    const a = await waiting('A'),
      aNotices = await requestFor(a),
      aRef = aNotices.requests.find((r) => r.blocker.link?.runId === a.id).ref;
    save('A-notifications.json', aNotices);
    assert.equal(aNotices.deliveries.find((d) => d.requestId === aRef.id && d.channel === 'windows').state, 'disabled');
    const external = a.attempts.at(-1).stages.find((r) => r.stageId === 'external-report' && r.status === 'waiting');
    const artifact = 'h11-evidence/run-a.txt';
    fs.writeFileSync(
      path.join(p.project, artifact),
      JSON.stringify({ head, cycle: a.cycle, executionId: external.executionId, ...counters('A'), modelCalls: 0 }, null, 2),
      { flag: 'wx' },
    );
    const receipt = {
      cycle: a.cycle,
      executionId: external.executionId,
      actor: `manual-h11-${a.id}`,
      model: 'manual-scripted-observer',
      effort: 'manual',
      sha: head,
      verdict: 'pass',
      summary: 'Observed local Python counters 1/1/2/0, actual parallel overlap and controlled join exit9 then0; no model session.',
      artifacts: [artifact],
    };
    save('A-owner-receipt.json', receipt);
    const form = page.getByRole('region', {
      name: `Форма отчёта · ${graph.stages.find((s) => s.id === 'external-report').title} · ${external.executionId}`,
      exact: true,
    });
    await form.getByLabel('Отчёт · JSON', { exact: true }).evaluate(
      (node, value) => {
        Object.getOwnPropertyDescriptor(globalThis.HTMLTextAreaElement.prototype, 'value').set.call(node, value);
        node.dispatchEvent(new Event('input', { bubbles: true }));
        node.dispatchEvent(new Event('change', { bubbles: true }));
      },
      JSON.stringify(receipt, null, 2),
    );
    await capture(form, 'A-external-receipt-form');
    await click(form.getByRole('button', { name: 'Передать отчёт', exact: true }));
    const passed = await until(
      () => core('getHarnessRun', a.id),
      (run) => run?.status === 'passed',
    );
    const terminalCounts = { ...expectedCounts, 'after-report': 1 };
    assert.deepEqual(counters('A').actual, terminalCounts);
    save('A-counts-passed.json', counters('A'));
    assert.deepEqual(passed.attempts.at(-1).stages.find((r) => r.executionId === external.executionId).evidence, receipt);
    await selectRun(passed);
    const artifactRow = page.locator(
      `#harness-stage-${passed.id}-${passed.cycle}-${passed.attempts.at(-1).stages.findIndex((r) => r.executionId === external.executionId)}`,
    );
    assert.equal(await artifactRow.getByRole('button', { name: 'Показать артефакт', exact: true }).count(), 1);
    assert.equal(await artifactRow.getByRole('button', { name: 'Показать артефакт', exact: true }).isEnabled(), true);
    await capture(artifactRow, 'A-artifact-link-no-OS-reveal');
    await capture(page.getByRole('region', { name: 'Сводка и маршрут прогона', exact: true }), 'A-summary');
    const downloadPending = page.waitForEvent('download');
    await click(page.getByRole('button', { name: 'Экспортировать обезличенную сводку', exact: true }));
    const download = await downloadPending,
      exportFile = path.join(p.evidence, 'A-observation.json');
    await download.saveAs(exportFile);
    const exported = read(exportFile);
    assertExport(exported, passed);
    const programRows = exported.rows.filter((row) => row.kind === 'program');
    assert.equal(programRows.length, 6);
    for (const row of programRows) {
      assert.equal(row.tools.length, 1);
      assert.equal(row.tools[0].operation, 'program');
      assert.ok(Number.isFinite(row.tools[0].durationMs) && row.tools[0].durationMs >= 0);
    }
    const intervals = runningIntervals(passed);
    assertTiming(exported, passed, external.executionId);
    assert.ok(exported.activeMs < intervals.reduce((n, [a, b]) => n + b - a, 0));
    const summary = page.getByRole('region', { name: 'Сводка и маршрут прогона', exact: true });
    const select = async (label, value) =>
      summary.getByLabel(label, { exact: true }).evaluate((node, value) => {
        node.value = value;
        node.dispatchEvent(new Event('change', { bubbles: true }));
      }, value);
    await select('Этап', 'join');
    await until(
      () => summary.locator('ol a').count(),
      (n) => n === 2,
    );
    await capture(summary, 'A-join-filter');
    await select('Состояние / причина остановки', 'failed');
    await until(
      () => summary.locator('ol a').count(),
      (n) => n === 1,
    );
    await capture(summary, 'A-error-filter');
    await select('Этап', '');
    await select('Состояние / причина остановки', '');
    await select('Попытка', String(passed.cycle));
    await until(
      () => summary.locator('ol a').count(),
      (n) => n === exported.rows.length,
    );
    save('A-attempt-filter.json', {
      selectedCycle: passed.cycle,
      rows: await summary.locator('ol a').count(),
      acrossCyclesQualified: false,
      reason: result.coverage.attemptFilterBoundary,
    });
    save('A-passed.json', passed);
    save('B-config.json', await configure(true, true));
    const b = await waiting('B'),
      before = await requestFor(b),
      request = before.requests.find((r) => r.blocker.link?.runId === b.id);
    const deliveries = before.deliveries.filter((d) => d.requestId === request.ref.id);
    assert.equal(deliveries.find((d) => d.channel === 'center').state, 'delivered');
    for (const channel of ['windows', 'telegram']) assert.equal(deliveries.find((d) => d.channel === channel).state, 'unconfigured');
    save('B-notifications-before.json', before);
    const target = await core('openHarnessNotification', p.project, request.ref);
    save('B-target.json', target);
    const center = page.getByRole('region', { name: 'Уведомления и центр запросов', exact: true });
    await capture(center, 'B-notifications');
    await selectRun(passed); // Deliberately leave B before exercising the real navigation control.
    const targetId = `harness-stage-${b.id}-${request.blocker.link.cycle}-${b.attempts.at(-1).stages.findIndex((r) => r.executionId === request.blocker.link.executionId)}`;
    await page.locator(`#${targetId}`).waitFor({ state: 'detached' });
    const navigationBefore = {
      selection: await page.locator('.harness-run-choice.is-on').innerText(),
      targetPresent: (await page.locator(`#${targetId}`).count()) > 0,
    };
    const item = center.locator('.harness-timeline > li').filter({ hasText: `Запрос ${request.ref.id} ·` });
    await click(item.getByRole('button', { name: 'Открыть точный запрос', exact: true }));
    assert.equal(target.runId, b.id);
    assert.equal(target.executionId, request.blocker.link.executionId);
    const exactRow = page.locator(`#${targetId}`);
    await exactRow.waitFor({ state: 'attached' });
    // No QA scrolling before this check; only the product's exact-target effect can expose B.
    const navigationAfter = await until(
      () => exactRow.evaluate(requestTargetGeometry),
      (geometry) => geometry.intersectionArea > 0,
    );
    navigationAfter.selection = await page.locator('.harness-run-choice.is-on').innerText();
    assertRequestNavigation(navigationBefore, navigationAfter, { from: passed.request, to: b.request, targetId });
    save('B-navigation-before-capture.json', { before: navigationBefore, after: navigationAfter, expected: target });
    await capture(exactRow, 'B-exact-request');
    assert.deepEqual(counters('B').actual, expectedCounts);
    assert.deepEqual(counters('A').actual, terminalCounts);
    const fileHash = sha(fs.readFileSync(path.join(p.project, artifact)));
    result.firstExit = await close();
    result.restartGapStartedAt = new Date().toISOString();
    await new Promise((resolve) => setTimeout(resolve, 1000));
    await launch();
    await navigate();
    const afterA = await core('getHarnessRun', a.id),
      afterB = await core('getHarnessRun', b.id),
      after = await requestFor(afterB);
    assert.equal(afterA.status, 'passed');
    assert.equal(afterB.status, 'waiting');
    assert.equal(afterB.quarantineReason, undefined);
    assert.equal(afterB.background, undefined);
    assert.deepEqual(counters('A').actual, terminalCounts);
    assert.deepEqual(counters('B').actual, expectedCounts);
    assert.deepEqual(afterA.attempts, passed.attempts);
    assert.equal(sha(fs.readFileSync(path.join(p.project, artifact))), fileHash);
    assert.deepEqual(after.config, before.config);
    assert.deepEqual(
      after.requests.find((r) => r.ref.id === request.ref.id),
      request,
    );
    assert.deepEqual(
      after.deliveries.filter((d) => d.requestId === request.ref.id),
      deliveries,
    );
    assert.equal(unionMs(runningIntervals(afterB)), unionMs(runningIntervals(b)), 'Shutdown gap must not become active time');
    save('restart.json', {
      afterA,
      afterB,
      after,
      head: git('rev-parse', 'HEAD'),
      countsA: counters('A'),
      countsB: counters('B'),
      artifactSha256: fileHash,
      observedActiveBefore: unionMs(runningIntervals(b)),
      observedActiveAfter: unionMs(runningIntervals(afterB)),
    });
    await selectRun(afterA);
    await capture(page.getByRole('region', { name: 'Детали прогона', exact: true }), 'restart-A');
    await selectRun(afterB);
    await captureCurrentCenter(page, capture, 'restart-B-center');
    result.finalExit = await close();
    assert.deepEqual(result.pageErrors, []);
    result.state = 'SCENARIO_COMPLETE_PENDING_TERRA_AND_OS_WITNESS';
  } catch (error) {
    result.error = String(error);
    throw error;
  } finally {
    if (app) {
      try {
        result.failureExit = await close();
      } catch (error) {
        result.closeError = String(error);
      }
    }
    result.originalFixtureHashes = Object.fromEntries(
      Object.entries(fixture).map(([file, digest]) => {
        verified(path.join(ORIGINAL, 'project', file), digest);
        return [file, digest];
      }),
    );
    save('result.json', result);
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const input = options(process.argv.slice(2)),
    checked = preflight(input.root);
  if (input.run) await run(input, checked);
  else
    console.log(
      JSON.stringify({
        state: 'CHECK_ONLY',
        source: SOURCE,
        root: input.root,
        sourceBlobs: checked.sourceBlobs,
        artifacts: checked.artifactCount,
        sdkImported: false,
        profileCreated: false,
        productLaunched: false,
      }),
    );
}
