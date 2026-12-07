// Plan-stage prototype. CLI performs read-only checks; it cannot launch the app or a model.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

export const pins = Object.freeze({
  build: 'D:/CodexAcceptance/h09-h11-build-ef75c57',
  seal: 'dce328e9075f9c3ba018552a74d1aa81f178317da8c1d4617b6af51d1721ffcd',
  fixture: 'D:/CodexAcceptance/f9-writer-aligned-20b715-r2/package',
  digest: '531b8d0f7ab4eb0648f5032f308d29b6bc17f0012b3110adfede926e22a0adec',
  node: 'C:/Users/radio/.codex/tools/node-v22.23.5-win-x64/node.exe',
  cli: 'C:/Users/radio/AppData/Local/OpenAI/Codex/bin/45e749ac65b97f3a/codex.exe',
  cliSha: '6c6b97a54db72d435dad217f7a428add2b40318f4cb077409ad1945bd7923541',
  root: 'D:/CodexAcceptance/accept09-selected-mcp-ef75c57-qa3',
});
const operations = ['search', 'read-recruiter-messages', 'read-mail'];
const collections = ['vacancy', 'recruiter-message', 'mail', 'queue', 'rules'];
const destination = 'https://control.jobs.harness.invalid/';
const input = { filters: { query: 'synthetic control' } };
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const sha = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

export function checkOnly() {
  const sealFile = path.join(pins.build, 'evidence/handoff-freeze.json');
  assert.equal(sha(sealFile), pins.seal);
  const seal = read(sealFile);
  for (const pin of [seal.electron, seal.node, seal.native, seal.artifactIndex]) assert.equal(sha(pin.path), pin.sha256);
  for (const file of read(seal.artifactIndex.path).files) assert.equal(sha(file.path), file.sha256, file.relative);
  assert.equal(sha(pins.cli), pins.cliSha);
  const fixture = read(path.join(path.dirname(pins.fixture), 'fixture-manifest.json')).package;
  assert.equal(fixture.digest, pins.digest);
  for (const [file, hash] of Object.entries(fixture.files)) assert.equal(sha(path.join(pins.fixture, file)), hash);
  const manifest = read(path.join(pins.fixture, 'adapter.json'));
  assert.equal(manifest.version, '1.0.3');
  assert.deepEqual(
    manifest.operations.map((op) => op.id),
    operations,
  );
  assert.ok(manifest.operations.every((op) => op.access === 'read'));
  assert.deepEqual(manifest.secretNames, []);
  assert.equal(fs.existsSync(pins.root), false, 'Fresh QA root is already present; do not overwrite or pick another automatically');
  return { state: 'plan-only-pins-pass', root: pins.root, artifacts: 1316, electron: 0, core: 0, native: 0, model: 0 };
}

// Reuse the stock hidden launcher shape; called only by a separately reviewed Root-GO harness.
// The caller creates the new Git repository and non-secret settings fixture before this call.
export async function launchHidden(profile) {
  assert.equal(path.resolve(profile), path.resolve(pins.root, 'profile'));
  const require = createRequire(new URL('../../app/package.json', import.meta.url));
  const { _electron } = require('@playwright/test');
  const seal = read(path.join(pins.build, 'evidence/handoff-freeze.json'));
  const env = {};
  for (const key of [
    'SystemRoot',
    'WINDIR',
    'ComSpec',
    'SystemDrive',
    'PATHEXT',
    'USERPROFILE',
    'APPDATA',
    'LOCALAPPDATA',
    'HOMEDRIVE',
    'HOMEPATH',
  ])
    if (process.env[key]) env[key] = process.env[key];
  assert.ok(env.USERPROFILE && env.SystemRoot, 'Ordinary Windows subscription home is unavailable');
  env.HOME = env.USERPROFILE; // Default CLI subscription auth only; no CODEX_HOME/provider/proxy/node option inheritance.
  env.PATH = [path.dirname(pins.node), 'C:/Program Files/Git/cmd', path.join(env.SystemRoot, 'System32')].join(path.delimiter);
  Object.assign(env, {
    PURPLEFLOW_USER_DATA: profile,
    PURPLEFLOW_HIDDEN: '1',
    PURPLEFLOW_E2E_NATIVE_BACKGROUND: '1',
    PURPLEFLOW_E2E_OFFSCREEN: '1',
    PURPLEFLOW_MUTE: '1',
    PURPLEFLOW_CHAT_BROWSER: 'off',
    TEMP: path.join(pins.root, 'temp'),
    TMP: path.join(pins.root, 'temp'),
    NODE_COMPILE_CACHE: path.join(pins.root, 'temp/node-compile-cache'),
    GIT_CONFIG_GLOBAL: path.join(pins.root, 'gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
  });
  const appDir = path.join(pins.build, 'product/app');
  const app = await _electron.launch({ executablePath: seal.electron.path, cwd: appDir, args: [appDir], env, timeout: 60000 });
  try {
    const page = await app.firstWindow();
    await page.waitForFunction(() => typeof globalThis.purpleflow?.core?.getChat === 'function', undefined, { timeout: 60000 });
    const state = await app.evaluate(({ app, BrowserWindow }) => ({
      profile: app.getPath('userData'),
      packaged: app.isPackaged,
      windows: BrowserWindow.getAllWindows().map((w) => ({
        visible: w.isVisible(),
        focused: w.isFocused(),
        offscreen: w.webContents.isOffscreen(),
      })),
    }));
    assert.equal(path.resolve(state.profile), path.resolve(profile));
    assert.equal(state.packaged, false);
    assert.ok(state.windows.length > 0 && state.windows.every((w) => !w.visible && !w.focused && w.offscreen === true));
    return { app, page };
  } catch (error) {
    try {
      await app.close();
    } catch {
      /* Preserve the original validation failure; no retry or leaked handle. */
    }
    throw error;
  }
}

export function publicCalls(page, record) {
  const allowed = new Set([
    'attachProject',
    'getProjectAccess',
    'saveProjectAccess',
    'registerProgramAdapter',
    'getJobSearchWorkspace',
    'applyJobSearchCommand',
    'saveHarnessWorkflow',
    'previewBackgroundSchedule',
    'saveBackgroundSchedule',
    'runBackgroundSchedule',
    'getHarnessRun',
    'revokeBackgroundSchedule',
    'createChat',
    'updateChat',
    'getChatJobReadCatalog',
    'sendChat',
    'getChat',
    'stopChat',
  ]);
  return async (method, ...args) => {
    assert.ok(allowed.has(method));
    const started = Date.now();
    try {
      return await page.evaluate(({ method, args }) => globalThis.purpleflow.core[method](...args), { method, args });
    } finally {
      record({ type: 'public-call', method, started, durationMs: Date.now() - started });
    }
  };
}

// Future setup phase only: actual public owner APIs, no imported old receipts, private SQL or fake collector.
export async function prepareOwnerScope(call, project, record) {
  const members = await call('attachProject', project);
  assert.equal(members.members.length, 1);
  const projectId = members.projectId;
  const access = await call('getProjectAccess', projectId);
  await call('saveProjectAccess', projectId, members.version, access.accessVersion, { checks: { [members.members[0].repoId]: 'read' } });
  const connection = await call('registerProgramAdapter', project, {
    directory: pins.fixture,
    runtimePath: pins.node,
    digest: pins.digest,
    trust: true,
    destination,
    accountId: 'control-public',
    config: {},
    modes: Object.fromEntries(operations.map((op) => [op, 'automatic'])),
  });
  const view = () => call('getJobSearchWorkspace', projectId);
  const command = async (payload) => {
    const result = await call('applyJobSearchCommand', projectId, { ...payload, expectedRevision: (await view()).revision });
    assert.equal(result.ok, true, `Owner setup refused ${payload.kind}; do not retry`);
    return result;
  };
  const source = (
    await command({
      kind: 'saveSource',
      input: { address: destination, desiredOperations: operations, existingConnectionId: connection.record.connectionId },
    })
  ).reference;
  assert.ok(source);
  const selected = [];
  for (const operation of operations) {
    const workspace = await view();
    const row = workspace.sourceWorkspaceView.sources.find((row) => row.source.id === source.id && row.source.version === source.version);
    const options = row.operations
      .find((row) => row.operation === operation)
      .options.filter((option) => option.state === 'available' && option.identity?.connectionId === connection.record.connectionId);
    assert.equal(options.length, 1);
    const optionId = options[0].optionId;
    await command({ kind: 'selectSourceConnection', source, optionId });
    const draft = (await command({ kind: 'prepareSourceRead', source, optionId, input })).sourceRead;
    assert.equal(draft.state, 'draft');
    assert.equal(draft.workflow.stages.length, 1);
    assert.ok(draft.workflow.stages.every((stage) => stage.kind === 'program'));
    await call('saveHarnessWorkflow', project, draft.workflow);
    const request = `Once import synthetic ${operation}; no model and no remote site.`;
    const preview = await call('previewBackgroundSchedule', project, request);
    const id = randomUUID();
    await call(
      'saveBackgroundSchedule',
      project,
      { id, revision: 1, enabled: true, firstDue: Date.now() + 7 * 86400000, periodMs: 86400000, timeZone: 'UTC' },
      null,
      preview,
      'allowExact',
    );
    const dispatched = await call('runBackgroundSchedule', project, id, 1);
    assert.equal(dispatched.joined, false);
    const deadline = Date.now() + 60000;
    let run;
    do {
      run = await call('getHarnessRun', dispatched.runId);
      if (run.status !== 'running') break;
      assert.ok(Date.now() < deadline, 'Setup observation timed out; no re-dispatch');
      await new Promise((resolve) => setTimeout(resolve, 300));
    } while (run.status === 'running');
    record({ type: 'import-result', operation, run });
    assert.equal(run.status, 'passed');
    await call('revokeBackgroundSchedule', project, id, 1);
    await command({ kind: 'qualifySource', source, optionId, operation });
    selected.push({ operation, optionId });
  }
  return { projectId, connectionId: connection.record.connectionId, source, selected };
}

// Passive diagnostic subscription. No response handler replacement, raw headers, bearer, body, env or argv.
export async function observeMcp(app, enabled) {
  return app.evaluate(async (_, enabled) => {
    const dc = process.getBuiltinModule('diagnostics_channel');
    if (enabled) {
      if (globalThis.__selectedMcpObserver) throw new Error('Observer already installed');
      const events = [];
      const listener = ({ request, response }) => {
        if (request.url === '/mcp/jobs') events.push({ at: Date.now(), method: request.method, status: response.statusCode });
      };
      dc.channel('http.server.response.finish').subscribe(listener);
      globalThis.__selectedMcpObserver = { listener, events };
      return null;
    }
    const observer = globalThis.__selectedMcpObserver;
    if (!observer) throw new Error('Observer missing');
    dc.channel('http.server.response.finish').unsubscribe(observer.listener);
    delete globalThis.__selectedMcpObserver;
    return observer.events;
  }, enabled);
}

export const prompt = `This is one synthetic read-only QA answer. Use only purpleflow-jobs/jobs_read, no shell/files/web or other MCP.
List vacancy, recruiter-message, mail, queue and rules once each (limit 10), then get exactly the first vacancy ref.
Use the supplied search operationRef for exactly one adapter-read with intent qa-search-once, then adapter-result with that same intent.
Do not invoke the other direct operations or repeat a failed/unknown call. Do not invent references or claim effects.
Finish briefly with observed row counts, the vacancy title and the direct operation key/state. No code or file changes.`;

const expired = Symbol('observation-deadline');
async function beforeDeadline(promise, deadline, now) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(expired), Math.max(0, deadline - now()));
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Monotonic deadline and exact answer identity; ACK is never a terminal observation. Timing is injectable only for unit controls. */
export async function awaitSelectedAnswer(call, chatId, record, options = {}) {
  const now = options.now ?? (() => performance.now());
  const wait = options.wait ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const deadline = options.deadline ?? now() + 5 * 60000;
  let answerId = null,
    stopIssued = false,
    settlementDeadline;
  const expire = async () => {
    if (options.refused) throw new Error('REFUSAL_SETTLEMENT_UNCONFIRMED');
    if (stopIssued) throw new Error('STOP_SETTLEMENT_UNCONFIRMED');
    stopIssued = true;
    settlementDeadline = now() + (options.settleMs ?? 60000);
    record({ type: 'true-turn-deadline', chatId, answerId });
    try {
      await beforeDeadline(call('stopChat', chatId), settlementDeadline, now);
    } catch (error) {
      if (error === expired) throw new Error('STOP_SETTLEMENT_UNCONFIRMED', { cause: error });
      throw error;
    }
  };
  for (;;) {
    let result;
    try {
      result = await beforeDeadline(call('getChat', chatId), stopIssued ? settlementDeadline : deadline, now);
    } catch (error) {
      if (error !== expired) throw error;
      await expire();
      continue;
    }
    assert.equal(result?.chat?.id, chatId, 'Exact chat is unavailable');
    const users = result.chat.messages.filter((row) => row.role === 'user');
    const answers = result.chat.messages.filter((row) => row.role === 'assistant');
    assert.ok(users.length <= 1 && answers.length <= 1, 'Unexpected additional turn');
    const answer = answers[0];
    if (answer) {
      assert.equal(typeof answer.id, 'string');
      if (answerId === null) answerId = answer.id;
      assert.equal(answer.id, answerId, 'Answer was replaced');
    }
    if (answer && answer.pending !== true && result.busy === false) {
      assert.equal(users.length, 1, 'Answer has no exact owner request');
      const state = answer.error ? 'failed' : answer.stopped ? 'stopped' : 'completed';
      record({ type: 'exact-answer-terminal', state, answerId, stopIssued, result });
      return { state, chatId, answerId, stopIssued, result };
    }
    if (options.refused && !answer && result.busy === false) {
      record({ type: 'send-refused-no-answer', result });
      return { state: 'refused', chatId, answerId: null, stopIssued: false, result };
    }
    if (now() >= (stopIssued ? settlementDeadline : deadline)) {
      record({ type: stopIssued ? 'stop-settlement-unconfirmed' : 'pending-at-deadline', chatId, answerId, result });
      await expire();
    }
    await wait(250);
  }
}

// Future model phase: exactly one sendChat; title is explicitly fixed to prevent nameChat's extra model request.
export async function selectedTurn(app, call, project, scope, record) {
  const chat = await call('createChat', { projectPath: project, agent: 'codex', model: 'gpt-6.1-sol', effort: 'low', edits: false });
  await call('updateChat', chat.id, { title: 'Synthetic selected MCP read QA' });
  const catalog = await call('getChatJobReadCatalog', chat.id);
  assert.deepEqual(await call('getChatJobReadCatalog', chat.id), catalog); // Actual hot getter observation, no grant or model.
  assert.equal(catalog.state, 'ready');
  assert.equal(catalog.choices.length, 3);
  assert.deepEqual(catalog.choices.map((choice) => choice.operation).sort(), [...operations].sort());
  assert.ok(catalog.choices.every((choice) => choice.address === destination && choice.accountLabel === 'control-public'));
  for (const choice of catalog.choices) {
    assert.deepEqual(choice.source, scope.source);
    assert.equal(choice.optionId, scope.selected.find((row) => row.operation === choice.operation)?.optionId);
  }
  const selection = {
    sources: catalog.choices.map(({ source, optionId, receiptId }) => ({ source, optionId, receiptId, input })),
    collections,
    includeText: true,
  };
  const before = await call('getChat', chat.id);
  assert.equal(before?.chat?.id, chat.id);
  assert.equal(before.busy, false);
  assert.deepEqual(before.chat.messages, []);
  record({ type: 'explicit-owner-selection', chatId: chat.id, catalog, selection });
  await observeMcp(app, true);
  const deadline = performance.now() + 5 * 60000;
  try {
    let refused = false;
    try {
      await beforeDeadline(call('sendChat', chat.id, prompt, undefined, selection), deadline, () => performance.now());
    } catch (error) {
      if (error === expired) record({ type: 'send-ack-deadline', chatId: chat.id });
      else {
        refused = true;
        record({ type: 'send-refused', chatId: chat.id });
      }
    }
    return await awaitSelectedAnswer(call, chat.id, record, { deadline, refused });
  } finally {
    record({ type: 'actual-main-mcp-http', events: await observeMcp(app, false) });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  assert.ok(
    process.argv.length === 2 || (process.argv.length === 3 && process.argv[2] === '--check'),
    'PLAN_ONLY: no run entry point; independent review and separate Root GO are required',
  );
  console.log(JSON.stringify(checkOnly(), null, 2));
}
