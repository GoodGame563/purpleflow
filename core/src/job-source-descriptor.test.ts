import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import type { AdapterManifest, ValueSchema } from './model/adapters.js';
import { inspect, install } from './adapters/packages.js';
import {
  JobSourceQualificationError,
  parseJobSourceDescriptor,
  parseJobSourceReadPins,
  readJobSourceDescriptor,
} from './services/job-source-descriptor.js';

const operation = {
  providerId: 'harness-job-control',
  destination: 'https://control.jobs.harness.invalid/',
  operationId: 'search',
  jobOperation: 'search',
  access: 'read',
  capability: 'site.read',
  logicalSourceId: 'harness-control-vacancies',
  streamId: 'vacancies',
  normalizerVersion: 'harness-job-page-v1',
  proofContractId: 'job-read-control-v1',
};
const descriptor = { contractVersion: 1, operations: [operation] };
const empty: ValueSchema = { type: 'object', properties: {}, required: [], additionalProperties: false };
const manifest: AdapterManifest = {
  protocol: 1,
  id: 'descriptor-control',
  version: '1.0.0',
  title: 'Descriptor control',
  runtime: 'native',
  entry: 'stub.exe',
  files: ['stub.exe', 'job-source.json'],
  args: [],
  dependencies: [],
  secretNames: [],
  config: empty,
  operations: [
    {
      id: 'search',
      title: 'Search',
      access: 'read',
      capability: 'site.read',
      input: empty,
      output: empty,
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

test('descriptor is descriptive only, cannot grant writes, merge projections, embed account proof or unknown fields', () => {
  const parsed = parseJobSourceDescriptor(descriptor, { manifest });
  assert.equal(parsed.operations[0].proofContractId, operation.proofContractId);
  assert.equal('receipt' in parsed, false);
  for (const changed of [
    { ...operation, jobOperation: 'apply' },
    { ...operation, access: 'write' },
    { ...operation, capability: 'generic.write' },
    { ...operation, verified: true },
    { ...operation, accountId: 'self-asserted' },
    { ...operation, destination: 'https://user:token@example.invalid/' },
    { ...operation, destination: 'https://control.jobs.harness.invalid/?' },
    { ...operation, destination: 'https://control.jobs.harness.invalid/#' },
  ])
    assert.throws(() => parseJobSourceDescriptor({ ...descriptor, operations: [changed] }, { manifest }), JobSourceQualificationError);
  assert.throws(() => parseJobSourceDescriptor({ ...descriptor, operations: [operation, operation] }, { manifest }));
  assert.equal(
    parseJobSourceDescriptor({ ...descriptor, operations: [{ ...operation, proofContractId: 'not-supported-yet' }] }, { manifest })
      .operations[0].proofContractId,
    'not-supported-yet',
    'An unknown descriptor is retained as data, never automatically qualified',
  );
});

test('installed descriptor uses the pinned manifest file and refuses modified bytes without executing the package', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'job-descriptor-'));
  t.after(() => {
    const target = path.resolve(dir);
    assert.equal(path.dirname(target), path.resolve(os.tmpdir()));
    fs.rmSync(target, { recursive: true, force: true });
  });
  const source = path.join(dir, 'package');
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, 'adapter.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(source, 'stub.exe'), 'MZfixture-not-executed');
  const bytes = JSON.stringify(descriptor);
  fs.writeFileSync(path.join(source, 'job-source.json'), bytes);
  const preview = await inspect(source, null, path.join(dir, 'profile'));
  await install(preview);
  assert.ok(preview.installedPath);
  const read = readJobSourceDescriptor(preview)!;
  assert.equal(read.hash, createHash('sha256').update(bytes).digest('hex'));
  assert.deepEqual(read.descriptor, descriptor);
  const file = path.join(preview.installedPath, 'job-source.json');
  fs.chmodSync(file, 0o600);
  fs.writeFileSync(file, JSON.stringify({ ...descriptor, operations: [{ ...operation, providerId: 'changed-provider' }] }));
  assert.throws(
    () => readJobSourceDescriptor(preview),
    (error) => !!error && typeof error === 'object' && 'code' in error && error.code === 'PACKAGE_CHANGED',
  );
});

test('read pins contain only exact proposed references and do not accept paths, counters or provider assertions', () => {
  const pins = {
    version: 1,
    projectId: 'project',
    source: { id: 'source', version: 1 },
    optionId: 'option',
    descriptorHash: 'a'.repeat(64),
    proofContractId: 'job-read-control-v1',
    contour: 'control',
  };
  assert.deepEqual(parseJobSourceReadPins(pins), pins);
  for (const changed of [
    { ...pins, trusted: true },
    { ...pins, source: { ...pins.source, version: 0 } },
    { ...pins, projectId: 'D:/foreign-profile' },
    { ...pins, contour: 'verified' },
    { ...pins, pageNo: 1 },
  ])
    assert.throws(() => parseJobSourceReadPins(changed), JobSourceQualificationError);
});
