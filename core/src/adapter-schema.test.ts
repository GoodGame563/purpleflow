import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { parseManifest } from './adapters/manifest.js';
import { inspect, install, verifyInstalledPackage } from './adapters/packages.js';
import { canonical, validate } from './adapters/schema.js';

const schema = { type: 'object', properties: { n: { type: 'integer' } }, required: ['n'], additionalProperties: false } as const;
const manifest = (source = 'sum.exe') => ({
  protocol: 1,
  id: 'sum',
  version: '1.0.0',
  title: 'Сумма',
  runtime: 'native',
  entry: source,
  files: [source],
  args: [],
  dependencies: [],
  secretNames: [],
  config: { type: 'object', properties: {}, required: [], additionalProperties: false },
  operations: [
    {
      id: 'add',
      title: 'Сложить',
      access: 'read',
      capability: 'generic.read',
      input: schema,
      output: { type: 'object', properties: { sum: { type: 'integer' } }, required: ['sum'], additionalProperties: false },
      secrets: { preflight: [], execute: [], status: [] },
      timeoutMs: 30000,
      retry: { intervalMs: 1000, limit: 3 },
      status: false,
      events: [],
      idempotency: 'none',
      cancelOperation: null,
      artifacts: ['receipt'],
    },
  ],
});
const bytes = (v: unknown) => Buffer.from(JSON.stringify(v));

test('schema validator preserves strict types, optional values and canonical key order', () => {
  assert.equal(validate(schema, { n: 0 }), null);
  assert.equal(validate(schema, { n: '7' })?.path, '/n');
  assert.equal(validate(schema, { n: 7, x: 1 })?.path, '/x');
  assert.equal(validate(schema, { n: Number.MAX_SAFE_INTEGER + 1 })?.path, '/n');
  assert.equal(
    validate(
      { type: 'object', properties: { flag: { type: 'boolean' }, text: { type: 'string' } }, required: [], additionalProperties: false },
      { flag: false, text: '' },
    ),
    null,
  );
  assert.equal(
    validate({ type: 'object', properties: { x: { type: 'string', enum: [] } }, required: [], additionalProperties: false }, {})?.path,
    '/properties/x/enum',
  );
  assert.equal(validate({ type: 'string' }, 'root-string')?.code, 'SCHEMA');
  assert.equal(validate({ type: 'array', items: { type: 'string' } }, [])?.code, 'SCHEMA');
  for (const type of [['string'], ['boolean'], ['integer']]) {
    const invalid = { type: 'object', properties: { x: { type } }, required: [], additionalProperties: false };
    assert.equal(validate(invalid, { x: 42 })?.code, 'SCHEMA');
  }
  assert.equal(
    validate({ type: 'object', properties: { x: { type: 'integer', enum: ['one'] } }, required: [], additionalProperties: false }, {})
      ?.code,
    'SCHEMA',
  );
  assert.equal(
    validate({ type: 'object', properties: { a: { type: 'string', default: 'x' } }, required: [], additionalProperties: false }, {})?.path,
    '/properties/a',
  );
  assert.equal(canonical({ b: [2, 1], a: false }), '{"a":false,"b":[2,1]}');
  assert.notEqual(canonical([1, 2]), canonical([2, 1]));
});

test('manifest parser rejects duplicate JSON keys, malformed UTF-8, unknown fields and capabilities', () => {
  assert.equal(parseManifest(bytes(manifest())).id, 'sum');
  assert.throws(
    () => parseManifest(Buffer.from('{"protocol":1,"protocol":1}')),
    (e: unknown) => (e as { code?: string }).code === 'DUPLICATE_KEY',
  );
  assert.throws(
    () => parseManifest(Buffer.from('{\u00a0"protocol":1}')),
    (e: unknown) => (e as { code?: string }).code === 'JSON',
  );
  assert.throws(
    () => parseManifest(Buffer.from([0xc3, 0x28])),
    (e: unknown) => (e as { code?: string }).code === 'JSON',
  );
  assert.throws(
    () => parseManifest(Buffer.from('\uFEFF' + JSON.stringify(manifest()))),
    (e: unknown) => (e as { code?: string }).code === 'JSON',
  );
  const extra = manifest() as Record<string, unknown>;
  extra.extra = true;
  assert.throws(
    () => parseManifest(bytes(extra)),
    (e: unknown) => (e as { code?: string }).code === 'MANIFEST',
  );
  const bad = manifest() as { operations: Array<Record<string, unknown>> };
  bad.operations[0].capability = 'trade.submit';
  assert.throws(
    () => parseManifest(bytes(bad)),
    (e: unknown) => (e as { code?: string }).code === 'CAPABILITY',
  );
  const deep = manifest() as { config: unknown };
  deep.config = { type: 'object', properties: { x: { type: 'string', pattern: '.*' } }, required: [], additionalProperties: false };
  assert.throws(
    () => parseManifest(bytes(deep)),
    (e: unknown) => (e as { code?: string }).code === 'SCHEMA',
  );
  const badRuntime = manifest() as Record<string, unknown>;
  badRuntime.runtime = ['native'];
  assert.throws(
    () => parseManifest(bytes(badRuntime)),
    (e: unknown) => (e as { path?: string }).path === '/runtime',
  );
  const gitFile = manifest() as { files: string[] };
  gitFile.files = ['.git/config', 'sum.exe'];
  assert.throws(
    () => parseManifest(bytes(gitFile)),
    (e: unknown) => (e as { path?: string }).path === '/files',
  );
  const reservedFile = manifest() as { files: string[] };
  reservedFile.files = ['sum.exe', 'adapter.json'];
  assert.throws(
    () => parseManifest(bytes(reservedFile)),
    (e: unknown) => (e as { path?: string }).path === '/files',
  );
  for (const entry of ['a?b.exe', 'CON .exe', 'COM¹.exe']) {
    const invalidName = manifest(entry);
    assert.throws(
      () => parseManifest(bytes(invalidName)),
      (e: unknown) => (e as { path?: string }).path === '/entry',
    );
  }
  const htmlTitle = manifest() as { config: Record<string, unknown> };
  htmlTitle.config = {
    type: 'object',
    properties: { x: { type: 'string', title: '<script>alert(1)</script>' } },
    required: [],
    additionalProperties: false,
  };
  assert.throws(
    () => parseManifest(bytes(htmlTitle)),
    (e: unknown) => (e as { code?: string }).code === 'SCHEMA',
  );
});

test('package install pins listed files and refuses source changes after preview', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-schema-'));
  const source = path.join(root, 'source');
  const data = path.join(root, 'profile');
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, 'sum.exe'), Buffer.from([0x4d, 0x5a, ...Buffer.from('binary fixture\n')]));
  fs.writeFileSync(path.join(source, 'adapter.json'), JSON.stringify(manifest()));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const preview = await inspect(source, null, data);
  assert.match(preview.digest, /^[a-f0-9]{64}$/);
  assert.equal(await install(preview), preview.digest);
  const installed = path.join(data, 'adapters', 'packages', preview.digest, 'sum.exe');
  assert.equal(fs.readFileSync(installed).subarray(2).toString('utf8'), 'binary fixture\n');
  assert.equal(fs.statSync(installed).mode & 0o222, 0);
  assert.equal(await install(preview), preview.digest);
  fs.writeFileSync(path.join(source, 'sum.exe'), Buffer.from([0x4d, 0x5a, ...Buffer.from('changed\n')]));
  await assert.rejects(install(preview), (e: unknown) => (e as { code?: string }).code === 'PACKAGE_CHANGED');
  assert.doesNotThrow(() => verifyInstalledPackage(preview));
  const linked = path.join(root, 'junction');
  let junctionCreated = false;
  try {
    fs.symlinkSync(source, linked, 'junction');
    junctionCreated = true;
  } catch {
    // Creating a junction may be disabled by the test machine policy.
  }
  if (junctionCreated) await assert.rejects(inspect(linked, null, data), (e: unknown) => (e as { code?: string }).code === 'PACKAGE_PATH');
});

test('manifest bounds arguments, ID duplicates and cancellation target shape', () => {
  const dup = manifest() as { files: string[] };
  dup.files.push('SUM.EXE');
  assert.throws(() => parseManifest(bytes(dup)));
  const traversal = manifest() as { entry: string; files: string[] };
  traversal.entry = '../evil.py';
  traversal.files = ['../evil.py'];
  assert.throws(() => parseManifest(bytes(traversal)));
  const staticArgs = manifest() as { args: string[] };
  staticArgs.args = ['https://example.invalid/path', '../data', '--output=C:\\data', '-e'];
  assert.deepEqual(parseManifest(bytes(staticArgs)).args, staticArgs.args);
  staticArgs.args = ['bad\0arg'];
  assert.throws(
    () => parseManifest(bytes(staticArgs)),
    (e: unknown) => (e as { path?: string }).path === '/args',
  );
});

test('cancel operation owns the required targetKey input and points to a different write operation', () => {
  const value = manifest() as { operations: Array<Record<string, unknown>> };
  const target = value.operations[0];
  target.access = 'write';
  target.capability = 'generic.submit';
  target.cancelOperation = 'cancel';
  const cancellation: Record<string, unknown> = {
    ...target,
    id: 'cancel',
    title: 'Cancel',
    capability: 'generic.cancel',
    input: { type: 'object', properties: { targetKey: { type: 'string' } }, required: ['targetKey'], additionalProperties: false },
    cancelOperation: null,
  };
  value.operations.push(cancellation);
  assert.equal(parseManifest(bytes(value)).operations[0].cancelOperation, 'cancel');
  target.capability = 'trade.submit';
  cancellation.capability = 'trade.cancel';
  assert.equal(parseManifest(bytes(value)).operations[0].cancelOperation, 'cancel');
  cancellation.capability = 'generic.cancel';
  assert.throws(
    () => parseManifest(bytes(value)),
    (e: unknown) => (e as { path?: string }).path === '/operations/0/cancelOperation',
  );
  cancellation.capability = 'trade.cancel';
  cancellation.input = target.input;
  assert.throws(
    () => parseManifest(bytes(value)),
    (e: unknown) => (e as { path?: string }).path === '/operations/0/cancelOperation',
  );
});

test('package inspection rejects a missing selected interpreter', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-runtime-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'package');
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, 'sum.cjs'), '');
  const nodeManifest = manifest('sum.cjs') as Record<string, unknown>;
  nodeManifest.runtime = 'node';
  fs.writeFileSync(path.join(source, 'adapter.json'), JSON.stringify(nodeManifest));
  await assert.rejects(
    inspect(source, path.join(root, 'missing-node.exe'), path.join(root, 'profile')),
    (e: unknown) => (e as { code?: string }).code === 'RUNTIME',
  );
});

test('install rejects an adapter.json mutation between preview verification and publication', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-install-race-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'package');
  const data = path.join(root, 'profile');
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, 'sum.exe'), Buffer.from([0x4d, 0x5a, ...Buffer.from('binary\n')]));
  const manifestPath = path.join(source, 'adapter.json');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest()));
  const preview = await inspect(source, null, data);
  const nativeFs = fs as unknown as { openSync: (...args: unknown[]) => number };
  const originalOpen = nativeFs.openSync.bind(fs);
  let manifestReads = 0;
  nativeFs.openSync = (...args) => {
    if (path.resolve(String(args[0])) === manifestPath && ++manifestReads === 2) {
      const changed = manifest() as { operations: Array<Record<string, unknown>> };
      changed.operations[0].access = 'write';
      changed.operations[0].capability = 'trade.submit';
      fs.writeFileSync(manifestPath, JSON.stringify(changed));
    }
    return originalOpen(...args);
  };
  try {
    await assert.rejects(install(preview), (e: unknown) => (e as { code?: string }).code === 'PACKAGE_CHANGED');
  } finally {
    nativeFs.openSync = originalOpen;
  }
  assert.equal(fs.existsSync(path.join(data, 'adapters', 'packages', preview.digest)), false);
  assert.deepEqual(fs.readdirSync(path.join(data, 'adapters', 'packages')), []);
});

test('repeat install rejects junctions and hardlinks in the installed tree', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-installed-links-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'package');
  const data = path.join(root, 'profile');
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, 'sum.exe'), Buffer.from([0x4d, 0x5a, ...Buffer.from('binary\n')]));
  fs.writeFileSync(path.join(source, 'adapter.json'), JSON.stringify(manifest()));
  const preview = await inspect(source, null, data);
  await install(preview);
  const installed = preview.installedPath!;
  const out = path.join(root, 'outside');
  fs.mkdirSync(out);
  fs.writeFileSync(path.join(out, 'foreign.txt'), 'outside');
  const junction = path.join(installed, 'foreign');
  let junctionCreated = false;
  try {
    fs.symlinkSync(out, junction, 'junction');
    junctionCreated = true;
  } catch {
    // Junction creation is unavailable on some filesystems.
  }
  if (junctionCreated) {
    await assert.rejects(install(preview), (e: unknown) => (e as { code?: string }).code === 'PACKAGE_PATH');
    fs.rmdirSync(junction);
  }
  const executable = path.join(installed, 'sum.exe');
  fs.chmodSync(executable, 0o666);
  fs.unlinkSync(executable);
  const external = path.join(root, 'external.exe');
  fs.writeFileSync(external, Buffer.from([0x4d, 0x5a, ...Buffer.from('binary\n')]));
  fs.linkSync(external, executable);
  await assert.rejects(install(preview), (e: unknown) => (e as { code?: string }).code === 'PACKAGE_FILE');
});

test('install rejects a packages junction that points into a Git directory', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-package-root-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'package');
  const data = path.join(root, 'profile');
  const git = path.join(root, 'git-repository');
  fs.mkdirSync(source);
  fs.mkdirSync(path.join(data, 'adapters'), { recursive: true });
  fs.mkdirSync(path.join(git, '.git'), { recursive: true });
  fs.writeFileSync(path.join(source, 'sum.exe'), Buffer.from([0x4d, 0x5a, ...Buffer.from('binary\n')]));
  fs.writeFileSync(path.join(source, 'adapter.json'), JSON.stringify(manifest()));
  const preview = await inspect(source, null, data);
  try {
    fs.symlinkSync(git, path.join(data, 'adapters', 'packages'), 'junction');
  } catch {
    t.skip('Windows junction creation is unavailable');
    return;
  }
  await assert.rejects(install(preview), (e: unknown) => (e as { code?: string }).code === 'PACKAGE_PATH');
  assert.deepEqual(fs.readdirSync(git), ['.git']);
});

test('inspection rejects a hardlink swapped in after path validation but before opening', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-open-hardlink-race-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'package');
  const external = path.join(root, 'external.exe');
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, 'sum.exe'), Buffer.from([0x4d, 0x5a, ...Buffer.from('binary\n')]));
  fs.writeFileSync(path.join(source, 'adapter.json'), JSON.stringify(manifest()));
  fs.writeFileSync(external, Buffer.from([0x4d, 0x5a, ...Buffer.from('binary\n')]));
  const nativeFs = fs as unknown as { openSync: (...args: unknown[]) => number };
  const originalOpen = nativeFs.openSync.bind(fs);
  let swapped = false;
  nativeFs.openSync = (...args) => {
    const candidate = path.resolve(String(args[0]));
    if (!swapped && candidate === path.join(source, 'sum.exe')) {
      swapped = true;
      fs.unlinkSync(candidate);
      fs.linkSync(external, candidate);
    }
    return originalOpen(...args);
  };
  try {
    await assert.rejects(
      inspect(source, null, path.join(root, 'profile')),
      (e: unknown) => (e as { code?: string }).code === 'PACKAGE_CHANGED',
    );
  } finally {
    nativeFs.openSync = originalOpen;
  }
  assert.equal(swapped, true);
});

test('inspection rejects a file opened through a temporary parent junction before reading bytes', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-open-junction-race-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'package');
  const nested = path.join(source, 'sub');
  const moved = path.join(source, 'sub-held');
  const external = path.join(root, 'external');
  fs.mkdirSync(nested, { recursive: true });
  fs.mkdirSync(external);
  fs.writeFileSync(path.join(nested, 'probe.cjs'), 'ORIGINAL');
  fs.writeFileSync(path.join(external, 'probe.cjs'), 'EXTERNAL');
  const packageManifest = manifest('sub/probe.cjs') as Record<string, unknown>;
  packageManifest.runtime = 'node';
  fs.writeFileSync(path.join(source, 'adapter.json'), JSON.stringify(packageManifest));

  const junctionProbe = path.join(root, 'junction-probe');
  try {
    fs.symlinkSync(external, junctionProbe, 'junction');
    fs.rmdirSync(junctionProbe);
  } catch {
    t.skip('Windows junction creation is unavailable');
    return;
  }

  const nativeFs = fs as unknown as {
    openSync: (...args: unknown[]) => number;
    readSync: (...args: unknown[]) => number;
  };
  const originalOpen = nativeFs.openSync.bind(fs);
  const originalRead = nativeFs.readSync.bind(fs);
  let swapped = false;
  let externalFd = -1;
  let externalReads = 0;
  nativeFs.openSync = (...args) => {
    const candidate = path.resolve(String(args[0]));
    if (!swapped && candidate === path.join(nested, 'probe.cjs')) {
      swapped = true;
      fs.renameSync(nested, moved);
      fs.symlinkSync(external, nested, 'junction');
      try {
        externalFd = originalOpen(...args);
      } finally {
        fs.rmdirSync(nested);
        fs.renameSync(moved, nested);
      }
      return externalFd;
    }
    return originalOpen(...args);
  };
  nativeFs.readSync = (...args) => {
    if (args[0] === externalFd) externalReads++;
    return originalRead(...args);
  };
  try {
    await assert.rejects(
      inspect(source, process.execPath, path.join(root, 'profile')),
      (e: unknown) => (e as { code?: string }).code === 'PACKAGE_CHANGED',
    );
  } finally {
    nativeFs.openSync = originalOpen;
    nativeFs.readSync = originalRead;
  }
  assert.equal(swapped, true);
  assert.equal(externalReads, 0);
  assert.equal(fs.readFileSync(path.join(nested, 'probe.cjs'), 'utf8'), 'ORIGINAL');
  const preview = await inspect(source, process.execPath, path.join(root, 'profile'));
  await install(preview);
  assert.equal(fs.readFileSync(path.join(preview.installedPath!, 'sub', 'probe.cjs'), 'utf8'), 'ORIGINAL');
});
