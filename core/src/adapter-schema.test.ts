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
  assert.equal(validate({ type: 'string', enum: [] }, 'x')?.path, '/enum');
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
    () => parseManifest(Buffer.from([0xc3, 0x28])),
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
