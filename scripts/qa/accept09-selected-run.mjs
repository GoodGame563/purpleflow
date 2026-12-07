// Explicit phase glue over SOURCE-passed 9b4ecce. Import/default --check never creates a profile or starts a process.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { pins, launchHidden, publicCalls, prepareOwnerScope, selectedTurn } from './accept09-selected-turn.mjs';

const profile = path.join(pins.root, 'profile'),
  project = path.join(pins.root, 'project');
const evidence = path.join(pins.root, 'evidence');
const setupFile = path.join(evidence, 'setup-result.json');
const sha = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
const git = 'C:/Program Files/Git/bin/git.exe';

export function checkGlue() {
  assert.equal(
    sha(new URL('./accept09-selected-turn.mjs', import.meta.url)),
    '5bba84f39b8f1ed784892bd09d2ebab9399d48a035d663383e299ffc83c77e45',
  );
  const sealFile = path.join(pins.build, 'evidence/handoff-freeze.json');
  assert.equal(sha(sealFile), pins.seal);
  const seal = read(sealFile);
  for (const pin of [seal.electron, seal.node, seal.native]) assert.equal(sha(pin.path), pin.sha256);
  assert.equal(sha(pins.cli), pins.cliSha);
  assert.equal(sha(git), '055d45062709673dae69f5de1e46b8279aa77a5807c07171d70aa54f9c8cb0d3');
  return { state: 'glue-check-only', root: pins.root, build: seal.source.commit, profileCreated: false, actualCalls: 0 };
}

export function assertSetup(checkpoint) {
  assert.equal(checkpoint.phase, 'setup');
  assert.equal(checkpoint.state, 'PASS');
  assert.equal(checkpoint.root, pins.root);
  assert.equal(checkpoint.build, '220ad98a2572d930902a478d1299c98727f7db1f');
  assert.equal(checkpoint.exit?.state, 'observed');
  assert.equal(checkpoint.exit.code, 0);
  assert.equal(checkpoint.exit.signal, null);
  assert.equal(checkpoint.exit.close, 'fulfilled');
  for (const key of ['projectId', 'connectionId']) assert.equal(typeof checkpoint.scope?.[key], 'string');
  assert.equal(typeof checkpoint.scope.source?.id, 'string');
  assert.ok(Number.isSafeInteger(checkpoint.scope.source.version) && checkpoint.scope.source.version >= 1);
  assert.deepEqual(checkpoint.scope.selected.map((row) => row.operation).sort(), ['read-mail', 'read-recruiter-messages', 'search']);
  assert.ok(checkpoint.scope.selected.every((row) => typeof row.optionId === 'string' && row.optionId.length > 0));
}

/** Subscribe before close so a synchronous exit cannot be lost. Close acknowledgement alone never proves exit. */
export async function closeObserved(app, waitMs = 30000) {
  const child = app.process();
  let state = { state: 'unverified', close: 'pending', code: null, signal: null };
  let resolveExit;
  const exited = new Promise((resolve) => {
    resolveExit = resolve;
  });
  const onExit = (code, signal) => {
    state = { ...state, state: 'observed', code, signal };
    resolveExit();
  };
  child.once('exit', onExit);
  if (child.exitCode !== null || child.signalCode !== null) onExit(child.exitCode, child.signalCode);
  const close = Promise.resolve()
    .then(() => app.close())
    .then(
      () => {
        state = { ...state, close: 'fulfilled' };
      },
      () => {
        state = { ...state, close: 'rejected' };
      },
    );
  let timer;
  try {
    await Promise.race([
      Promise.all([close, exited]),
      new Promise((resolve) => {
        timer = setTimeout(resolve, waitMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    child.removeListener('exit', onExit);
  }
  return state;
}

function prepareFiles() {
  for (const name of ['profile', 'project', 'temp']) fs.mkdirSync(path.join(pins.root, name));
  fs.writeFileSync(path.join(pins.root, 'gitconfig'), '[user]\nname=Synthetic MCP QA\nemail=fixture@example.invalid\n', { flag: 'wx' });
  const env = {
    SystemRoot: process.env.SystemRoot,
    PATH: path.dirname(git),
    GIT_CONFIG_GLOBAL: path.join(pins.root, 'gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
  };
  const runGit = (...args) => execFileSync(git, ['-C', project, ...args], { env, windowsHide: true, encoding: 'utf8' }).trim();
  runGit('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(project, 'README.md'), 'Synthetic read-only MCP QA. No live accounts or repository instructions.\n');
  runGit('add', 'README.md');
  runGit('commit', '-qm', 'Initialize synthetic MCP read fixture');
  write(path.join(profile, 'settings.json'), {
    onboarded: true,
    authPrompted: true,
    enabledAgents: ['codex'],
    toolPaths: { codex: pins.cli, git },
    userConfig: false,
    notify: false,
    sound: false,
    maxParallel: 1,
    agentTimeoutMin: 2,
    testTimeoutMin: 1,
    proxy: { enabled: false, baseUrl: '', codexBaseUrl: '', apiKeyEnc: '' },
  });
  return runGit('rev-parse', 'HEAD');
}

function agentEvidence(result) {
  if (!result?.answerId) return { state: 'unavailable' };
  const principal = `jobs:${result.chatId}:${result.answerId}`;
  const directory = path.join(profile, 'adapters/operations');
  const rows = fs
    .readdirSync(directory)
    .filter((name) => /^[a-f0-9-]{36}\.json$/i.test(name))
    .map((name) => read(path.join(directory, name)))
    .filter((record) => record.row.context.source === 'agent' && record.row.context.principalId === principal)
    .map((record) => ({
      key: record.row.key,
      project: record.row.context.project,
      principal,
      connectionId: record.row.call.connectionId,
      operation: record.row.call.operation,
      intent: record.row.call.intent,
      state: record.row.state,
      code: record.row.code ?? null,
      digest: record.digest,
      inputHash: record.inputHash,
      attempts: record.attempts.map(({ id, method, startedAt, endedAt, code }) => ({ id, method, startedAt, endedAt, code })),
    }));
  return { state: 'observed-profile-records-only', principal, rows };
}

export async function executePhase(phase) {
  const checked = checkGlue(); // Critical sealed identities only; unchanged 1313-file SOURCE evidence is reused.
  let checkpoint;
  if (phase === 'turn') {
    checkpoint = read(setupFile);
    assertSetup(checkpoint);
  } else assert.equal(phase, 'setup');
  if (phase === 'setup') {
    fs.mkdirSync(pins.root);
    fs.mkdirSync(evidence);
  } // Exclusive: never reuse/reset a failed root.
  const startFile = path.join(evidence, `${phase}-start.json`);
  write(startFile, { phase, root: pins.root, at: new Date().toISOString(), setupSha: checkpoint ? sha(setupFile) : null });
  const record = (event) =>
    fs.appendFileSync(path.join(evidence, `${phase}-calls.jsonl`), JSON.stringify({ at: new Date().toISOString(), ...event }) + '\n');
  let app,
    scope = checkpoint?.scope,
    head = checkpoint?.head,
    result,
    failure = null;
  let exit = { state: 'unverified-preparation', close: 'not-owned', code: null, signal: null };
  try {
    if (phase === 'setup') head = prepareFiles();
    const launched = await launchHidden(profile);
    app = launched.app;
    const stockCall = publicCalls(launched.page, record);
    const call = async (method, ...args) => {
      const value = await stockCall(method, ...args);
      if (['attachProject', 'registerProgramAdapter', 'applyJobSearchCommand', 'runBackgroundSchedule'].includes(method))
        record({
          type: 'public-owner-ids',
          method,
          projectId: value?.projectId,
          connectionId: value?.record?.connectionId,
          reference: value?.reference,
          runId: value?.runId,
        });
      return value;
    };
    if (phase === 'setup') scope = await prepareOwnerScope(call, project, record);
    else result = await selectedTurn(app, call, project, scope, record);
  } catch (error) {
    failure = typeof error.message === 'string' && /^[A-Z_]{1,80}$/.test(error.message) ? error.message : 'PHASE_UNAVAILABLE';
    record({ type: 'phase-failure', code: failure });
  } finally {
    if (app) {
      try {
        exit = await closeObserved(app);
      } catch {
        exit = { state: 'unverified', close: 'observation-failed', code: null, signal: null };
      }
    }
  }
  const closed = exit.state === 'observed' && exit.code === 0 && exit.signal === null && exit.close === 'fulfilled';
  const pass = !failure && closed && (phase === 'setup' || (result?.state === 'completed' && !result.stopIssued));
  const output = {
    phase,
    root: pins.root,
    build: checked.build,
    head,
    scope,
    result: result ?? null,
    failure,
    state: pass ? (phase === 'setup' ? 'PASS' : 'OBSERVED') : 'STOP',
    exit,
    at: new Date().toISOString(),
  };
  if (phase === 'turn' && closed) {
    try {
      output.agentEvidence = agentEvidence(result);
    } catch {
      output.agentEvidence = { state: 'unavailable' };
      output.state = 'STOP';
    }
  }
  write(path.join(evidence, `${phase}-result.json`), output);
  return output;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (!args.length || (args.length === 1 && args[0] === '--check')) console.log(JSON.stringify(checkGlue(), null, 2));
  else {
    const phase = args[0]?.slice(2);
    assert.ok(
      args.length === 3 && ['--setup', '--turn'].includes(args[0]) && args[1] === '--root-go' && args[2] === phase,
      'Use only the separately approved exact --setup --root-go setup or --turn --root-go turn command',
    );
    try {
      const output = await executePhase(phase);
      console.log(JSON.stringify({ phase, state: output.state, exit: output.exit }));
      process.exitCode = output.state === 'STOP' ? 1 : 0;
    } catch {
      console.log(JSON.stringify({ phase, state: 'STOP_BEFORE_PHASE', exit: 'unverified', repeatAuthorized: false }));
      process.exitCode = 1;
    }
  }
}
