import assert from 'node:assert/strict';
import test from 'node:test';
import { projectOwnerDiagnostic, ownerOsCode, type OwnerDiagnostic } from './owner-diagnostic.js';
import type * as OwnerModule from './windows-owner.js';
import type * as ProcModule from './proc.js';
import type * as TransportModule from './adapters/transport.js';
import fs from 'node:fs';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import ts from 'typescript';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { AdapterJournal, type AdapterJournalRecord } from './adapters/journal.js';
import { canonical } from './adapters/schema.js';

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
function admissionFixture(mode: string) {
  const child = fakeChild();
  let binaryCalls = 0,
    receiptCalls = 0,
    clockReads = 0,
    callbackCalls = 0,
    clock = 0,
    starts = 0;
  const f = modules(() => {
    child.stdout.write(Buffer.from([4, 1, 0, 0, 0, 1]));
    return child;
  });
  const receiptRoot = 'E:\\virtual-receipts',
    ref = { profileId: randomUUID(), attemptId: randomUUID(), ownerId: randomUUID() },
    receiptFile = path.win32.join(receiptRoot, ref.attemptId + '.json');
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
      return !((mode === 'binary-before' && binaryCalls === 2) || (mode === 'binary-after' && binaryCalls === 3));
    },
  });
  f.context.Date = class extends Date {
    static now() {
      clockReads++;
      return clock;
    }
  };
  const owned = {
    binary: { exe: 'D:\\synthetic\\owner.exe', sha256: 'a'.repeat(64) },
    target: { root: receiptRoot, ref },
    beforeSpawn: () => {
      callbackCalls++;
      if (mode === 'callback-helper-mask') child.emit('error', Object.assign(new Error('private-error'), { code: 'EPERM' }));
      if (mode === 'callback' || mode === 'callback-helper-mask') throw new Error('private-path-token');
      if (mode === 'thenable') return Promise.resolve();
      if (mode === 'binding') owned.target.ref.ownerId = randomUUID();
      if (mode === 'cwd') input.cwd = 'D:\\changed';
      if (mode === 'ready-deadline') clock = 6000;
    },
  };
  const input = { ...options, owned };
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
      assert.equal(clockReads, 4, 'one final deadline read after READY/admission');
      assert.equal(binaryCalls, 3, 'options, before-callback and after-callback hashes');
      requestId = JSON.parse(frame.subarray(5).toString('utf8')).requestId;
    }
    if (frame[0] === 2) {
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
    input,
    observed: () => ({ binaryCalls, receiptCalls, clockReads, callbackCalls, starts }),
  };
}

test('admission reason is closed, failure-only and does not invoke hostile getters', () => {
  const value = { version: 1, phase: 'admission', startSent: false, failure: 'OWNER_UNAVAILABLE', reason: 'binary-before' };
  assert.deepEqual(projectOwnerDiagnostic(value), value);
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
  'ready-deadline',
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
    assert.equal(observed.clockReads, mode === 'ready-deadline' || mode === 'binary-after' ? 4 : 3);
    assert.equal(observed.binaryCalls, mode === 'target-before' ? 1 : mode === 'binary-after' ? 3 : 2);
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
  const diagnostic = { version: 1, phase: 'admission', startSent: false, failure: 'OWNER_UNAVAILABLE', reason: 'binary-after' } as const;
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
