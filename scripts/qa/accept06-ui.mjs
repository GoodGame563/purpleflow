// Standalone QA only. Default is check-only; --run requires a closed API handoff and Root's explicit GO.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';

const source = 'bd2d9f4e6f40ae574003cdea23611f2ee36c475d';
const product = 'D:/CodexAcceptance/h06-h09-build-bd2d9f4/product';
const sealSha256 = '6962b473d53f39f7fac431844257cbc701a95a96328766800d75b70028e90c06';
const artifactsSha256 = 'b0f6b817fc5c2c1548703b2a393763ed69d3052d867989b516ff950e87a92af8';
const git = { path: 'C:/Program Files/Git/cmd/git.exe', sha256: '055d45062709673dae69f5de1e46b8279aa77a5807c07171d70aa54f9c8cb0d3' };
const stateTitles = {
  succeeded: 'Получен проверенный результат',
  denied: 'Отклонено владельцем',
  ask: 'Нужно подтверждение записи',
  unknown: 'Исход неизвестен',
};
const eventTitles = { sent: 'Отправлено', accepted: 'Принято адресатом', started: 'Работа началась' };
const requiredCases = {
  complete: 'succeeded',
  dropped: 'succeeded',
  denied: 'denied',
  'visual-ask': 'ask',
  unavailable: 'unknown',
  'no-status': 'unknown',
  revoked: 'unknown',
};
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const samePath = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
function within(root, file) {
  const relative = path.relative(root, file);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}
function verifiedFile(file, digest, size) {
  assert.match(digest, /^[a-f0-9]{64}$/i);
  const bytes = fs.readFileSync(file);
  if (size !== undefined) assert.equal(bytes.length, size, `File size: ${file}`);
  assert.equal(hash(bytes), digest.toLowerCase(), `File hash: ${file}`);
  return bytes;
}
function artifact(file) {
  const bytes = fs.readFileSync(file);
  return { path: file, size: bytes.length, sha256: hash(bytes) };
}
function physicalDirectory(directory) {
  assert.ok(fs.lstatSync(directory).isDirectory(), `Expected physical directory: ${directory}`);
  assert.ok(samePath(fs.realpathSync.native(directory), directory), `Directory redirects: ${directory}`);
  return path.resolve(directory);
}
function physicalParent(directory) {
  let parent = path.resolve(directory);
  while (!fs.existsSync(parent)) {
    const next = path.dirname(parent);
    assert.notEqual(next, parent, 'No existing output parent');
    parent = next;
  }
  return physicalDirectory(parent);
}
function outputDirectory(out, root, profile, exists) {
  assert.match(out, /^[DF]:[\\/]/i);
  assert.ok(!samePath(out, root) && !within(profile, out) && !within(product, out) && !within(out, root));
  assert.equal(fs.existsSync(out), exists, exists ? 'Output disappeared' : 'Use a fresh output directory; no overwrites');
  physicalParent(out);
  if (exists) physicalDirectory(out);
}
function makeDirectory(directory) {
  physicalParent(directory);
  fs.mkdirSync(directory, { recursive: true });
  physicalDirectory(directory);
}
function launchEnvironment(root, runtimeTemp, nodePath) {
  const home = path.join(root, 'home');
  return {
    SystemRoot: 'C:\\Windows',
    WINDIR: 'C:\\Windows',
    COMSPEC: 'C:\\Windows\\System32\\cmd.exe',
    PATH: [path.dirname(nodePath), path.dirname(git.path), 'C:\\Windows\\System32'].join(';'),
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    HOME: home,
    USERPROFILE: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    TEMP: runtimeTemp,
    TMP: runtimeTemp,
    GIT_CONFIG_GLOBAL: path.join(runtimeTemp, 'empty.gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    PURPLEFLOW_USER_DATA: path.join(root, 'profile'),
    PURPLEFLOW_HIDDEN: '1',
    PURPLEFLOW_E2E_NATIVE_BACKGROUND: '1',
    PURPLEFLOW_E2E_OFFSCREEN: '1',
    PURPLEFLOW_MUTE: '1',
    PURPLEFLOW_CHAT_BROWSER: 'off',
    ELECTRON_DISABLE_SECURITY_WARNINGS: '1',
  };
}
function evidenceFile(file, bytes) {
  return { path: path.resolve(file), size: bytes.length, sha256: hash(bytes) };
}
function unchangedEvidence(initial, fresh) {
  assert.deepEqual(fresh, initial, 'Initial handoff/public projections changed');
}
function options(args) {
  const result = { run: false, selfTest: false };
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (key === '--run' || key === '--self-test') {
      const field = key === '--run' ? 'run' : 'selfTest';
      assert.equal(result[field], false, `Duplicate ${key}`);
      result[field] = true;
    } else {
      assert.ok(['--handoff', '--seal', '--artifacts', '--out', '--go'].includes(key), `Unknown argument ${key}`);
      const field = key.slice(2);
      assert.equal(result[field], undefined, `Duplicate ${key}`);
      assert.ok(args[i + 1] && !args[i + 1].startsWith('--'), `Missing ${key}`);
      result[field] = args[++i];
    }
  }
  if (result.selfTest) {
    assert.equal(args.length, 1, '--self-test cannot launch or consume a profile');
    return result;
  }
  for (const field of ['handoff', 'seal', 'artifacts', 'out']) assert.equal(typeof result[field], 'string', `Missing --${field}`);
  if (result.run) assert.equal(result.go, source, '--run requires explicit --go <pinned source> after Root approval');
  else assert.equal(result.go, undefined, '--go belongs only to --run');
  return result;
}
function validateCases(cases, rows, connections) {
  assert.ok(Array.isArray(cases) && cases.length === Object.keys(requiredCases).length);
  assert.ok(Array.isArray(rows) && rows.length === cases.length);
  assert.ok(Array.isArray(connections));
  assert.equal(new Set(cases.map((item) => item.id)).size, cases.length);
  assert.equal(new Set(rows.map((item) => item.key)).size, rows.length);
  assert.equal(new Set(cases.map((item) => item.key)).size, cases.length, 'Case operation keys must be distinct');
  assert.deepEqual(new Set(cases.map((item) => item.key)), new Set(rows.map((item) => item.key)), 'Cases must cover every exact row');
  for (const item of cases) {
    assert.ok(Object.hasOwn(requiredCases, item.id), `Unexpected case ${item.id}`);
    assert.equal(item.state, requiredCases[item.id]);
    const row = rows.find((candidate) => candidate.key === item.key);
    assert.ok(row, `Missing exact row ${item.id}`);
    assert.equal(row.state, item.state);
    assert.equal(row.externalId ?? null, item.externalId ?? null);
    assert.equal(row.code ?? null, item.code);
    assert.equal(row.call.operation, item.operation);
    assert.equal(row.call.revision, item.revision);
    assert.equal(row.context.source, 'owner');
    assert.deepEqual(row.events ?? [], item.events);
    assert.equal(item.events.length, ['denied', 'visual-ask'].includes(item.id) ? 0 : 3);
    if (item.events.length)
      assert.deepEqual(
        item.events.map((event) => event.kind),
        ['sent', 'accepted', 'started'],
      );
    assert.equal(new Set(item.events.map((event) => event.id)).size, item.events.length);
    for (const field of ['requiredText', 'forbiddenText']) {
      assert.ok(Array.isArray(item[field]) && item[field].every((text) => typeof text === 'string' && text.length > 0));
    }
    const connection = connections.find((candidate) => candidate.record.connectionId === row.call.connectionId);
    assert.ok(connection, `Missing saved connection ${item.id}`);
    if (item.id === 'revoked') assert.equal(connection.record.revoked, true);
  }
}
function check(input, baseline, outputExists = false) {
  const handoffBytes = fs.readFileSync(input.handoff);
  const handoffEvidence = evidenceFile(input.handoff, handoffBytes);
  if (baseline) unchangedEvidence(baseline.evidence.handoff, handoffEvidence);
  const handoff = JSON.parse(handoffBytes.toString('utf8'));
  assert.equal(handoff.version, 1);
  assert.equal(handoff.state, 'PASS', 'API actor must pass first');
  assert.equal(handoff.workerClosed, true, 'Never share a live worker profile');
  assert.equal(handoff.gui, false, 'Expected backend-only actor handoff');
  const root = physicalDirectory(handoff.root);
  assert.match(root, /^[DF]:[\\/]/i, 'QA root must be on D:/F:');
  assert.ok(samePath(handoff.profileRoot, path.join(root, 'profile')), 'Exact actor profile, no relocation');
  assert.ok(samePath(handoff.dataDir, path.join(handoff.profileRoot, 'data')));
  const profile = physicalDirectory(handoff.profileRoot);
  physicalDirectory(handoff.dataDir);
  assert.ok(within(root, fs.realpathSync(handoff.repo)), 'Actor project must belong to this fresh QA root');
  assert.ok(samePath(handoff.pins.product, product));
  assert.ok(samePath(handoff.buildRoot, product));
  assert.ok(samePath(fs.realpathSync(product), product), 'Pinned product must not redirect elsewhere');
  assert.equal(handoff.pins.revision, source);
  assert.equal(handoff.pins.sealSha256.toLowerCase(), sealSha256, 'Exact build freeze');
  assert.equal(handoff.pins.artifactsSha256.toLowerCase(), artifactsSha256, 'Exact build artifact index');
  const seal = JSON.parse(verifiedFile(input.seal, handoff.pins.sealSha256).toString('utf8'));
  const artifactsBytes = verifiedFile(input.artifacts, handoff.pins.artifactsSha256);
  const artifacts = JSON.parse(artifactsBytes.toString('utf8'));
  assert.equal(seal.source.commit, source);
  assert.ok(samePath(seal.product, product));
  for (const runtime of [seal.node, seal.electron, seal.native]) verifiedFile(runtime.path, runtime.sha256, runtime.size);
  verifiedFile(git.path, git.sha256);
  assert.ok(samePath(process.execPath, seal.node.path), 'Run with the Node executable pinned by the build seal');
  assert.ok(samePath(seal.artifactIndex.path, input.artifacts));
  assert.equal(seal.artifactIndex.sha256.toLowerCase(), hash(artifactsBytes));
  assert.equal(seal.artifactIndex.size, artifactsBytes.length);
  assert.equal(artifacts.sourceCommit, source);
  assert.ok(Array.isArray(artifacts.files) && artifacts.files.length > 0);
  assert.equal(artifacts.count, artifacts.files.length);
  let total = 0;
  const seen = new Set();
  for (const artifact of artifacts.files) {
    assert.equal(typeof artifact.relative, 'string');
    const file = path.resolve(product, artifact.relative);
    assert.ok(within(product, file), 'Artifact path escaped pinned product');
    assert.ok(samePath(file, artifact.path));
    assert.ok(samePath(fs.realpathSync(file), file), 'Artifact must not redirect outside its pinned location');
    assert.equal(seen.has(file.toLowerCase()), false, 'Duplicate sealed artifact');
    seen.add(file.toLowerCase());
    verifiedFile(file, artifact.sha256, artifact.size);
    total += artifact.size;
  }
  assert.equal(artifacts.totalBytes, total);
  const projectionBytes = [handoff.publicRows, handoff.publicConnections].map((projection) => {
    assert.ok(within(root, fs.realpathSync(projection.file)), 'Public projection must stay inside actor QA root');
    return verifiedFile(projection.file, projection.sha256);
  });
  const evidence = {
    handoff: handoffEvidence,
    rows: evidenceFile(handoff.publicRows.file, projectionBytes[0]),
    connections: evidenceFile(handoff.publicConnections.file, projectionBytes[1]),
  };
  if (baseline) unchangedEvidence(baseline.evidence, evidence);
  const [rows, connections] = projectionBytes.map((bytes) => JSON.parse(bytes.toString('utf8')));
  validateCases(handoff.cases, rows, connections);
  assert.equal(fs.readFileSync(path.join(profile, 'background-profile-id'), 'utf8').trim(), handoff.profileId);
  assert.match(handoff.profileId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  const out = path.resolve(input.out);
  outputDirectory(out, root, profile, outputExists);
  return { handoff, rows, connections, out, evidence, nodePath: seal.node.path, electronPath: seal.electron.path, sealSha256 };
}

// DOM events only, no Playwright desktop mouse/keyboard, BrowserWindow.show/focus or Core mutation.
async function click(locator) {
  await locator.waitFor({ state: 'visible', timeout: 30_000 });
  assert.equal(await locator.count(), 1, 'Navigation must resolve one real DOM control');
  const element = await locator.elementHandle();
  assert.ok(element);
  try {
    await locator.page().waitForFunction((node) => node.isConnected && !node.disabled, element, { timeout: 30_000 });
  } finally {
    await element.dispose();
  }
  assert.equal(await locator.isEnabled(), true);
  await locator.evaluate((element) => element.click());
}
// Installed as the earliest main-process evaluate after launch resolves, before firstWindow().
// Startup before this boundary and events during process shutdown are not observable retroactively.
function beginWindowObservation({ app: electronApp, BrowserWindow }) {
  if (globalThis.__accept06WindowObservation) throw new Error('Window observer already installed');
  const observation = {
    startedAt: new Date().toISOString(),
    startupBeforeBoundaryObserved: false,
    shutdownAfterLastSnapshotObserved: false,
    attached: [],
    events: [],
  };
  globalThis.__accept06WindowObservation = observation;
  const observed = new WeakSet();
  const attach = (win, existedAtBoundary) => {
    if (observed.has(win)) return;
    observed.add(win);
    observation.attached.push({
      id: win.id,
      attachedAt: new Date().toISOString(),
      existedAtBoundary,
      visible: win.isVisible(),
      focused: win.isFocused(),
    });
    for (const kind of ['show', 'focus']) win.on(kind, () => observation.events.push({ id: win.id, kind, at: new Date().toISOString() }));
  };
  electronApp.on('browser-window-created', (_event, win) => attach(win, false));
  for (const win of BrowserWindow.getAllWindows()) attach(win, true);
  return observation;
}
async function hidden(app, expectedProfile) {
  const state = await app.evaluate(({ app: electronApp, BrowserWindow }, profile) => {
    if (!globalThis.__accept06WindowObservation) throw new Error('Missing window observer');
    return {
      snapshotAt: new Date().toISOString(),
      platform: process.platform,
      packaged: electronApp.isPackaged,
      profile: electronApp.getPath('userData'),
      expectedProfile: profile,
      hidden: process.env.PURPLEFLOW_HIDDEN,
      nativeBackground: process.env.PURPLEFLOW_E2E_NATIVE_BACKGROUND,
      windows: BrowserWindow.getAllWindows().map((win) => ({ id: win.id, visible: win.isVisible(), focused: win.isFocused() })),
      observation: globalThis.__accept06WindowObservation,
    };
  }, expectedProfile);
  assert.equal(state.platform, 'win32');
  assert.equal(state.packaged, false);
  assert.ok(samePath(state.profile, expectedProfile));
  assert.equal(state.hidden, '1');
  assert.equal(state.nativeBackground, '1');
  assert.ok(state.windows.length > 0);
  assert.ok(
    state.windows.every((win) => !win.visible && !win.focused),
    'A window became visible/focused',
  );
  assert.ok(
    state.observation.attached.every((win) => !win.visible && !win.focused),
    'A window was visible/focused at attachment',
  );
  assert.deepEqual(state.observation.events, [], 'No window show/focus events permitted inside the observed interval');
  return state;
}
async function navigate(page, repo) {
  await page.waitForLoadState('domcontentloaded');
  await click(page.getByRole('button', { name: 'Сценарии', exact: true }));
  await click(page.getByRole('button', { name: 'Проект сценария', exact: true }));
  // The backend actor registered this project. A missing option is a setup gap, never an OS picker fallback.
  const option = page.getByRole('option').filter({ hasText: repo });
  await click(option);
  const panel = page.getByRole('region', { name: 'Программные адаптеры', exact: true });
  await panel.waitFor({ state: 'visible', timeout: 30_000 });
  await click(panel.getByRole('button', { name: 'Обновить подключения и историю', exact: true }));
  await waitReady(panel);
  return panel;
}
async function waitReady(panel) {
  const element = await panel.elementHandle();
  assert.ok(element);
  try {
    await panel.page().waitForFunction(
      (node) => {
        const refresh = [...node.querySelectorAll('button')].find(
          (button) => button.textContent.trim() === 'Обновить подключения и историю',
        );
        const fieldset = node.querySelector(':scope > fieldset');
        return node.isConnected && refresh && !refresh.disabled && fieldset && !fieldset.disabled;
      },
      element,
      { timeout: 30_000, polling: 100 },
    );
  } finally {
    await element.dispose();
  }
}
// Native viewport capture, explicitly hidden; freshness still requires visual verification.
async function capturePng(app, page, file) {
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
// These are ordinary real viewport frames; no stitching or DOM/layout replacement.
async function captureFrame(app, page, article, file, block) {
  const pendingGeometry = article.evaluate(async (element, edge) => {
    element.scrollIntoView({ block: edge, inline: 'nearest', behavior: 'instant' });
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
    const box = element.getBoundingClientRect();
    const target = { x: box.x, y: box.y, width: box.width, height: box.height };
    const viewport = { width: globalThis.innerWidth, height: globalThis.innerHeight };
    const clip = { left: 0, top: 0, right: viewport.width, bottom: viewport.height };
    for (let parent = element.parentElement; parent; parent = parent.parentElement) {
      const style = globalThis.getComputedStyle(parent),
        rect = parent.getBoundingClientRect();
      if (/hidden|clip|scroll|auto/.test(style.overflowX)) {
        clip.left = Math.max(clip.left, rect.left + parent.clientLeft);
        clip.right = Math.min(clip.right, rect.left + parent.clientLeft + parent.clientWidth);
      }
      if (/hidden|clip|scroll|auto/.test(style.overflowY)) {
        clip.top = Math.max(clip.top, rect.top + parent.clientTop);
        clip.bottom = Math.min(clip.bottom, rect.top + parent.clientTop + parent.clientHeight);
      }
    }
    return {
      target,
      viewport,
      clip,
      paintReady: { fonts: true, animationFrames: 2, timeoutMs: 10_000, hostTimeoutMs: 12_000 },
      intersectionArea:
        Math.max(0, Math.min(box.right, clip.right) - Math.max(box.left, clip.left)) *
        Math.max(0, Math.min(box.bottom, clip.bottom) - Math.max(box.top, clip.top)),
      fullTargetVisible:
        box.width > 0 &&
        box.height > 0 &&
        box.left >= clip.left &&
        box.top >= clip.top &&
        box.right <= clip.right &&
        box.bottom <= clip.bottom,
    };
  }, block);
  // Locator.evaluate uses no execution timeout in the pinned SDK; bound it from Node as well.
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
  if (!(geometry.target.width > 0 && geometry.target.height > 0)) throw new Error('Target has no positive area');
  return { ...(await capturePng(app, page, file)), scrollBlock: block, ...geometry };
}
function requireCaptureCoverage(frames) {
  if (!frames.some((frame) => Number.isFinite(frame.intersectionArea) && frame.intersectionArea > 0))
    throw new Error('No target pixels in captured frames');
}
async function closeApplication(app) {
  if (!app) return null;
  await app.close();
  return true;
}
async function inspect(app, page, checked, cycle) {
  const { handoff, rows, connections, out } = checked;
  const panel = await navigate(page, handoff.repo);
  await hidden(app, handoff.profileRoot);
  await page.waitForFunction((count) => globalThis.document.querySelectorAll('.adapter-history-row').length === count, rows.length);
  const observations = [];
  for (const item of handoff.cases) {
    await waitReady(panel);
    const row = rows.find((candidate) => candidate.key === item.key);
    const article = panel.locator('.adapter-history-row').filter({
      has: page.locator('p.harness-meta').filter({ hasText: `Ключ ${item.key} ·` }),
    });
    assert.equal(await article.count(), 1, `Exact history key ${item.key}`);
    assert.equal(await article.locator(':scope > strong').innerText(), `${item.operation} · ${stateTitles[item.state]}`);
    await click(article.locator(':scope > details > summary'));
    const actual = JSON.parse(await article.locator(':scope > details > pre').innerText());
    assert.deepEqual(actual.call, row.call, `Exact persisted call ${item.id}`);
    assert.equal(actual.externalId ?? null, item.externalId ?? null);
    const recovery = article.getByRole('region', { name: `Восстановление операции ${item.key}`, exact: true });
    const events = recovery.getByRole('listitem');
    assert.equal(await events.count(), item.events.length);
    for (let i = 0; i < item.events.length; i++) {
      const event = events.nth(i),
        expected = item.events[i];
      assert.equal(await event.locator('strong').innerText(), eventTitles[expected.kind]);
      assert.equal(await event.locator('time').getAttribute('datetime'), expected.at);
      if (expected.externalId) assert.ok((await event.innerText()).includes(`внешний ID ${expected.externalId}`));
    }
    const text = await article.innerText();
    if (item.code) assert.ok(text.includes(item.code), `Actual error code ${item.id}`);
    if (item.state === 'unknown') assert.ok(text.includes('Следующее действие:'), `Manual/recovery reason ${item.id}`);
    for (const required of item.requiredText) assert.ok(text.includes(required), `Missing guidance ${item.id}: ${required}`);
    for (const forbidden of item.forbiddenText) assert.equal(text.includes(forbidden), false, `Wrong guidance ${item.id}`);
    if (['no-status', 'revoked', 'unavailable'].includes(item.id)) {
      if (item.id === 'unavailable') {
        const connection = connections.find((candidate) => candidate.record.connectionId === row.call.connectionId);
        assert.ok(
          connection?.record.trusted &&
            !connection.record.revoked &&
            connection.record.revision === row.call.revision &&
            connection.manifest.operations.some((operation) => operation.id === row.call.operation && operation.status === true),
          'Positive reconciliation control needs a current connection with status support',
        );
      }
      assert.equal(
        await article.getByRole('button', { name: 'Сверить статус', exact: true }).isDisabled(),
        item.id !== 'unavailable',
        `Reconcile button availability: ${item.id}`,
      );
    }
    if (item.state === 'ask') {
      assert.deepEqual(
        JSON.parse(await article.getByLabel(`Точный вход запроса ${item.key}`, { exact: true }).innerText()),
        row.call.input,
      );
      const connection = connections.find((candidate) => candidate.record.connectionId === row.call.connectionId);
      assert.ok(
        connection?.record.trusted && !connection.record.revoked && connection.record.revision === row.call.revision,
        'Ask control needs the trusted exact connection',
      );
      for (const name of ['Разрешить эту отправку', 'Отклонить'])
        assert.equal(await article.getByRole('button', { name, exact: true }).isEnabled(), true, `Ask action enabled: ${name}`);
    }
    if (item.id === 'revoked') {
      const connection = connections.find((candidate) => candidate.record.connectionId === row.call.connectionId);
      await click(panel.getByRole('button', { name: 'Подключение адаптера', exact: true }));
      await click(
        page.getByRole('option', {
          name: `${connection.manifest.title} · ${connection.record.destination} · ${connection.record.accountId} · отозвано`,
          exact: true,
        }),
      );
      assert.equal(await panel.getByRole('button', { name: 'Отозвать подключение', exact: true }).isDisabled(), true);
      assert.ok(text.includes('Подключение отозвано'));
    }
    await hidden(app, handoff.profileRoot);
    physicalDirectory(out);
    const observation = {
      id: item.id,
      key: item.key,
      revision: item.revision,
      operation: item.operation,
      state: item.state,
      externalId: actual.externalId ?? null,
      code: item.code,
      events: item.events.map(({ kind, at, externalId }) => ({ kind, at, externalId })),
      text,
      call: actual.call,
      publicRowSha256: hash(JSON.stringify(row)),
    };
    fs.writeFileSync(path.join(out, `${cycle}-${item.id}.dom.json`), JSON.stringify(observation, null, 2), { flag: 'wx' });
    // The exact expanded details are already in the DOM proof. Fold only this normal UI disclosure.
    await click(article.locator(':scope > details > summary'));
    const frames = [await captureFrame(app, page, article, path.join(out, `${cycle}-${item.id}.png`), 'start')];
    if (!frames[0].fullTargetVisible)
      frames.push(await captureFrame(app, page, article, path.join(out, `${cycle}-${item.id}-end.png`), 'end'));
    fs.writeFileSync(path.join(out, `${cycle}-${item.id}.capture.json`), JSON.stringify(frames, null, 2), { flag: 'wx' });
    requireCaptureCoverage(frames);
    observations.push({ ...observation, frames });
  }
  physicalDirectory(out);
  const pageScreenshot = await capturePng(app, page, path.join(out, `${cycle}-page.png`));
  return { observations, pageScreenshot, hidden: await hidden(app, handoff.profileRoot) };
}
async function run(input, checked) {
  assert.equal(process.platform, 'win32', 'This qualified driver is Windows-host only');
  const require = createRequire(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../app/package.json'));
  const { _electron } = require('@playwright/test');
  const executablePath = require('electron');
  assert.ok(samePath(executablePath, checked.electronPath), 'Use the exact sealed Electron executable');
  makeDirectory(checked.out);
  const runtimeTemp = path.join(checked.out, 'runtime-temp');
  makeDirectory(runtimeTemp);
  makeDirectory(path.join(checked.handoff.root, 'home'));
  fs.writeFileSync(path.join(runtimeTemp, 'empty.gitconfig'), '', { flag: 'wx' });
  const result = {
    source,
    product,
    profile: checked.handoff.profileRoot,
    sealSha256: checked.sealSha256,
    evidence: checked.evidence,
    publicRows: checked.handoff.publicRows,
    publicConnections: checked.handoff.publicConnections,
    state: 'STOP',
    cycles: [],
    pageErrors: [],
    coverage: {
      realDOM: true,
      coreAndIpcUnpatched: true,
      osPicker: false,
      tray: false,
      osNotifications: false,
      desktopInput: false,
      visualAcceptance: false,
      eventIdsInDOM: false,
      startupBeforeWindowObserver: false,
      shutdownAfterLastWindowSnapshot: false,
      osMainProcessExit: false,
    },
  };
  let app,
    closeResolved = null;
  try {
    for (const cycle of ['initial', 'restart']) {
      // Revalidate files and closed actor handoff immediately before each launch. Never relocate the profile.
      const fresh = check(input, checked, true);
      const env = launchEnvironment(fresh.handoff.root, runtimeTemp, fresh.nodePath);
      closeResolved = null; // No application object or close acknowledgement for this attempt yet.
      app = await _electron.launch({
        executablePath,
        cwd: path.join(product, 'app'),
        args: [path.join(product, 'app')],
        timeout: 60_000,
        env,
      });
      closeResolved = false;
      await app.evaluate(beginWindowObservation);
      const page = await app.firstWindow();
      await hidden(app, fresh.handoff.profileRoot);
      page.setDefaultTimeout(30_000);
      page.on('pageerror', (error) => result.pageErrors.push(error.message));
      const observed = await inspect(app, page, fresh, cycle);
      closeResolved = await closeApplication(app);
      app = undefined;
      const afterClose = check(input, checked, true);
      result.cycles.push({ cycle, ...observed, postCloseEvidence: afterClose.evidence });
    }
    assert.deepEqual(result.pageErrors, []);
    result.state = 'PASS';
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
    throw error;
  } finally {
    if (app) {
      try {
        closeResolved = await closeApplication(app);
        app = undefined;
      } catch (error) {
        closeResolved = false;
        result.closeError = String(error);
      }
    }
    result.finalPlaywrightCloseResolved = closeResolved;
    // App.close resolves the Playwright wrapper; it is not an OS main-PID exit proof.
    try {
      assert.notEqual(result.finalPlaywrightCloseResolved, false, 'Playwright close unresolved');
      result.finalEvidence = check(input, checked, true).evidence;
    } catch (error) {
      result.state = 'STOP';
      result.finalEvidenceError = String(error);
      process.exitCode = 1;
    }
    physicalDirectory(checked.out);
    fs.writeFileSync(path.join(checked.out, 'result.json'), JSON.stringify(result, null, 2));
    const files = fs
      .readdirSync(checked.out)
      .filter((name) => /\.(png|json)$/.test(name))
      .map((name) => artifact(path.join(checked.out, name)));
    fs.writeFileSync(
      path.join(checked.out, 'artifacts.json'),
      JSON.stringify({ source, product, profile: result.profile, files }, null, 2),
    );
  }
}
async function selfTest() {
  assert.equal(options(['--self-test']).selfTest, true);
  assert.throws(() => options(['--self-test', '--run']));
  assert.throws(() => options(['--run', '--handoff', 'h', '--seal', 's', '--artifacts', 'a', '--out', 'o']));
  assert.throws(() => options(['--handoff', 'h', '--seal', 's', '--artifacts', 'a', '--out', 'o', '--go', source]));
  assert.equal(options(['--handoff', 'h', '--seal', 's', '--artifacts', 'a', '--out', 'o']).run, false);
  assert.equal(within('D:/fixture', 'D:/fixture-other/file'), false);
  assert.equal(within('D:/fixture', 'D:/fixture/file'), true);
  assert.throws(() => validateCases([], [], []));
  const cases = Object.entries(requiredCases).map(([id, state], i) => ({
    id,
    key: `key-${i}`,
    state,
    externalId: null,
    operation: 'fixture',
    revision: 'r1',
    code: null,
    requiredText: [],
    forbiddenText: [],
    events: ['denied', 'visual-ask'].includes(id)
      ? []
      : ['sent', 'accepted', 'started'].map((kind) => ({ id: `${id}-${kind}`, kind, at: '2026-12-07T00:00:00Z' })),
  }));
  const rows = cases.map((item) => ({
    ...item,
    call: { connectionId: 'fixture', operation: item.operation, revision: item.revision },
    context: { source: 'owner' },
  }));
  validateCases(cases, rows, [{ record: { connectionId: 'fixture', revoked: true } }]);
  assert.throws(
    () =>
      validateCases(
        cases.map((item) => (item.id === 'dropped' ? { ...cases[0], id: item.id } : item)),
        rows,
        [{ record: { connectionId: 'fixture', revoked: true } }],
      ),
    /distinct/,
  );
  assert.throws(() =>
    validateCases(
      cases,
      rows.map((row, i) => (i ? row : { ...row, state: 'unknown' })),
      [{ record: { connectionId: 'fixture', revoked: true } }],
    ),
  );
  assert.throws(() => validateCases(cases, rows, [{ record: { connectionId: 'fixture', revoked: false } }]));
  const env = launchEnvironment('D:/fixture', 'D:/fixture/temp', 'C:/tools/node.exe');
  for (const key of ['CODEX_HOME', 'GEMINI_API_KEY', 'OPENAI_API_KEY', 'NODE_OPTIONS', 'NODE_COMPILE_CACHE', 'ELECTRON_RENDERER_URL'])
    assert.equal(Object.hasOwn(env, key), false);
  assert.equal(env.USERPROFILE, path.join('D:/fixture', 'home'));
  assert.equal(env.APPDATA, env.USERPROFILE);
  assert.equal(env.PURPLEFLOW_USER_DATA, path.join('D:/fixture', 'profile'));
  assert.equal(env.PURPLEFLOW_E2E_OFFSCREEN, '1');
  assert.equal(env.PATH, [path.dirname('C:/tools/node.exe'), path.dirname(git.path), 'C:\\Windows\\System32'].join(';'));
  const initial = { handoff: { sha256: 'a' }, rows: { sha256: 'b' }, connections: { sha256: 'c' } };
  unchangedEvidence(initial, structuredClone(initial));
  for (const key of Object.keys(initial)) assert.throws(() => unchangedEvidence(initial, { ...initial, [key]: { sha256: 'changed' } }));
  const fakeApp = new EventEmitter();
  const makeWindow = (id) => Object.assign(new EventEmitter(), { id, isVisible: () => false, isFocused: () => false });
  const oldWindow = makeWindow(1),
    newWindow = makeWindow(2);
  const observation = beginWindowObservation({ app: fakeApp, BrowserWindow: { getAllWindows: () => [oldWindow] } });
  try {
    assert.equal(observation.startupBeforeBoundaryObserved, false);
    assert.equal(observation.attached[0].existedAtBoundary, true);
    fakeApp.emit('browser-window-created', {}, newWindow);
    assert.equal(observation.attached[1].existedAtBoundary, false);
    newWindow.emit('show');
    newWindow.emit('focus');
    assert.deepEqual(
      observation.events.map(({ id, kind }) => ({ id, kind })),
      [
        { id: 2, kind: 'show' },
        { id: 2, kind: 'focus' },
      ],
    );
  } finally {
    delete globalThis.__accept06WindowObservation;
  }
  const fixture = fs.mkdtempSync(path.join(physicalDirectory('D:/CodexTemp'), 'accept06-ui-r2-'));
  const regular = path.join(fixture, 'regular'),
    redirected = path.join(fixture, 'redirected');
  makeDirectory(regular);
  fs.symlinkSync(regular, redirected, 'junction');
  assert.equal(physicalDirectory(regular), path.resolve(regular));
  assert.throws(() => physicalDirectory(redirected));
  assert.throws(() => physicalParent(path.join(redirected, 'new-output')));
  const proofFile = path.join(regular, 'proof.json');
  fs.writeFileSync(proofFile, '{"value":"initial"}');
  const bytes = verifiedFile(proofFile, hash(Buffer.from('{"value":"initial"}')));
  fs.writeFileSync(proofFile, '{"value":"changed"}');
  assert.deepEqual(JSON.parse(bytes.toString('utf8')), { value: 'initial' }, 'Consume the same verified bytes');
  assert.throws(() => unchangedEvidence(evidenceFile(proofFile, bytes), artifact(proofFile)));
  const captureCalls = [],
    paintOrder = [];
  const fakePage = { screenshot: () => assert.fail('Playwright page screenshot must not be used') };
  let visible = false,
    empty = false,
    offscreen = true,
    disposed = 0;
  const nativeBytes = Buffer.from('pure fixture: not an image');
  const fakeWindow = {
    isVisible: () => visible,
    isFocused: () => false,
    webContents: {
      isOffscreen: () => offscreen,
      async capturePage(...args) {
        paintOrder.push('capture');
        captureCalls.push(args);
        return { isEmpty: () => empty, toPNG: () => nativeBytes, getSize: () => ({ width: 800, height: 600 }) };
      },
    },
  };
  const fakeCaptureApp = {
    async browserWindow(page) {
      assert.equal(page, fakePage);
      return {
        evaluate: async (callback) => callback(fakeWindow),
        async dispose() {
          disposed++;
        },
      };
    },
  };
  const dimensions = ['innerWidth', 'innerHeight', 'getComputedStyle', 'document', 'requestAnimationFrame', 'cancelAnimationFrame'].map(
    (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)],
  );
  Object.assign(globalThis, {
    innerWidth: 800,
    innerHeight: 600,
    getComputedStyle: () => ({ overflowX: 'hidden', overflowY: 'auto' }),
    document: {
      fonts: {
        get ready() {
          paintOrder.push('fonts');
          return Promise.resolve();
        },
      },
    },
    requestAnimationFrame: (callback) =>
      setImmediate(() => {
        paintOrder.push('raf');
        callback(1);
      }),
    cancelAnimationFrame: (id) => clearImmediate(id),
  });
  const fakeElement = {
    parentElement: null,
    scrollIntoView(options) {
      paintOrder.push('scroll');
      captureCalls.push(options);
    },
    getBoundingClientRect: () => ({ x: 10, y: 30, left: 10, top: 30, right: 410, bottom: 130, width: 400, height: 100 }),
  };
  const fakeArticle = {
    evaluate: async (callback, argument) => callback(fakeElement, argument),
    screenshot: () => assert.fail('Element screenshot must not be used'),
  };
  try {
    const frame = await captureFrame(fakeCaptureApp, fakePage, fakeArticle, path.join(regular, 'capture-pure.bin'), 'start');
    assert.equal(frame.fullTargetVisible, true);
    assert.equal(frame.method, 'webContents.capturePage');
    assert.equal(frame.offscreen, true);
    assert.deepEqual(paintOrder, ['scroll', 'fonts', 'raf', 'raf', 'capture']);
    assert.deepEqual(captureCalls[0], { block: 'start', inline: 'nearest', behavior: 'instant' });
    assert.deepEqual(captureCalls[1], [
      { x: 0, y: 0, width: 0, height: 0 },
      { stayHidden: true, stayAwake: true },
    ]);
    assert.deepEqual(fs.readFileSync(frame.path), nativeBytes, 'Original native bytes survive transport');
    assert.equal(disposed, 1);
    fakeElement.parentElement = {
      parentElement: null,
      clientLeft: 0,
      clientTop: 0,
      clientWidth: 800,
      clientHeight: 60,
      getBoundingClientRect: () => ({ left: 0, top: 0 }),
    };
    const clipped = await captureFrame(fakeCaptureApp, fakePage, fakeArticle, path.join(regular, 'capture-end-pure.bin'), 'end');
    assert.equal(clipped.fullTargetVisible, false, 'Clipped target is not claimed complete');
    assert.equal(clipped.clip.bottom, 60);
    assert.ok(clipped.intersectionArea > 0);
    requireCaptureCoverage([clipped]); // Honest partial coverage remains valid.
    fakeElement.parentElement.clientHeight = 1;
    const emptyFrame = await captureFrame(fakeCaptureApp, fakePage, fakeArticle, path.join(regular, 'capture-empty-pure.bin'), 'end');
    assert.equal(emptyFrame.intersectionArea, 0);
    assert.throws(() => requireCaptureCoverage([emptyFrame, emptyFrame]), /No target pixels/);
    requireCaptureCoverage([emptyFrame, clipped]);
    fakeElement.getBoundingClientRect = () => ({ x: 10, y: 30, left: 10, top: 30, right: 10, bottom: 30, width: 0, height: 0 });
    await assert.rejects(
      captureFrame(fakeCaptureApp, fakePage, fakeArticle, path.join(regular, 'capture-zero-pure.bin'), 'start'),
      /positive area/,
    );
    visible = true;
    await assert.rejects(capturePng(fakeCaptureApp, fakePage, path.join(regular, 'visible-pure.bin')), /VISIBLE_OR_FOCUSED/);
    visible = false;
    empty = true;
    await assert.rejects(capturePng(fakeCaptureApp, fakePage, path.join(regular, 'empty-native-pure.bin')), /EMPTY_CAPTURE/);
    empty = false;
    offscreen = false;
    await assert.rejects(capturePng(fakeCaptureApp, fakePage, path.join(regular, 'onscreen-pure.bin')), /OFFSCREEN_REQUIRED/);
  } finally {
    for (const [key, descriptor] of dimensions) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
  let closeCalls = 0;
  assert.equal(await closeApplication(undefined), null, 'No app is not a successful close');
  assert.equal(
    await closeApplication({
      async close() {
        closeCalls++;
      },
    }),
    true,
  );
  assert.equal(closeCalls, 1);
  await assert.rejects(
    closeApplication({
      async close() {
        throw new Error('synthetic close failure');
      },
    }),
    /synthetic close failure/,
  );
  console.log(
    'PASS: CLI, seven distinct keys, whitelist env, immutable evidence, new-window observer and physical directory controls; no SDK import/launch',
  );
  console.log(JSON.stringify({ retainedPureFixture: fixture, sdkImported: false, launched: false }));
}

const input = options(process.argv.slice(2));
if (input.selfTest) await selfTest();
else {
  const checked = check(input);
  if (input.run) await run(input, checked);
  else
    console.log(
      JSON.stringify({
        state: 'CHECK_ONLY_PASS',
        source,
        product,
        profile: checked.handoff.profileRoot,
        cases: checked.handoff.cases.map((item) => item.id),
        launched: false,
      }),
    );
}
