import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { JobSourceTasks } from './services/job-source-tasks.js';
import type { StartRunInput } from './types.js';
import type { JobSourcePackageRequest } from './model/job-search-source-workspace.js';
import type { AdapterFacts, AdapterRequest, Json } from './model/adapters.js';
import type { RunOptions, RunResult } from './proc.js';
import type { LocalOwnerPort } from './windows-receipts.js';
import type { invoke as transportInvoke } from './adapters/transport.js';
import { fixture } from './adapters/testing/fixture.js';

const require = createRequire(import.meta.url);
function prompt() {
  // Exercise the existing compiler without preparing a run/worktree or invoking its engine.
  const host = Object.create(JobSourceTasks.prototype) as JobSourceTasks;
  const compile = Reflect.get(host, 'input') as (root: string, request: JobSourcePackageRequest) => StartRunInput;
  return compile.call(host, path.resolve('synthetic-source-project'), {
    source: { id: 'synthetic-source', version: 1 },
    requestKey: 'synthetic-key',
    contractVersion: 1,
    address: 'https://source.example.invalid/',
    operations: ['search'],
    reason: 'Prepare a local fixture package',
  }).task;
}
function example(task: string, prefix: string): Record<string, Json> {
  const line = task.split('\n').find((line) => line.startsWith(prefix));
  assert.ok(line, `source task must describe ${prefix}`);
  return JSON.parse(line.slice(prefix.length)) as Record<string, Json>;
}

test('source prompt matches READ/WRITE transport admission, declared method secrets and public child stdin', async (t) => {
  const task = prompt();
  const required = Object.keys(example(task, 'Child stdin protocol=1: '));
  const optional = Object.keys(example(task, 'Условные поля child stdin: '));
  const checkWire = (wire: Record<string, unknown>) => {
    assert.ok(
      required.every((key) => Object.hasOwn(wire, key)),
      'missing declared wire field',
    );
    assert.ok(
      Object.keys(wire).every((key) => required.includes(key) || optional.includes(key)),
      'unexpected private wire field',
    );
  };
  assert.match(task, /connectionId.*не входит в child stdin/);
  assert.match(task, /фактическ[а-я]+ сериализ[а-я]+.*не.*AdapterRequest/);
  assert.match(task, /secrets\[method\]/);
  const f = await fixture(t, 'node', 'normal', { status: true });
  let observed: Record<string, unknown> | undefined;
  let preflightFacts: AdapterFacts | undefined;
  let preflightChecked = ['runtime', 'config', 'connection'];
  let launches = 0;
  const syntheticSecrets = { token: 'synthetic-method-token-not-a-credential' };
  const captureRun = async (_bin: string, _args: string[], options: RunOptions): Promise<RunResult> => {
    // Only the process launch is substituted. Package verification, input schema validation,
    // canonical wire construction and reply validation execute from the real transport source.
    options.owned?.beforeSpawn();
    launches++;
    assert.equal(typeof options.input, 'string');
    observed = JSON.parse(options.input as string) as Record<string, unknown>;
    const r = observed;
    const envelope = { protocol: r.protocol, method: r.method, key: r.key, operation: r.operation };
    const reply =
      r.method === 'preflight'
        ? { ...envelope, state: 'ready', checked: preflightChecked, ...(preflightFacts ? { facts: preflightFacts } : {}) }
        : r.method === 'status'
          ? { ...envelope, state: 'unknown' }
          : { ...envelope, state: 'succeeded', output: { sum: 5 }, artifacts: { receipt: '5' } };
    return { code: 0, signal: null, stdout: JSON.stringify(reply), stderr: '', killed: false, timedOut: false, durationMs: 1 };
  };
  const bundled = await build({
    entryPoints: [fileURLToPath(new URL('./adapters/transport.ts', import.meta.url))],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    plugins: [
      {
        name: 'capture-process-boundary',
        setup(builder) {
          builder.onResolve({ filter: /^\.\.\/proc\.js$/ }, (args) =>
            args.importer.replaceAll('\\', '/').endsWith('/adapters/transport.ts') ? { path: args.path, namespace: 'capture' } : undefined,
          );
          builder.onLoad({ filter: /.*/, namespace: 'capture' }, () => ({
            contents: 'export const run = (...args) => captureRun(...args);',
          }));
        },
      },
    ],
  });
  const module = { exports: {} };
  new Function('require', 'module', 'exports', 'captureRun', bundled.outputFiles[0].text)(require, module, module.exports, captureRun);
  const invoke = (module.exports as { invoke: typeof transportInvoke }).invoke;
  const localOwner: LocalOwnerPort = {
    prepare: () => ({
      binary: { exe: process.execPath, sha256: 'a'.repeat(64) },
      target: {
        root: f.preview.dataDir,
        ref: {
          profileId: '4f44fbc2-f6c4-48b5-a605-bda2a89a4403',
          ownerId: '4f44fbc2-f6c4-48b5-a605-bda2a89a4403',
          attemptId: '4f44fbc2-f6c4-48b5-a605-bda2a89a4403',
        },
      },
    }),
    lookup: () => 'verified',
  };
  let calls = 0;
  for (const method of ['preflight', 'execute', 'status'] as const) {
    for (const extras of [
      {},
      { externalId: 'synthetic-external-id' },
      { facts: { destination: 'local-fixture', capability: 'generic.read' } },
      { externalId: 'synthetic-external-id', facts: { destination: 'local-fixture', capability: 'generic.read' } },
    ]) {
      const request: AdapterRequest = {
        protocol: 1,
        method,
        key: `wire-${calls++}`,
        operation: 'add',
        connectionId: '4f44fbc2-f6c4-48b5-a605-bda2a89a4403',
        destination: 'local-fixture',
        config: {},
        input: { x: 2, y: 3 },
        secrets: syntheticSecrets,
        ...extras,
      };
      await invoke(
        f.preview,
        request,
        'synthetic-wire-capture',
        () => {},
        () => {},
        localOwner,
      );
      assert.ok(observed);
      checkWire(observed);
      assert.deepEqual(Object.keys(observed).sort(), [...required, ...Object.keys(extras)].sort());
      assert.equal(Object.hasOwn(observed, 'connectionId'), false);
      assert.equal(JSON.stringify(observed).includes(request.connectionId), false);
      assert.throws(() => checkWire({ ...observed, connectionId: request.connectionId }), /unexpected private wire field/);
      assert.deepEqual(observed.input, request.input);
      assert.deepEqual(Object.keys(observed.secrets as object).sort(), [...f.preview.manifest.operations[0].secrets[method]].sort());
      assert.deepEqual(observed.secrets, syntheticSecrets);
    }
  }
  assert.equal(calls, 12);
  assert.equal(launches, 12);

  // Use an installed WRITE manifest, not a serializer-only predicate or a READ operation
  // relabelled after installation. Missing/mismatched facts must fail the real transport guards.
  const w = await fixture(t, 'node', 'normal', { status: true, access: 'write' });
  const facts: AdapterFacts = { destination: 'local-fixture', capability: w.preview.manifest.operations[0].capability };
  const request: AdapterRequest = {
    protocol: 1,
    method: 'execute',
    key: 'synthetic-write-key',
    operation: 'add',
    connectionId: '4f44fbc2-f6c4-48b5-a605-bda2a89a4403',
    destination: facts.destination,
    config: {},
    input: { x: 2, y: 3 },
    secrets: syntheticSecrets,
  };
  const go = (change: Partial<AdapterRequest>) =>
    invoke(
      w.preview,
      { ...request, ...change },
      'synthetic-write-capture',
      () => {},
      () => {},
      {
        ...localOwner,
        prepare: () => {
          const prepared = localOwner.prepare();
          return { ...prepared, target: { ...prepared.target, root: w.preview.dataDir } };
        },
      },
    );
  await assert.rejects(go({}), { code: 'ACCESS' });
  assert.equal(launches, 12, 'WRITE execute without facts must fail before the process boundary');
  for (const invalid of [
    { ...facts, destination: 'wrong-destination' },
    { ...facts, capability: 'wrong.capability' },
  ]) {
    await assert.rejects(go({ facts: invalid }), { code: 'ACCESS' });
    assert.equal(launches, 12, 'mismatched WRITE request facts must not launch');
  }
  await assert.rejects(go({ method: 'preflight' }), { code: 'SCHEMA' });
  assert.equal(launches, 13, 'ready WRITE preflight without response facts must fail reply validation');
  for (const invalid of [
    { ...facts, destination: 'wrong-destination' },
    { ...facts, capability: 'wrong.capability' },
  ]) {
    preflightFacts = invalid;
    await assert.rejects(go({ method: 'preflight' }), { code: 'SCHEMA' });
  }
  preflightFacts = facts;
  preflightChecked = ['runtime', 'config'];
  await assert.rejects(go({ method: 'preflight' }), { code: 'SCHEMA' });
  preflightChecked = ['runtime', 'config', 'connection'];
  const ready = await go({ method: 'preflight' });
  assert.equal(ready.state, 'ready');
  assert.ok(observed);
  assert.equal(Object.hasOwn(observed, 'facts'), false, 'WRITE preflight request may omit facts; ready response may not');
  const executed = await go({ facts });
  assert.equal(executed.state, 'succeeded');
  assert.deepEqual(observed.facts, facts);
  assert.deepEqual(observed.secrets, syntheticSecrets);
  const status = await go({ method: 'status' });
  assert.equal(status.state, 'unknown');
  assert.equal(Object.hasOwn(observed, 'facts'), false, 'WRITE status does not acquire execute facts requirement');
  assert.equal(launches, 19);
  console.log(
    'READ: 12 wire cases; WRITE: missing/mismatched request facts refused before launch, ready response facts/checked verified; declared synthetic method token forwarded',
  );

  // Assert the task teaches the same conditional contract exercised above.
  assert.match(task, /WRITE execute требует facts/);
  assert.match(task, /ready на WRITE preflight требует facts/);
  assert.match(task, /secrets\[method\].*пуст/);
});
