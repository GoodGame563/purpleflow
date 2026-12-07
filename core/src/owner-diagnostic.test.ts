import assert from 'node:assert/strict';
import test from 'node:test';
import { projectOwnerDiagnostic, ownerOsCode, type OwnerDiagnostic } from './owner-diagnostic.js';
import type * as OwnerModule from './windows-owner.js';
import type * as ProcModule from './proc.js';
import type * as TransportModule from './adapters/transport.js';
import fs from 'node:fs';
import vm from 'node:vm';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import ts from 'typescript';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { AdapterJournal, type AdapterJournalRecord } from './adapters/journal.js';
import { canonical } from './adapters/schema.js';
import { execFileSync } from 'node:child_process';
import type * as ChildProcessModule from 'node:child_process';
import { Orchestrator } from './orchestrator.js';
import type { CoreSettings } from './types.js';
import type { AdapterService, AdapterServicePorts } from './adapters/service.js';
import type { AdapterManifest } from './model/adapters.js';
import * as packages from './adapters/packages.js';
import * as schemas from './adapters/schema.js';
import * as manifests from './adapters/manifest.js';
import type { LocalOwnerPort } from './windows-receipts.js';

/** Execute actual owner/proc source with only the OS-spawn boundary replaced; no helper or adapter process is created. */
function modules(spawn: () => unknown) {
  const nativeRequire = createRequire(import.meta.url),
    cache = new Map<string, Record<string, unknown>>(),
    overrides = new Map<string, unknown>();
  const context = vm.createContext({
    Buffer,
    URL,
    TextDecoder,
    AbortController,
    setTimeout,
    clearTimeout,
    process: { platform: 'win32', env: { SystemRoot: 'C:\\Windows', PATH: 'C:\\Windows' }, pid: 999999 },
  });
  const load = (name: string): Record<string, unknown> => {
    if (cache.has(name)) return cache.get(name)!;
    const exports: Record<string, unknown> = {};
    cache.set(name, exports);
    const url = new URL(`./${name}.ts`, import.meta.url),
      source = fs.readFileSync(url, 'utf8').replaceAll('import.meta.url', JSON.stringify(url.href));
    const code = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    }).outputText;
    const require = (id: string): unknown => {
      if (overrides.has(`${name}:${id}`)) return overrides.get(`${name}:${id}`);
      if (overrides.has(id)) return overrides.get(id);
      if (id === './owner-diagnostic.js' || id === '../owner-diagnostic.js') return load('owner-diagnostic');
      if (id === './windows-owner.js') return load('windows-owner');
      if (id === './windows-receipts.js') return { ownerBinaryMatches: () => true };
      if (id === 'node:child_process') return { spawn };
      if (id === './trace.js') return { trace: () => {} };
      if (id === 'cross-spawn' || id === 'tree-kill')
        return () => {
          throw new Error('unexpected OS process path');
        };
      return nativeRequire(id);
    };
    (vm.runInContext(`(function(exports,require){${code}\n})`, context) as (exports: object, require: (id: string) => unknown) => void)(
      exports,
      require,
    );
    return exports;
  };
  return { load, context, overrides };
}
function fakeChild() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    killed: false,
    kill() {
      this.killed = true;
      this.stdout.end();
      this.stderr.end();
      return true;
    },
  });
  return child;
}
const options = {
  executable: 'C:\\synthetic\\node.exe',
  cwd: 'D:\\synthetic',
  argv: [],
  helperPath: 'D:\\synthetic\\owner.exe',
  env: {},
  timeoutMs: 100,
  maxBytes: 4096,
};

/** All paths and streams in this owned-handshake harness are virtual, including the receipt filesystem. */
function admissionFixture(mode: string, beforeSpawn?: () => unknown, output?: () => string) {
  const child = fakeChild();
  const controller = new AbortController();
  const events: { event: string; at: number }[] = [];
  const timerBudgets: number[] = [];
  let binaryCalls = 0,
    receiptCalls = 0,
    clockReads = 0,
    callbackCalls = 0,
    clock = 0,
    wallOffset = 0,
    starts = 0;
  const f = modules(() => {
    child.stdout.write(Buffer.from([4, 1, 0, 0, 0]));
    queueMicrotask(() => {
      clock = mode === 'late-ready' || mode === 'wall-back-ready' ? 5000 : 4800;
      if (mode === 'wall-back-ready') wallOffset = -60000;
      events.push({ event: 'ready', at: clock });
      child.stdout.write(Buffer.from([1]));
    });
    return child;
  });
  const receiptRoot = 'E:\\virtual-receipts',
    ref = { profileId: randomUUID(), attemptId: randomUUID(), ownerId: randomUUID() },
    receiptFile = path.win32.join(receiptRoot, ref.attemptId + '.json');
  f.context.setTimeout = (callback: () => void, delay: number) => {
    timerBudgets.push(delay);
    return setTimeout(callback, delay);
  };
  f.overrides.set('node:fs', {
    lstatSync(file: string) {
      if (file === receiptRoot) return { isDirectory: () => true, isSymbolicLink: () => false };
      if (file === receiptFile) {
        receiptCalls++;
        if ((mode === 'target-before' && receiptCalls === 2) || (mode === 'target-after' && receiptCalls === 3))
          return { isFile: () => true };
      } else if (!file.endsWith('\\.git')) throw new Error('unexpected filesystem access');
      throw Object.assign(new Error('virtual missing entry'), { code: 'ENOENT' });
    },
    realpathSync: { native: (file: string) => path.win32.resolve(file) },
  });
  f.overrides.set('./windows-receipts.js', {
    ownerBinaryMatches: () => {
      binaryCalls++;
      events.push({ event: `binary-${binaryCalls}`, at: clock });
      if (binaryCalls === 2 && mode === 'before-callback-deadline') clock = 9800;
      if (binaryCalls === 2 && mode === 'abort-before-callback') controller.abort();
      if (binaryCalls === 3 && mode === 'hash-deadline') clock = 9800;
      if (binaryCalls === 3 && mode === 'abort-final-hash') controller.abort();
      if (binaryCalls === 3 && mode === 'delayed-admission') clock = 6200;
      if (binaryCalls === 3 && mode === 'wall-back-hash') {
        clock = 9800;
        wallOffset = -60000;
      }
      return !((mode === 'binary-before' && binaryCalls === 2) || (mode === 'binary-after' && binaryCalls === 3));
    },
  });
  f.context.Date = class extends Date {
    static now() {
      clockReads++;
      return clock + wallOffset;
    }
  };
  f.overrides.set('node:perf_hooks', { performance: { now: () => clock } });
  const owned = {
    binary: { exe: 'D:\\synthetic\\owner.exe', sha256: 'a'.repeat(64) },
    target: { root: receiptRoot, ref },
    beforeSpawn: () => {
      callbackCalls++;
      events.push({ event: 'callback', at: clock });
      beforeSpawn?.();
      if (mode === 'callback-helper-mask') child.emit('error', Object.assign(new Error('private-error'), { code: 'EPERM' }));
      if (mode === 'callback' || mode === 'callback-helper-mask') throw new Error('private-path-token');
      if (mode === 'thenable') return Promise.resolve();
      if (mode === 'binding') owned.target.ref.ownerId = randomUUID();
      if (mode === 'cwd') input.cwd = 'D:\\changed';
      if (mode === 'admission-deadline') clock = 9800;
      if (mode === 'wall-back-callback') {
        clock = 9800;
        wallOffset = -60000;
      }
      if (mode === 'wall-forward') wallOffset = 60000;
      if (mode === 'abort-callback') controller.abort();
    },
  };
  const input = { ...options, owned, signal: controller.signal };
  if (mode === 'helper-error') {
    let reads = 0;
    Object.defineProperty(input, 'cwd', {
      get() {
        if (++reads === 1) return options.cwd;
        child.emit('error', Object.assign(new Error('private-error'), { code: 'EPERM' }));
        throw new Error('private-cwd');
      },
    });
  }
  let requestId = '';
  child.stdin.on('data', (frame: Buffer) => {
    if (frame[0] === 1) {
      starts++;
      events.push({ event: 'start', at: clock });
      assert.equal(binaryCalls, mode === 'unowned' ? 0 : 3, 'options, before-callback and after-callback hashes');
      const request = JSON.parse(frame.subarray(5).toString('utf8'));
      assert.equal(request.timeoutMs, input.timeoutMs, 'command timeout is unchanged');
      requestId = request.requestId;
    }
    if (frame[0] === 2) {
      if (output) {
        const stdout = Buffer.from(output());
        const header = Buffer.alloc(5);
        header[0] = 5;
        header.writeUInt32LE(stdout.length, 1);
        child.stdout.write(Buffer.concat([header, stdout]));
      }
      const payload = Buffer.from(JSON.stringify({ requestId, localStop: 'verified', code: 0, exitCode: 0 }));
      const header = Buffer.alloc(5);
      header[0] = 7;
      header.writeUInt32LE(payload.length, 1);
      child.stdout.end(Buffer.concat([header, payload]));
      queueMicrotask(() => child.emit('close', 0, null));
    }
  });
  return {
    owner: f.load('windows-owner') as unknown as typeof OwnerModule,
    modules: f,
    input,
    observed: () => ({ binaryCalls, receiptCalls, clockReads, callbackCalls, starts, events, timerBudgets }),
  };
}

test('admission reason is closed, failure-only and does not invoke hostile getters', () => {
  const value = { version: 1, phase: 'admission', startSent: false, failure: 'OWNER_UNAVAILABLE', reason: 'binary-before' };
  assert.deepEqual(projectOwnerDiagnostic(value), value);
  for (const reason of ['ready-deadline', 'admission-deadline'])
    assert.deepEqual(projectOwnerDiagnostic({ ...value, reason }), { ...value, reason });
  for (const invalid of [
    { ...value, reason: 'private-path' },
    { ...value, reason: 1 },
    { ...value, phase: 'options' },
    { ...value, phase: 'running', startSent: true },
    { ...value, failure: undefined },
    { ...value, private: 'token' },
  ])
    assert.equal(projectOwnerDiagnostic(invalid), undefined);
  let getterCalls = 0;
  assert.equal(
    projectOwnerDiagnostic({
      ...value,
      get reason() {
        getterCalls++;
        return 'binding';
      },
    }),
    undefined,
  );
  assert.equal(getterCalls, 0);
});

for (const mode of [
  'target-before',
  'binary-before',
  'callback',
  'thenable',
  'binding',
  'cwd',
  'target-after',
  'admission-deadline',
  'binary-after',
  'helper-error',
  'callback-helper-mask',
]) {
  test(`actual owner identifies failed admission guard ${mode} without START`, async () => {
    const f = admissionFixture(mode);
    await assert.rejects(f.owner.runWindowsOwned(f.input), (error: unknown) => {
      const failure = error as { code: string; ownerDiagnostic: OwnerDiagnostic };
      const expected = mode === 'thenable' || mode === 'callback-helper-mask' ? 'callback' : mode;
      assert.equal(failure.ownerDiagnostic.reason, expected);
      assert.equal(failure.ownerDiagnostic.phase, 'admission');
      assert.equal(failure.ownerDiagnostic.startSent, false);
      assert.equal(
        failure.code,
        mode === 'callback' || mode === 'thenable' ? 'OWNER_CALLBACK_FAILED' : mode === 'cwd' ? 'OWNER_BAD_OPTIONS' : 'OWNER_UNAVAILABLE',
      );
      assert.ok(!JSON.stringify(failure.ownerDiagnostic).includes('private'));
      return true;
    });
    const observed = f.observed();
    assert.equal(observed.starts, 0);
    assert.equal(observed.binaryCalls, mode === 'target-before' ? 1 : ['binary-after', 'admission-deadline'].includes(mode) ? 3 : 2);
    assert.equal(observed.callbackCalls, mode === 'target-before' || mode === 'binary-before' ? 0 : 1);
  });
}

test('passed admission guards retain the successful owner outcome without a reason', async () => {
  const f = admissionFixture('positive');
  const result = await f.owner.runWindowsOwned(f.input);
  assert.equal(result.code, 0);
  assert.equal(result.localStop, 'verified');
  assert.equal(result.ownerDiagnostic?.phase, 'terminal');
  assert.equal(result.ownerDiagnostic?.reason, undefined);
  assert.equal(result.ownerDiagnostic?.failure, undefined);
  assert.equal(f.observed().starts, 1);
});

test('timely complete READY gets a separate finite admission budget through the last hash', async () => {
  const f = admissionFixture('delayed-admission');
  const result = await f.owner.runWindowsOwned(f.input);
  assert.equal(result.localStop, 'verified');
  assert.equal(f.observed().starts, 1);
  assert.equal(f.observed().callbackCalls, 1);
  assert.equal(f.observed().timerBudgets[0], 15100, 'owned outer budget adds exactly one finite 5000ms interval');
  assert.deepEqual(
    f.observed().events.map(({ event }) => event),
    ['binary-1', 'ready', 'binary-2', 'callback', 'binary-3', 'start'],
  );
  assert.deepEqual(
    f.observed().events.filter(({ event }) => ['ready', 'start'].includes(event)),
    [
      { event: 'ready', at: 4800 },
      { event: 'start', at: 6200 },
    ],
  );
});

test('ordinary unowned helper retains its original outer budget', async () => {
  const f = admissionFixture('unowned');
  const result = await f.owner.runWindowsOwned({ ...f.input, owned: undefined });
  assert.equal(result.code, 0);
  assert.equal(f.observed().starts, 1);
  assert.equal(f.observed().callbackCalls, 0);
  assert.equal(f.observed().timerBudgets[0], 10100);
});

for (const mode of ['wall-back-ready', 'wall-back-callback', 'wall-back-hash', 'wall-forward']) {
  test(`finite elapsed budget is independent of system wall-clock jumps: ${mode}`, async () => {
    const f = admissionFixture(mode);
    if (mode === 'wall-forward') {
      assert.equal((await f.owner.runWindowsOwned(f.input)).localStop, 'verified');
      assert.equal(f.observed().starts, 1);
    } else {
      await assert.rejects(f.owner.runWindowsOwned(f.input), (error: unknown) => {
        const failure = error as { code: string; ownerDiagnostic: OwnerDiagnostic };
        assert.equal(failure.code, mode === 'wall-back-ready' ? 'OWNER_READY_TIMEOUT' : 'OWNER_UNAVAILABLE');
        assert.equal(failure.ownerDiagnostic.reason, mode === 'wall-back-ready' ? undefined : 'admission-deadline');
        return true;
      });
      assert.equal(f.observed().starts, 0);
      assert.equal(f.observed().callbackCalls, mode === 'wall-back-ready' ? 0 : 1);
    }
  });
}

test('public Core and real installed-package admission retain authority through delayed virtual READY', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-core-admission-'));
  const repo = path.join(root, 'repo'),
    dataDir = path.join(root, 'data'),
    directory = path.join(root, 'package');
  fs.mkdirSync(repo);
  fs.mkdirSync(directory);
  const gitconfig = path.join(root, 'gitconfig');
  fs.writeFileSync(gitconfig, '[user]\nname = Admission fixture\nemail = admission@example.invalid\n');
  const env = { ...process.env, GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env, windowsHide: true, encoding: 'utf8' }).trim();
  git('init', '-q');
  fs.writeFileSync(path.join(repo, 'README.md'), 'Synthetic admission control');
  git('add', '.');
  git('commit', '-qm', 'fixture');
  const schema = { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false };
  const manifest: AdapterManifest = {
    protocol: 1,
    id: 'admission-control',
    version: '1.0.0',
    title: 'Admission control',
    runtime: 'node',
    entry: 'index.cjs',
    files: ['index.cjs'],
    args: [],
    dependencies: [],
    secretNames: [],
    config: { type: 'object', properties: {}, required: [], additionalProperties: false },
    operations: [
      {
        id: 'read',
        title: 'Read',
        access: 'read',
        capability: 'generic.read',
        input: schema as never,
        output: schema as never,
        secrets: { preflight: [], execute: [], status: [] },
        timeoutMs: 1000,
        retry: { intervalMs: 1000, limit: 0 },
        status: false,
        events: [],
        idempotency: 'none',
        cancelOperation: null,
        artifacts: [],
      },
    ],
  };
  fs.writeFileSync(path.join(directory, 'adapter.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(directory, 'index.cjs'), 'throw new Error("must never execute fixture entry");');
  const core = new Orchestrator({
    dataDir,
    env,
    promptsDir: path.resolve('core/prompts'),
    getSettings: () => ({ toolPaths: { git: 'git' } }) as CoreSettings,
    background: {
      profileId: randomUUID(),
      ownerBinary: { exe: process.execPath, sha256: createHash('sha256').update(fs.readFileSync(process.execPath)).digest('hex') },
    },
    runners: {
      codex: async () => {
        throw new Error('model forbidden');
      },
    },
  });
  t.after(async () => {
    await core.closeBackground();
    core.kernel.closeMemoryServices();
    assert.equal(path.resolve(path.dirname(root)), path.resolve(os.tmpdir()));
    fs.rmSync(root, { recursive: true, force: true });
  });
  await core.attachProject(repo);
  const preview = await core.inspectProgramAdapter(repo, directory, process.execPath);
  const registered = await core.registerProgramAdapter(repo, {
    directory,
    runtimePath: process.execPath,
    digest: preview.digest,
    trust: true,
    destination: 'synthetic',
    accountId: 'synthetic-owner',
    config: {},
    modes: { read: 'automatic' },
  });
  // Only the existing transport port is injected. Real Core, registry, policy, journal,
  // package hashes, Git membership and final authorizeSpawn execute unchanged.
  const facade = (core as unknown as { programAdapters: { operations: AdapterService } }).programAdapters;
  const localOwner = (facade as unknown as { ports: { owner: LocalOwnerPort } }).ports.owner;
  const ports = (facade.operations as unknown as { ports: AdapterServicePorts }).ports;
  const observations: { method: string; starts: number; callbacks: number; readyAt?: number; startAt?: number; callbackWallMs: number }[] =
    [];
  let revoke = false,
    revoked: Promise<unknown> | undefined;
  const invoke: NonNullable<AdapterServicePorts['invoke']> = async (
    installed,
    request,
    group,
    events,
    admission,
    owner,
    owned,
    prepared,
  ) => {
    const reply = () =>
      JSON.stringify({
        protocol: 1,
        method: request.method,
        key: request.key,
        operation: request.operation,
        ...(request.method === 'preflight'
          ? { state: 'ready', checked: ['runtime', 'config', 'connection'] }
          : { state: 'succeeded', output: { text: 'synthetic' }, artifacts: {} }),
      });
    const f = admissionFixture('delayed-admission', undefined, reply);
    const realOwner = f.owner.runWindowsOwned;
    const observeAdmission = f.input.owned.beforeSpawn;
    let callbackWallMs = 0;
    f.owner.runWindowsOwned = (input) => {
      f.input.timeoutMs = input.timeoutMs;
      return realOwner({
        ...f.input,
        input: input.input,
        onHelper: input.onHelper,
        onStdout: input.onStdout,
        onStderr: input.onStderr,
        owned: {
          ...f.input.owned,
          beforeSpawn: () => {
            observeAdmission();
            const started = performance.now();
            try {
              if (revoke && request.method === 'execute')
                revoked = core.revokeProgramAdapter(repo, registered.record.connectionId, registered.record.epoch);
              return input.owned!.beforeSpawn();
            } finally {
              callbackWallMs = performance.now() - started;
            }
          },
        },
      });
    };
    const nativeRequire = createRequire(import.meta.url);
    f.modules.overrides.set('proc:node:fs', nativeRequire('node:fs'));
    f.modules.overrides.set('adapters/transport:node:fs', nativeRequire('node:fs'));
    f.modules.overrides.set('../proc.js', f.modules.load('proc'));
    f.modules.overrides.set('./packages.js', packages);
    f.modules.overrides.set('./schema.js', schemas);
    f.modules.overrides.set('./manifest.js', manifests);
    const transport = f.modules.load('adapters/transport') as unknown as typeof TransportModule;
    try {
      return await transport.invoke(installed, request, group, events, admission, owner ?? localOwner, owned, prepared);
    } finally {
      const observed = f.observed();
      observations.push({
        method: request.method,
        starts: observed.starts,
        callbacks: observed.callbackCalls,
        readyAt: observed.events.find((e) => e.event === 'ready')?.at,
        startAt: observed.events.find((e) => e.event === 'start')?.at,
        callbackWallMs,
      });
    }
  };
  ports.invoke = invoke;
  ports.invokeVerified = invoke;
  const cached = facade.operations as unknown as { runTransport: typeof invoke };
  cached.runTransport = invoke;
  assert.equal(cached.runTransport, invoke, 'read dispatch must use the injected transport, not its constructor capture');
  assert.equal(ports.invoke, invoke);
  assert.equal(ports.invokeVerified, invoke);
  const childProcess = createRequire(import.meta.url)('node:child_process') as typeof ChildProcessModule;
  const stockSpawn = childProcess.spawn;
  let stockSpawnAttempts = 0;
  childProcess.spawn = () => {
    stockSpawnAttempts++;
    throw new Error('stock process attempt forbidden in injected admission control');
  };
  syncBuiltinESMExports();
  t.after(() => {
    childProcess.spawn = stockSpawn;
    syncBuiltinESMExports();
  });
  const binding = {
    connectionId: registered.record.connectionId,
    revision: registered.record.revision,
    operation: 'read',
    input: { text: 'synthetic' },
  };
  const result = await core.submitProgramAdapter(repo, { ...binding, intent: 'delayed-positive' });
  assert.equal(result.state, 'succeeded', JSON.stringify({ result, observations }));
  assert.deepEqual(result.output, { text: 'synthetic' });
  revoke = true;
  const denied = await core.submitProgramAdapter(repo, { ...binding, intent: 'revoked-before-start' });
  await revoked;
  assert.notEqual(denied.state, 'succeeded');
  assert.deepEqual(
    observations.map((o) => [o.method, o.callbacks, o.starts]),
    [
      ['preflight', 1, 1],
      ['execute', 1, 1],
      ['preflight', 1, 1],
      ['execute', 1, 0],
    ],
  );
  for (const observed of observations.filter((o) => o.starts)) assert.equal(observed.startAt! - observed.readyAt!, 1400);
  assert.equal(stockSpawnAttempts, 0);
  t.diagnostic(JSON.stringify({ kind: 'virtual-owner-clock-real-core-admission', stockSpawnAttempts, observations }));
});

for (const mode of [
  'late-ready',
  'before-callback-deadline',
  'hash-deadline',
  'abort-before-callback',
  'abort-callback',
  'abort-final-hash',
]) {
  test(`absolute handshake/admission and abort boundary: ${mode}`, async () => {
    const f = admissionFixture(mode);
    await assert.rejects(f.owner.runWindowsOwned(f.input), (error: unknown) => {
      const failure = error as { code: string; ownerDiagnostic: OwnerDiagnostic };
      assert.equal(
        failure.code,
        mode.startsWith('abort-') ? 'OWNER_ABORTED' : mode === 'late-ready' ? 'OWNER_READY_TIMEOUT' : 'OWNER_UNAVAILABLE',
      );
      assert.equal(failure.ownerDiagnostic.reason, mode.endsWith('deadline') ? 'admission-deadline' : undefined);
      return true;
    });
    assert.equal(f.observed().starts, 0);
    assert.equal(f.observed().callbackCalls, ['late-ready', 'before-callback-deadline', 'abort-before-callback'].includes(mode) ? 0 : 1);
  });
}

test('admission reason settles once in the existing journal and survives reopen without retroactive edits', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-reason-journal-'));
  let journal = new AdapterJournal(dir, true);
  t.after(() => {
    journal.close();
    assert.equal(path.resolve(path.dirname(dir)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(dir).startsWith('owner-reason-journal-'));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const key = randomUUID(),
    attemptId = randomUUID(),
    input = { text: 'synthetic' };
  const supplied: Omit<AdapterJournalRecord, 'version'> = {
    row: {
      key,
      seq: 1,
      state: 'dispatching',
      call: { connectionId: 'connection-1', revision: 'r1', operation: 'notify', input, intent: key },
      context: { project: 'p1', source: 'owner', principalId: 'owner' },
      artifactIds: [],
    },
    inputHash: createHash('sha256').update(canonical(input)).digest('hex'),
    config: {},
    digest: 'digest',
    policyEpoch: [],
    events: [],
    attempts: [{ id: attemptId, method: 'execute', startedAt: new Date().toISOString(), mayHaveSent: true }],
    activeAttemptId: attemptId,
    access: 'write',
    destination: 'synthetic',
    capability: 'generic.notify',
    packageId: 'synthetic',
    retry: { intervalMs: 1000, limit: 0, status: false, idempotency: 'none' },
  };
  const diagnostic = {
    version: 1,
    phase: 'admission',
    startSent: false,
    failure: 'OWNER_UNAVAILABLE',
    reason: 'admission-deadline',
  } as const;
  const forged = structuredClone(supplied);
  forged.attempts[0].ownerDiagnostic = diagnostic;
  assert.throws(() => journal.create(forged), { code: 'JOURNAL_CORRUPT' });
  journal.create(supplied);
  const settled = journal.get(key);
  delete settled.activeAttemptId;
  settled.row.state = 'unknown';
  Object.assign(settled.attempts[0], { endedAt: new Date().toISOString(), code: 'OWNER_UNAVAILABLE', ownerDiagnostic: diagnostic });
  journal.save(settled);
  for (const reason of ['binding', undefined, 'private-path']) {
    const changed = journal.get(key);
    Object.assign(changed.attempts[0].ownerDiagnostic!, { reason });
    assert.throws(() => journal.save(changed), { code: 'JOURNAL_CORRUPT' });
  }
  journal.close();
  journal = new AdapterJournal(dir, true);
  assert.deepEqual(journal.get(key).attempts[0].ownerDiagnostic, diagnostic);
  assert.equal(journal.get(key).row.state, 'unknown');
  assert.equal(journal.get(key).attempts[0].mayHaveSent, true);
  const legacy = structuredClone(supplied);
  legacy.row.key = randomUUID();
  legacy.row.call.intent = legacy.row.key;
  delete legacy.activeAttemptId;
  Object.assign(legacy.attempts[0], { endedAt: new Date().toISOString(), code: 'OWNER_UNAVAILABLE' });
  journal.create(legacy);
  const backfill = journal.get(legacy.row.key);
  backfill.attempts[0].ownerDiagnostic = diagnostic;
  assert.throws(() => journal.save(backfill), { code: 'JOURNAL_CORRUPT' });
  const appended = journal.get(key);
  appended.attempts.push({
    id: randomUUID(),
    method: 'status',
    startedAt: new Date().toISOString(),
    endedAt: new Date().toISOString(),
    code: 'OWNER_UNAVAILABLE',
    ownerDiagnostic: diagnostic,
  });
  assert.throws(() => journal.save(appended), { code: 'JOURNAL_CORRUPT' });
});

test('owner diagnostic is a closed copied observation and never retains raw error details', () => {
  const raw = { version: 1, phase: 'ready', startSent: false, osCode: 'ENOENT', failure: 'OWNER_UNAVAILABLE' };
  const projected = projectOwnerDiagnostic(raw);
  assert.deepEqual(projected, raw);
  assert.notEqual(projected, raw);
  assert.ok(Object.isFrozen(projected));
  raw.phase = 'running';
  assert.equal(projected?.phase, 'ready');
  for (const value of [
    { ...raw, path: 'D:/private' },
    { ...raw, phase: ['ready'] },
    { ...raw, osCode: 'secret-error' },
    { ...raw, startSent: 'false' },
    { ...raw, failure: 'OWNER_PRIVATE_MESSAGE' },
    { ...raw, version: 2 },
  ])
    assert.equal(projectOwnerDiagnostic(value), undefined);
  let getterCalls = 0;
  assert.equal(
    projectOwnerDiagnostic({
      ...raw,
      get osCode() {
        getterCalls++;
        return 'ENOENT';
      },
    }),
    undefined,
  );
  assert.equal(getterCalls, 0);
  assert.equal(ownerOsCode(Object.assign(new Error('private command/path/token'), { code: 'EACCES', path: 'D:/private' })), 'EACCES');
  assert.equal(ownerOsCode({ code: 'private-error-value' }), 'OTHER');
  assert.equal(
    ownerOsCode({
      get code() {
        getterCalls++;
        return 'EPERM';
      },
    }),
    'OTHER',
  );
  assert.equal(getterCalls, 0);
  assert.equal(ownerOsCode(new Error('raw unclassified error')), undefined);
  assert.equal(projectOwnerDiagnostic({ version: 1, phase: 'ready', startSent: true }), undefined);
  assert.equal(projectOwnerDiagnostic({ version: 1, phase: 'running', startSent: false }), undefined);
});

test('actual owner distinguishes options, helper spawn OS errors and pre-START READY failure without raw errors', async () => {
  let spawns = 0;
  const f = modules(() => {
    spawns++;
    throw Object.assign(new Error('synthetic-secret path argv'), { code: 'EACCES', path: 'D:/private' });
  });
  const owner = f.load('windows-owner') as unknown as typeof OwnerModule;
  await assert.rejects(owner.runWindowsOwned({ ...options, executable: 'relative' }), (error: unknown) => {
    assert.deepEqual(JSON.parse(JSON.stringify((error as { ownerDiagnostic: unknown }).ownerDiagnostic)), {
      version: 1,
      phase: 'options',
      startSent: false,
      failure: 'OWNER_BAD_OPTIONS',
    });
    return true;
  });
  assert.equal(spawns, 0);
  await assert.rejects(owner.runWindowsOwned(options), (error: unknown) => {
    const diagnostic = (error as { ownerDiagnostic: unknown }).ownerDiagnostic;
    assert.deepEqual(JSON.parse(JSON.stringify(diagnostic)), {
      version: 1,
      phase: 'helper-spawn',
      startSent: false,
      osCode: 'EACCES',
      failure: 'OWNER_UNAVAILABLE',
    });
    assert.ok(!JSON.stringify(diagnostic).includes('synthetic-secret'));
    return true;
  });
  assert.equal(spawns, 1);
  const readyFailure = modules(() => {
    const child = fakeChild();
    queueMicrotask(() => {
      child.emit('error', Object.assign(new Error('synthetic-secret'), { code: 'ENOENT' }));
      child.stdout.end();
      child.emit('close', 1, null);
    });
    return child;
  }).load('windows-owner') as unknown as typeof OwnerModule;
  await assert.rejects(readyFailure.runWindowsOwned(options), (error: unknown) => {
    const diagnostic = (error as { ownerDiagnostic: OwnerDiagnostic }).ownerDiagnostic;
    assert.equal(diagnostic.phase, 'ready');
    assert.equal(diagnostic.startSent, false);
    assert.equal(diagnostic.osCode, 'ENOENT');
    return true;
  });
});

test('actual owner records a post-START protocol failure conservatively without changing its stop or error code', async () => {
  let writes = 0;
  const owner = modules(() => {
    const child = fakeChild();
    child.stdout.write(Buffer.from([4, 1, 0, 0, 0, 1]));
    child.stdin.on('data', (frame: Buffer) => {
      writes++;
      if (frame[0] === 2) child.stdout.end(Buffer.from([255, 0, 0, 0, 0]));
    });
    return child;
  }).load('windows-owner') as unknown as typeof OwnerModule;
  await assert.rejects(owner.runWindowsOwned(options), (error: unknown) => {
    const failure = error as { code: string; ownerDiagnostic: OwnerDiagnostic };
    assert.equal(failure.code, 'OWNER_BAD_FRAME');
    assert.equal(failure.ownerDiagnostic.phase, 'running');
    assert.equal(failure.ownerDiagnostic.startSent, true);
    assert.equal(failure.ownerDiagnostic.failure, 'OWNER_OTHER');
    return true;
  });
  assert.equal(writes, 2);
});

test('a validated terminal owner result keeps its outcome and adds only a terminal observation', async () => {
  let requestId = '';
  const owner = modules(() => {
    const child = fakeChild();
    child.stdout.write(Buffer.from([4, 1, 0, 0, 0, 1]));
    child.stdin.on('data', (frame: Buffer) => {
      if (frame[0] === 1) requestId = JSON.parse(frame.subarray(5).toString('utf8')).requestId;
      if (frame[0] === 2) {
        const payload = Buffer.from(JSON.stringify({ requestId, localStop: 'verified', code: 0, exitCode: 0 }));
        const header = Buffer.alloc(5);
        header[0] = 7;
        header.writeUInt32LE(payload.length, 1);
        child.stdout.end(Buffer.concat([header, payload]));
        queueMicrotask(() => child.emit('close', 0, null));
      }
    });
    return child;
  }).load('windows-owner') as unknown as typeof OwnerModule;
  const result = await owner.runWindowsOwned(options);
  assert.equal(result.code, 0);
  assert.equal(result.localStop, 'verified');
  assert.equal(result.ownerDiagnostic?.phase, 'terminal');
  assert.equal(result.ownerDiagnostic?.startSent, true);
  assert.equal(result.ownerDiagnostic?.failure, undefined);
  assert.equal(result.ownerDiagnostic?.osCode, undefined);
});

test('a failed START write reports its attempted admission without claiming bytes were accepted or a stop verified', async () => {
  const owner = modules(() => {
    const child = fakeChild();
    child.stdout.write(Buffer.from([4, 1, 0, 0, 0, 1]));
    child.stdin.write = (() => {
      throw Object.assign(new Error('synthetic-secret pipe target'), { code: 'EPIPE' });
    }) as never;
    return child;
  }).load('windows-owner') as unknown as typeof OwnerModule;
  await assert.rejects(owner.runWindowsOwned(options), (error: unknown) => {
    const failure = error as { code: string; ownerDiagnostic: OwnerDiagnostic };
    assert.equal(failure.code, 'OWNER_FAILED');
    assert.equal(failure.ownerDiagnostic.phase, 'start');
    assert.equal(failure.ownerDiagnostic.startSent, true);
    assert.equal(failure.ownerDiagnostic.osCode, 'EPIPE');
    assert.ok(!JSON.stringify(failure).includes('synthetic-secret'));
    return true;
  });
});

test('a stream error after START retains only its allowlisted OS code', async () => {
  const owner = modules(() => {
    const child = fakeChild();
    child.stdout.write(Buffer.from([4, 1, 0, 0, 0, 1]));
    child.stdin.on('data', (frame: Buffer) => {
      if (frame[0] === 2) {
        child.stderr.emit('error', Object.assign(new Error('synthetic-secret pipe path'), { code: 'EPIPE' }));
        child.stdout.end();
      }
    });
    return child;
  }).load('windows-owner') as unknown as typeof OwnerModule;
  await assert.rejects(owner.runWindowsOwned(options), (error: unknown) => {
    const failure = error as { code: string; ownerDiagnostic: OwnerDiagnostic };
    assert.equal(failure.code, 'OWNER_STREAM_FAILED');
    assert.equal(failure.ownerDiagnostic.phase, 'running');
    assert.equal(failure.ownerDiagnostic.startSent, true);
    assert.equal(failure.ownerDiagnostic.osCode, 'EPIPE');
    assert.ok(!JSON.stringify(failure).includes('synthetic-secret'));
    return true;
  });
});

test('actual proc preserves a closed diagnostic and the existing unknown/unverified failure result', async () => {
  const f = modules(() => {
      throw new Error('no OS spawn allowed');
    }),
    owner = f.load('windows-owner');
  f.context.owner = owner;
  const proc = f.load('proc') as unknown as typeof ProcModule;
  for (const phase of ['ready', 'admission']) {
    const reason = phase === 'admission' ? 'binary-before' : undefined;
    const failure = vm.runInContext(
      `new owner.OwnedProcessError('OWNER_UNAVAILABLE',false,${JSON.stringify({ version: 1, phase, startSent: false, osCode: 'ENOENT', failure: 'OWNER_UNAVAILABLE', reason })})`,
      f.context,
    );
    owner.runWindowsOwned = async () => {
      throw failure;
    };
    const result = await proc.run('C:\\synthetic\\node.exe', [], {
      mode: 'adapter',
      owned: {} as never,
      cwd: 'D:\\synthetic',
      env: {},
      maxBytes: 4096,
    });
    assert.equal(result.spawnError, 'OWNER_UNAVAILABLE');
    assert.equal(result.localStop, 'unverified');
    assert.equal(result.code, null);
    assert.equal(result.ownerDiagnostic?.phase, phase);
    assert.equal(result.ownerDiagnostic?.startSent, false);
    assert.equal(result.ownerDiagnostic?.osCode, 'ENOENT');
    assert.equal(result.ownerDiagnostic?.reason, reason);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, '');
  }
});

test('actual transport retains the safe owner cause despite its existing unavailable code mapping', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-diagnostic-'));
  t.after(() => {
    assert.equal(path.resolve(path.dirname(dir)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(dir).startsWith('owner-diagnostic-'));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const f = modules(() => {
    throw new Error('no OS spawn allowed');
  });
  f.overrides.set('../proc.js', { run: async () => f.context.result });
  f.overrides.set('./packages.js', { verifyInstalledPackage: () => {} });
  f.overrides.set('./schema.js', { canonical: JSON.stringify, validate: () => null });
  f.overrides.set('./manifest.js', { parseUniqueJson: JSON.parse });
  const transport = f.load('adapters/transport') as unknown as typeof TransportModule;
  const preview = {
    dataDir: dir,
    installedPath: dir,
    manifest: {
      runtime: 'native',
      entry: 'fixture.exe',
      args: [],
      config: {},
      operations: [
        {
          id: 'read',
          access: 'read',
          capability: 'site.read',
          input: {},
          secrets: { execute: [] },
          timeoutMs: 1000,
        },
      ],
    },
  } as never;
  for (const { failure, phase, reason } of [
    { failure: 'OWNER_BAD_OPTIONS', phase: 'ready', reason: undefined },
    { failure: 'OWNER_UNAVAILABLE', phase: 'ready', reason: undefined },
    { failure: 'OWNER_BAD_OPTIONS', phase: 'admission', reason: 'cwd' },
    { failure: 'OWNER_UNAVAILABLE', phase: 'admission', reason: 'binary-before' },
  ]) {
    f.context.result = vm.runInContext(
      `({code:null,signal:null,stdout:'',stderr:'',timedOut:false,killed:false,durationMs:1,
      spawnError:${JSON.stringify(failure)},localStop:'unverified',ownerDiagnostic:${JSON.stringify({ version: 1, phase, startSent: false, osCode: 'ENOENT', failure, reason })}})`,
      f.context,
    );
    await assert.rejects(
      transport.invoke(
        preview,
        {
          protocol: 1,
          method: 'execute',
          key: 'synthetic',
          operation: 'read',
          connectionId: '4f44fbc2-f6c4-48b5-a605-bda2a89a4403',
          destination: 'synthetic',
          input: {},
          config: {},
          secrets: {},
        },
        'synthetic',
        () => {},
        () => {},
        { prepare: () => ({ binary: {}, target: { ref: {} } }), lookup: () => 'unverified' } as never,
      ),
      (error: unknown) => {
        const cause = error as { code: string; localStop: string; ownerDiagnostic: OwnerDiagnostic };
        assert.equal(cause.code, 'OWNER_UNAVAILABLE');
        assert.equal(cause.ownerDiagnostic.failure, failure);
        assert.equal(cause.ownerDiagnostic.phase, phase);
        assert.equal(cause.ownerDiagnostic.osCode, 'ENOENT');
        assert.equal(cause.ownerDiagnostic.reason, reason);
        return true;
      },
    );
  }
});
