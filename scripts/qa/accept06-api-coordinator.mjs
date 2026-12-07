// Prep: --preflight only. --run needs Root review/GO on fresh qualified build pins.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fork } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const tools = {
  node: 'C:\\Users\\radio\\.codex\\tools\\node-v22.23.5-win-x64\\node.exe',
  runtimePath: 'C:/Users/radio/.codex/tools/node-v22.23.5-win-x64/node.exe',
  nodeHash: '247e9693d316da9857e44990e5e11709f596f18112251b8026ec6eed80bdf38a',
  git: 'C:/Program Files/Git/cmd/git.exe',
  gitHash: '055d45062709673dae69f5de1e46b8279aa77a5807c07171d70aa54f9c8cb0d3',
  owner: 'D:/CodexWorktrees/accept04-astra-gate-c0921d1/app/native-bin/win32-x64/ProcessOwner.exe',
  ownerHash: 'ae767ba57d330cb74179dc4d74debbdb44ade824da753d4bdda0c7bc23b6d114',
  package: 'D:/CodexAcceptance/h6-recovery-ba43c6d/packages/recovery-control-v1.0.1',
  packageDigest: 'd89a2f1137eca794dbeb920b34127045f9acac975b1247c79707aa29655610a6',
};
const endpointParent = 'D:/CodexAcceptance/h6-recovery-ba43c6d/endpoints';
const worker = fileURLToPath(new URL('./accept06-api-worker.mjs', import.meta.url));
export const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
export const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const pin = (file, expected) => assert.equal(hash(fs.readFileSync(file)), expected, 'PIN_MISMATCH');
const canonical = (v) =>
  v === null || typeof v !== 'object'
    ? JSON.stringify(v)
    : Array.isArray(v)
      ? '[' + v.map(canonical).join(',') + ']'
      : '{' +
        Object.keys(v)
          .sort()
          .map((key) => JSON.stringify(key) + ':' + canonical(v[key]))
          .join(',') +
        '}';
const save = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
const append = (file, value) => fs.appendFileSync(file, JSON.stringify(value) + '\n');
const lines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean) : []);
const uuid = (value) => assert.match(value, /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
function physical(directory) {
  assert.ok(fs.lstatSync(directory).isDirectory() && !fs.lstatSync(directory).isSymbolicLink());
  assert.equal(fs.realpathSync.native(directory).toLowerCase(), path.resolve(directory).toLowerCase());
}
export function paths(root) {
  assert.match(root.replaceAll('\\', '/'), /^D:\/CodexAcceptance\/h6-api-[0-9a-f-]{36}$/);
  physical(root);
  return {
    profile: path.join(root, 'profile'),
    data: path.join(root, 'profile/data'),
    home: path.join(root, 'home'),
    project: path.join(root, 'project'),
    prompts: path.join(root, 'prompts'),
    evidence: path.join(root, 'evidence'),
  };
}
export function environment(root) {
  return {
    SystemRoot: 'C:\\Windows',
    WINDIR: 'C:\\Windows',
    COMSPEC: 'C:\\Windows\\System32\\cmd.exe',
    PATH: `${path.dirname(tools.node)};${path.dirname(tools.git)};C:\\Windows\\System32`,
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    HOME: path.join(root, 'home'),
    USERPROFILE: path.join(root, 'home'),
    APPDATA: path.join(root, 'home'),
    LOCALAPPDATA: path.join(root, 'home'),
    TEMP: path.join(root, 'temp'),
    TMP: path.join(root, 'temp'),
    GIT_CONFIG_GLOBAL: path.join(root, 'empty.gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_AUTHOR_NAME: 'Harness synthetic QA',
    GIT_AUTHOR_EMAIL: 'harness-qa@harness.invalid',
    GIT_COMMITTER_NAME: 'Harness synthetic QA',
    GIT_COMMITTER_EMAIL: 'harness-qa@harness.invalid',
    PURPLEFLOW_MUTE: '1',
    PURPLEFLOW_CHAT_BROWSER: 'off',
  };
}
export function checkedPins(file) {
  assert.equal(process.platform, 'win32');
  assert.deepEqual(process.execArgv, []);
  assert.equal(path.resolve(process.execPath).toLowerCase(), path.resolve(tools.node).toLowerCase());
  const p = read(file);
  assert.equal(p.version, 1);
  assert.match(p.revision, /^[a-f0-9]{40}$/);
  assert.ok(p.product.startsWith('D:/CodexAcceptance/'));
  physical(p.product);
  pin(tools.node, tools.nodeHash);
  pin(tools.git, tools.gitHash);
  pin(tools.owner, tools.ownerHash);
  pin(fileURLToPath(import.meta.url), p.coordinatorSha256);
  pin(worker, p.workerSha256);
  pin(path.join(p.product, '../evidence/artifacts.json'), p.artifactsSha256);
  pin(path.join(p.product, '../evidence/handoff-freeze.json'), p.sealSha256);
  const artifacts = read(path.join(p.product, '../evidence/artifacts.json'));
  assert.equal(artifacts.sourceCommit, p.revision);
  const compiled = artifacts.files.filter((entry) => entry.relative.startsWith('core/dist/'));
  assert.ok(compiled.length > 100);
  for (const entry of compiled) pin(path.join(p.product, entry.relative), entry.sha256);
  for (const [name, expected] of [
    ['adapter.json', '18e01bf9c4a95a9845bea431b28e937f75301399e388bd3c96327f6b583b7fa8'],
    ['adapter.cjs', 'e14ba709de24f487827e19af8904551bf919cd9a896358105cd252da3488b0c9'],
    ['endpoint.cjs', '3d48f1502e9dae55202a8c886c26cf6f2588c970c571bcbe8f8d6caf8fa79ae5'],
  ])
    pin(path.join(tools.package, name), expected);
  return p;
}

export function closeOwnedActor(owned, request, timeoutMs = 75000) {
  if (owned.closePromise) return owned.closePromise;
  owned.closing = true;
  owned.closePromise = (async () => {
    let exit;
    const exited = owned.exited.then((value) => {
      exit = value;
      return value;
    });
    const bounded = async (promise, ms) => {
      let timer;
      try {
        return await Promise.race([
          promise,
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('CLOSE_TIMEOUT')), ms);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    };
    try {
      await bounded(request(), timeoutMs);
      const observed = await bounded(exited, Math.min(timeoutMs, 5000));
      assert.equal(observed.code, 0);
      assert.equal(observed.signal, null);
      return { exited: true, graceful: true, exit: observed };
    } catch {
      if (!exit)
        try {
          owned.child.kill('SIGKILL');
        } catch {
          /* Still require an observed exit below. */
        }
      try {
        return { exited: true, graceful: false, exit: await bounded(exited, Math.min(timeoutMs, 5000)) };
      } catch {
        return { exited: false, graceful: false };
      }
    }
  })();
  return owned.closePromise;
}
export function assertRevokedConnection(connection, expected) {
  assert.equal(connection.record.connectionId, expected.connectionId);
  assert.equal(connection.record.revision, expected.revision);
  assert.equal(connection.record.revoked, true);
  assert.equal(connection.record.trusted, false);
}
export function assertRevokedOutcome(connection, row, expected) {
  assertRevokedConnection(connection, expected);
  assert.equal(row.call.connectionId, expected.connectionId);
  assert.equal(row.call.revision, expected.revision);
  assert.equal(row.call.operation, 'reply');
  assert.equal(row.state, 'unknown');
  assert.equal(row.code, 'STATUS_ADAPTER_ACCESS');
}
export function assertEndpointSnapshot(snapshot, cases, readinessKey, final = false) {
  const known = new Map(cases.map((item) => [item.key, item]));
  assert.equal(known.size, cases.length);
  const count = (values, key) => values.filter((value) => value === key).length;
  for (const [field, budget] of [
    ['execute', 'execute'],
    ['effects', 'execute'],
    ['started', 'execute'],
    ['status', 'status'],
  ]) {
    assert.ok(
      snapshot[field].every((key) => known.has(key)),
      'UNKNOWN_ENDPOINT_KEY',
    );
    for (const item of cases)
      assert.ok(
        final ? count(snapshot[field], item.key) === item[budget] : count(snapshot[field], item.key) <= item[budget],
        'ENDPOINT_BUDGET',
      );
  }
  for (const call of snapshot.calls) {
    assert.ok(['preflight', 'execute', 'status'].includes(call.method));
    assert.ok(known.has(call.key) || (call.method === 'preflight' && call.key === readinessKey), 'UNKNOWN_CALL_KEY');
  }
  for (const item of cases)
    for (const method of ['execute', 'status']) {
      const n = snapshot.calls.filter((call) => call.key === item.key && call.method === method).length;
      assert.ok(final ? n === item[method] : n <= item[method], 'CALL_BUDGET');
    }
  assert.ok(snapshot.acks.every((ack) => known.has(ack.key) && known.get(ack.key).execute === 1 && ack.accepted === true));
  if (final)
    assert.deepEqual(
      snapshot.acks.map((ack) => ack.key).sort(),
      cases
        .filter((item) => item.execute)
        .map((item) => item.key)
        .sort(),
    );
}
export const assertEndpointUnchanged = (before, after) => assert.deepEqual(after, before, 'LATE_ENDPOINT_ACTIVITY');

async function main() {
  const [mode, pinsFile] = process.argv.slice(2);
  assert.ok(['--preflight', '--run'].includes(mode));
  assert.ok(path.isAbsolute(pinsFile));
  const pins = checkedPins(pinsFile);
  if (mode === '--preflight') {
    console.log(
      JSON.stringify({
        state: 'preflight-pass',
        revision: pins.revision,
        core: 0,
        native: 0,
        endpoint: 0,
        profile: 0,
        contractOnly: pins.revision === '9c901f53bbcbb080095576240df498b7a56cb39f',
      }),
    );
    return;
  }
  assert.notEqual(pins.revision, '9c901f53bbcbb080095576240df498b7a56cb39f', '9c is contract-only; use Root qualified hidden-flag build');
  const id = randomUUID(),
    root = `D:/CodexAcceptance/h6-api-${id}`,
    endpoint = path.join(endpointParent, `api-${id}`);
  fs.mkdirSync(root);
  const p = paths(root);
  physical(endpointParent);
  fs.mkdirSync(endpoint);
  for (const dir of [p.profile, p.data, p.home, p.prompts, p.evidence, path.join(root, 'temp')]) fs.mkdirSync(dir);
  const profileId = randomUUID();
  fs.writeFileSync(path.join(p.profile, 'background-profile-id'), profileId + '\n', { flag: 'wx' });
  fs.writeFileSync(path.join(root, 'empty.gitconfig'), '', { flag: 'wx' });
  save(path.join(p.profile, 'settings.json'), {
    notify: false,
    sound: false,
    userConfig: false,
    onboarded: true,
    toolPaths: Object.fromEntries(
      ['claude', 'codex', 'opencode', 'agy', 'openspec'].map((name) => [name, path.join(p.home, 'not-configured-agent.exe')]),
    ),
    enabledAgents: ['agy'],
    proxy: { enabled: false, baseUrl: '', codexBaseUrl: '', apiKeyEnc: '' },
    authPrompted: true,
  });
  save(path.join(root, 'manifest.json'), {
    version: 1,
    root,
    profileRoot: p.profile,
    dataDir: p.data,
    buildRoot: pins.product,
    repo: p.project,
    endpoint,
    profileId,
    pins,
    tools,
    gui: false,
    budgets: { executes: 5, statuses: 3 },
  });
  let actor,
    requestId = 0,
    sequence = 0,
    failure = null,
    project,
    readinessKey,
    beforeClose;
  const states = {},
    processes = [],
    pending = new Map(),
    lastRows = new Map();
  const approved = new Set();
  const statusCases = new Set(['dropped', 'unavailable', 'revoked']);
  const caseBudgets = () =>
    Object.entries(states)
      .filter(([, key]) => typeof key === 'string')
      .map(([label, key]) => ({ key, execute: approved.has(key) ? 1 : 0, status: approved.has(key) && statusCases.has(label) ? 1 : 0 }));
  const endpointSnapshot = () => ({
    calls: lines(path.join(endpoint, 'calls.jsonl')).map(JSON.parse),
    execute: lines(path.join(endpoint, 'execute.log')),
    effects: lines(path.join(endpoint, 'effects.log')),
    started: lines(path.join(endpoint, 'started.log')),
    status: lines(path.join(endpoint, 'status.log')),
    acks: fs
      .readdirSync(endpoint)
      .filter((file) => /^[a-f0-9-]{36}\.json$/.test(file))
      .sort()
      .map((file) => read(path.join(endpoint, file))),
  });
  const record = (value) => append(path.join(p.evidence, 'api.jsonl'), { utc: new Date().toISOString(), ...value });
  function rpc(method, args = {}) {
    if (!actor?.child.connected || actor.child.exitCode !== null || actor.child.signalCode !== null)
      return Promise.reject(new Error('ACTOR_UNAVAILABLE'));
    const id = ++requestId;
    record({ id, method, args });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('ACTOR_TIMEOUT'));
      }, 75000);
      pending.set(id, { resolve, reject, timer });
      actor.child.send({ id, method, args });
    });
  }
  async function boot() {
    const serial = ++sequence,
      child = fork(worker, [pinsFile, root], {
        execPath: tools.node,
        execArgv: [],
        env: environment(root),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
    child.stdout.pipe(fs.createWriteStream(path.join(p.evidence, `actor-${serial}.stdout`), { flags: 'wx' }));
    child.stderr.pipe(fs.createWriteStream(path.join(p.evidence, `actor-${serial}.stderr`), { flags: 'wx' }));
    actor = { child, serial, closing: false };
    const identity = { serial, pid: child.pid, spawnedAt: new Date().toISOString() };
    processes.push(identity);
    const exited = new Promise((resolve) =>
      child.once('exit', (code, signal) => {
        identity.exit = { code, signal, utc: new Date().toISOString() };
        for (const item of pending.values()) {
          clearTimeout(item.timer);
          item.reject(new Error('ACTOR_EXIT'));
        }
        pending.clear();
        resolve(identity.exit);
      }),
    );
    actor.exited = exited;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('ACTOR_BOOT_TIMEOUT')), 20000);
      child.once('exit', () => {
        clearTimeout(timer);
        reject(new Error('ACTOR_BOOT_EXIT'));
      });
      child.once('error', () => {
        clearTimeout(timer);
        identity.error = 'ACTOR_PROCESS_ERROR';
        reject(new Error('ACTOR_PROCESS_ERROR'));
      });
      child.on('message', (message) => {
        if (message.ready) {
          clearTimeout(timer);
          identity.ready = message;
          if (message.agentCalls !== 0) reject(new Error('AGENT_CALL'));
          else resolve();
          return;
        }
        const item = pending.get(message.id);
        if (!item) return;
        clearTimeout(item.timer);
        pending.delete(message.id);
        record({ id: message.id, response: message });
        if (message.ok && message.agentCalls === 0) item.resolve(message.value);
        else item.reject(new Error(message.code ?? 'AGENT_CALL'));
      });
    });
  }
  async function close() {
    if (!actor) return;
    const owned = actor;
    const outcome = await closeOwnedActor(owned, () => rpc('close'));
    processes.find((item) => item.serial === owned.serial).close = outcome;
    if (outcome.exited) actor = null;
    if (!outcome.graceful) throw new Error('CLOSE_UNVERIFIED');
  }
  async function restart() {
    await close();
    await boot();
  }
  async function row(key) {
    const result = (await rpc('rows')).find((item) => item.key === key);
    assert.ok(result);
    lastRows.set(key, result);
    return result;
  }
  async function waitFor(work, predicate) {
    const end = Date.now() + 20000;
    while (Date.now() < end) {
      const value = await work();
      if (predicate(value)) return value;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error('CONTROL_TIMEOUT');
  }
  function counters(key) {
    uuid(key);
    const calls = lines(path.join(endpoint, 'calls.jsonl'))
      .map(JSON.parse)
      .filter((call) => call.key === key);
    return {
      execute: lines(path.join(endpoint, 'execute.log')).filter((item) => item === key).length,
      effect: lines(path.join(endpoint, 'effects.log')).filter((item) => item === key).length,
      started: lines(path.join(endpoint, 'started.log')).filter((item) => item === key).length,
      status: lines(path.join(endpoint, 'status.log')).filter((item) => item === key).length,
      preflight: calls.filter((call) => call.method === 'preflight').length,
      calls,
      ack: fs.existsSync(path.join(endpoint, key + '.json')) ? read(path.join(endpoint, key + '.json')) : null,
    };
  }
  function evidence(publicRow) {
    uuid(publicRow.key);
    const journal = read(path.join(p.data, 'adapters/operations', publicRow.key + '.json'));
    assert.equal(journal.row.key, publicRow.key);
    assert.deepEqual(journal.row.call, publicRow.call);
    assert.equal(journal.row.context.project, project.projectId);
    assert.equal(publicRow.context.project, project.projectId);
    assert.equal(journal.inputHash, hash(canonical(publicRow.call.input)));
    const attempts = journal.attempts.map((attempt) => {
      const ref = attempt.nativeWriteRef;
      let stop = null;
      if (ref) {
        assert.deepEqual(Object.keys(ref).sort(), ['attemptId', 'ownerId', 'profileId']);
        assert.equal(ref.profileId, profileId);
        uuid(ref.attemptId);
        uuid(ref.ownerId);
        const file = path.join(p.data, 'adapters/local-stops', ref.attemptId + '.json');
        if (fs.existsSync(file)) {
          assert.ok(!fs.lstatSync(file).isSymbolicLink());
          const receipt = read(file);
          assert.deepEqual(receipt, { ...ref, version: 1, localStop: 'verified' });
          const temporary = fs
            .readdirSync(path.dirname(file))
            .some((name) => name.startsWith(`.${ref.attemptId}.`) && name.endsWith('.tmp'));
          stop = { verified: !temporary, sha256: hash(fs.readFileSync(file)) };
        }
      }
      return {
        id: attempt.id ?? null,
        method: attempt.method,
        startedAt: attempt.startedAt,
        endedAt: attempt.endedAt ?? null,
        code: attempt.code ?? null,
        result: attempt.result ?? null,
        nativeWriteRef: ref ?? null,
        ownerDiagnostic: attempt.ownerDiagnostic ?? null,
        sendOrdinal: attempt.sendOrdinal ?? null,
        stop,
      };
    });
    return { row: publicRow, counters: counters(publicRow.key), inputHash: journal.inputHash, attempts };
  }
  async function checkpoint(label, key, expected, state) {
    const current = await row(key);
    const proof = evidence(current);
    save(path.join(p.evidence, label + '.json'), proof);
    assert.equal(current.state, state);
    for (const [name, count] of Object.entries(expected)) assert.equal(proof.counters[name], count, `${label}:${name}`);
    assert.equal(proof.attempts.filter((attempt) => attempt.method === 'execute').length, expected.execute);
    assert.equal(proof.attempts.filter((attempt) => attempt.method === 'status').length, expected.status);
    if (expected.effect === 1) assert.deepEqual(proof.counters.ack, { key, accepted: true });
    else if (expected.effect === 0) assert.equal(proof.counters.ack, null);
    return proof;
  }
  async function submit(label, behavior, operation = 'reply', connection = states.primary) {
    assertEndpointSnapshot(endpointSnapshot(), caseBudgets(), readinessKey);
    const value = await rpc('submit', {
      call: {
        connectionId: connection.record.connectionId,
        revision: connection.record.revision,
        operation,
        input: { text: `${id}:${label}`, behavior },
        intent: `${id}:${label}`,
      },
    });
    assert.equal(value.state, 'ask');
    states[label] = value.key;
    await checkpoint(label + '-ask', value.key, { execute: 0, effect: 0, started: 0, status: 0 }, 'ask');
    return value.key;
  }
  async function act(key, action) {
    assertEndpointSnapshot(endpointSnapshot(), caseBudgets(), readinessKey);
    const current = await row(key);
    if (action === 'approve') approved.add(key);
    return rpc('act', { key, seq: current.seq, action });
  }
  function events(proof) {
    assert.deepEqual(proof.row.events.map((event) => event.kind).sort(), ['accepted', 'sent', 'started']);
    assert.equal(new Set(proof.row.events.map((event) => event.id)).size, 3);
    assert.equal(proof.row.externalId, 'control-' + proof.row.key);
    assert.ok(proof.row.events.every((event) => event.externalId === proof.row.externalId));
  }
  try {
    await boot();
    project = await rpc('createProject');
    assert.equal(project.members[0].root, p.project);
    save(path.join(root, 'project.json'), project);
    const preview = await rpc('inspect');
    assert.equal(preview.digest, tools.packageDigest);
    states.primary = await rpc('register', { accountId: 'h6-test-owner' });
    states.revokedConnection = await rpc('register', { accountId: 'h6-revoked-owner' });
    const ready = await rpc('preflight', {
      binding: {
        connectionId: states.primary.record.connectionId,
        revision: states.primary.record.revision,
        operation: 'reply',
        input: { text: `${id}:local-readiness`, behavior: 'complete' },
      },
    });
    assert.equal(ready.state, 'ready');
    readinessKey = ready.key;
    save(path.join(p.evidence, 'public-preflight.json'), ready);
    const complete = await submit('complete', 'complete');
    await restart();
    const restoredAsk = await checkpoint('complete-after-restart', complete, { execute: 0, effect: 0, started: 0, status: 0 }, 'ask');
    assert.deepEqual(restoredAsk.row.call, read(path.join(p.evidence, 'complete-ask.json')).row.call);
    const restoredConnection = (await rpc('connections')).find((item) => item.record.connectionId === states.primary.record.connectionId);
    assert.equal(restoredConnection.record.revision, states.primary.record.revision);
    assert.ok(restoredConnection.record.rights.every((right) => right.mode === 'ask'));
    await act(complete, 'approve');
    events(await checkpoint('complete-done', complete, { execute: 1, effect: 1, started: 1, status: 0 }, 'succeeded'));
    const denied = await submit('denied', 'complete');
    await act(denied, 'deny');
    await checkpoint('denied-done', denied, { execute: 0, effect: 0, started: 0, status: 0 }, 'denied');
    await submit('visual-ask', 'complete');
    const dropped = await submit('dropped', 'hold-after-accepted');
    const inFlight = act(dropped, 'approve');
    void inFlight.catch(() => {});
    await waitFor(
      async () => ({ barriers: lines(path.join(endpoint, 'barriers.jsonl')).map(JSON.parse), proof: evidence(await row(dropped)) }),
      ({ barriers, proof }) =>
        barriers.some((b) => b.key === dropped && b.accepted && b.started && b.replyWritten === false) &&
        proof.counters.execute === 1 &&
        proof.counters.effect === 1 &&
        proof.counters.started === 1 &&
        proof.row.events?.length === 3,
    );
    const beforeKill = evidence(await row(dropped));
    events(beforeKill);
    save(path.join(p.evidence, 'crash-before.json'), beforeKill);
    const barrier = lines(path.join(endpoint, 'barriers.jsonl'))
      .map(JSON.parse)
      .find((item) => item.key === dropped);
    const executeCall = beforeKill.counters.calls.find((item) => item.method === 'execute');
    assert.equal(barrier.pid, executeCall.pid);
    assert.ok(Date.parse(barrier.at) >= Date.parse(executeCall.at));
    assert.equal(beforeKill.attempts.filter((a) => a.method === 'execute').length, 1);
    const activeExecute = beforeKill.attempts.find((a) => a.method === 'execute');
    assert.ok(activeExecute.nativeWriteRef);
    assert.equal(activeExecute.endedAt, null);
    assert.equal(activeExecute.stop, null);
    assert.equal(beforeKill.row.state, 'dispatching');
    processes.at(-1).crashRequestedAt = new Date().toISOString();
    assert.ok(actor.child.kill('SIGKILL'));
    await actor.exited;
    actor = null;
    await inFlight.catch(() => {});
    const stopped = await waitFor(
      async () => evidence(beforeKill.row),
      (proof) => proof.attempts.find((a) => a.method === 'execute').stop?.verified === true,
    );
    assert.equal(stopped.counters.status, 0);
    save(path.join(p.evidence, 'crash-stopped-before-reopen.json'), stopped);
    await boot();
    await waitFor(
      () => row(dropped),
      (value) => value.state === 'succeeded',
    );
    events(await checkpoint('crash-recovered', dropped, { execute: 1, effect: 1, started: 1, status: 1 }, 'succeeded'));
    const unavailable = await submit('unavailable', 'status-unavailable');
    await act(unavailable, 'approve');
    await restart();
    await waitFor(
      () => row(unavailable),
      (value) => value.state === 'unknown',
    );
    await checkpoint('unavailable-done', unavailable, { execute: 1, effect: 1, started: 1, status: 1 }, 'unknown');
    const noStatus = await submit('no-status', 'pending', 'reply-no-status');
    await act(noStatus, 'approve');
    await restart();
    await checkpoint('no-status-recovered', noStatus, { execute: 1, effect: 1, started: 1, status: 0 }, 'unknown');
    const revoked = await submit('revoked', 'pending', 'reply', states.revokedConnection);
    await act(revoked, 'approve');
    await restart();
    await waitFor(
      () => row(revoked),
      (value) =>
        counters(value.key).status === 1 && evidence(value).attempts.some((attempt) => attempt.method === 'status' && attempt.endedAt),
    );
    const connection = (await rpc('connections')).find((item) => item.record.connectionId === states.revokedConnection.record.connectionId);
    const revokedConnection = await rpc('revoke', { connectionId: connection.record.connectionId, epoch: connection.record.epoch });
    assertRevokedConnection(revokedConnection, connection.record);
    assert.ok(revokedConnection.record.epoch > connection.record.epoch);
    await restart();
    const finalRevoked = await checkpoint('revoked-recovered', revoked, { execute: 1, effect: 1, started: 1, status: 1 }, 'unknown');
    const persistedRevoked = (await rpc('connections')).find((item) => item.record.connectionId === connection.record.connectionId);
    assertRevokedOutcome(persistedRevoked, finalRevoked.row, connection.record);
    assert.equal(persistedRevoked.record.epoch, revokedConnection.record.epoch);
    for (const [label, expectedState, execute, status] of [
      ['complete', 'succeeded', 1, 0],
      ['denied', 'denied', 0, 0],
      ['visual-ask', 'ask', 0, 0],
      ['dropped', 'succeeded', 1, 1],
      ['unavailable', 'unknown', 1, 1],
      ['no-status', 'unknown', 1, 0],
      ['revoked', 'unknown', 1, 1],
    ]) {
      const proof = await checkpoint(
        label + '-final',
        states[label],
        { execute, effect: execute, started: execute, status },
        expectedState,
      );
      if (execute) {
        events(proof);
        assert.ok(proof.attempts.find((attempt) => attempt.method === 'execute').stop?.verified);
      }
    }
    save(path.join(p.evidence, 'public-rows.json'), await rpc('rows'));
    save(path.join(p.evidence, 'public-connections.json'), await rpc('connections'));
    beforeClose = endpointSnapshot();
    assertEndpointSnapshot(beforeClose, caseBudgets(), readinessKey, true);
  } catch (error) {
    failure = { code: error.code ?? error.message, name: error.name };
    try {
      if (actor && actor.child.exitCode === null && actor.child.signalCode === null)
        for (const value of await rpc('rows')) lastRows.set(value.key, value);
      save(path.join(p.evidence, 'failure-observations.json'), [...lastRows.values()].map(evidence));
    } catch {
      failure.observations = 'unavailable';
    }
  } finally {
    try {
      await close();
    } catch {
      failure ??= { code: 'CLOSE_UNVERIFIED' };
    }
    const finalEndpoint = endpointSnapshot();
    save(path.join(p.evidence, 'endpoint-observations.json'), finalEndpoint);
    if (!failure)
      try {
        assert.ok(processes.every((item) => item.exit));
        assertEndpointSnapshot(finalEndpoint, caseBudgets(), readinessKey, true);
        assertEndpointUnchanged(beforeClose, finalEndpoint);
      } catch {
        failure = { code: 'FINAL_ENDPOINT_CLOSURE_FAILED' };
      }
    save(path.join(p.evidence, 'result.json'), {
      state: failure ? 'STOP' : 'PASS',
      failure,
      root,
      profileId,
      endpoint,
      processes,
      states,
      gui: false,
      model: 0,
      network: 0,
      scope: 'Local synthetic public Core API + own private native process evidence only',
    });
    const rowsFile = path.join(p.evidence, 'public-rows.json'),
      connectionsFile = path.join(p.evidence, 'public-connections.json');
    const rows = fs.existsSync(rowsFile) ? read(rowsFile) : [];
    save(path.join(p.evidence, 'handoff.json'), {
      version: 1,
      state: failure ? 'STOP' : 'PASS',
      workerClosed: processes.every((item) => item.exit),
      root,
      profileRoot: p.profile,
      dataDir: p.data,
      profileId,
      buildRoot: pins.product,
      repo: p.project,
      project: project ?? null,
      pins,
      processes,
      gui: false,
      publicRows: fs.existsSync(rowsFile) ? { file: rowsFile, sha256: hash(fs.readFileSync(rowsFile)) } : null,
      publicConnections: fs.existsSync(connectionsFile) ? { file: connectionsFile, sha256: hash(fs.readFileSync(connectionsFile)) } : null,
      cases: Object.entries(states)
        .filter(([, key]) => typeof key === 'string')
        .map(([id, key]) => {
          const row = rows.find((row) => row.key === key);
          return {
            id,
            key,
            state: row?.state ?? null,
            code: row?.code ?? null,
            externalId: row?.externalId ?? null,
            operation: row?.call.operation ?? null,
            revision: row?.call.revision ?? null,
            events: row?.events ?? [],
            requiredText: [],
            forbiddenText: [],
          };
        }),
      actorChecks: {
        expectedExecute: 5,
        expectedStatus: 3,
        agentCalls: processes.reduce((sum, item) => sum + (item.ready?.agentCalls ?? 0), 0),
        countersVerified: !failure,
      },
    });
    console.log(JSON.stringify({ state: failure ? 'STOP' : 'PASS', root, failure }));
    if (failure) process.exitCode = 1;
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
