import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';

const H6_ROOT = 'D:/CodexAcceptance/h6-recovery-ba43c6d';
const OLD_PACKAGE = path.join(H6_ROOT, 'packages/recovery-control');
const NEW_SOURCE = fileURLToPath(new URL('.', import.meta.url));
const FROZEN_SOURCE = 'D:/CodexWorktrees/accept04-astra-integration-c769c83';
const FROZEN_SOURCE_COMMIT = '45ccc6665e39c9580dc57fd6aedfd2a272782766';
const SOURCE_FILE_PINS: Record<string, string> = {
  'core/src/adapters/transport.ts': '3230c394033bd01bfe777a1c2b4422f4b2b3829edc9c8e10eceef485624f7e7b',
  'core/src/adapters/packages.ts': '37a24061774746b1c14276b60e793b70d5a054fe18c72df15b1cbcfa0d865e96',
  'core/src/adapters/manifest.ts': '1d0a0ed8171c12b23b5db0e2091b54e20f3c23b2561d229aa920d88e5ddde0d3',
  'core/src/adapters/schema.ts': '91906d4e837764dbef7e6ffcddd55889bbba2f2048367283654dc0ae40605e92',
  'core/src/model/adapters.ts': '0398de90a45fa0ccaf4505002348c007640608049fb4533b04cb5d9f1ebaf3df',
  'core/src/proc.ts': '5cecaea0be00fa5337d11691c75d7f424fc672267699447644dfbf8b1490cfb8',
  'core/src/windows-receipts.ts': 'ad49c090dfd45bb75f0658cdd4539ee9308821f99109ede2f4993fb7f46fa052',
  'core/src/trace.ts': 'e60a21d67784a087d55e42a2ac7cb8bd5652d6abd78f46e183c42b62f8bc045a',
};
const sha256 = (file: string) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const packageApi = await import(pathToFileURL(path.join(FROZEN_SOURCE, 'core/src/adapters/packages.ts')).href);
const transportApi = await import(pathToFileURL(path.join(FROZEN_SOURCE, 'core/src/adapters/transport.ts')).href);

function copyPackage(source: string, destination: string): void {
  fs.mkdirSync(destination, { recursive: false });
  for (const name of ['adapter.json', 'adapter.cjs', 'endpoint.cjs']) fs.copyFileSync(path.join(source, name), path.join(destination, name));
}

async function preflight(source: string, runRoot: string, endpointParent: string, label: string) {
  const packageDir = path.join(runRoot, `source-${label}`);
  const profileDir = path.join(runRoot, `profile-${label}`);
  fs.mkdirSync(profileDir);
  copyPackage(source, packageDir);
  const preview = await packageApi.inspect(packageDir, process.execPath, profileDir);
  await packageApi.install(preview);
  const endpointRoot = path.join(endpointParent, label);
  fs.mkdirSync(endpointRoot);
  const request = {
    protocol: 1 as const,
    method: 'preflight' as const,
    key: crypto.randomUUID(),
    operation: 'reply',
    connectionId: crypto.randomUUID(),
    destination: 'h6-local-control',
    config: { endpointRoot },
    input: { text: 'protocol-only preflight', behavior: 'complete' },
    secrets: {},
  };
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  assert.ok(originalPlatform?.configurable, 'test process must allow a scoped platform override');
  let reply: any;
  let errorCode: string | undefined;
  try {
    Object.defineProperty(process, 'platform', { ...originalPlatform, value: 'linux' });
    try {
      reply = await transportApi.invoke(preview, request, `h6-protocol-${label}`, () => {}, () => {});
    } catch (error) {
      errorCode = (error as { code?: string }).code;
    }
  } finally {
    Object.defineProperty(process, 'platform', originalPlatform);
  }
  const files = fs.readdirSync(endpointRoot).sort();
  const calls = fs.readFileSync(path.join(endpointRoot, 'calls.jsonl'), 'utf8').trim().split(/\r?\n/).map((line) => JSON.parse(line));
  assert.deepEqual(files, ['calls.jsonl']);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'preflight');
  assert.equal(calls[0].key, request.key);
  return { reply, errorCode, digest: preview.digest, packageFiles: preview.fileHashes, endpointRoot, requestKey: request.key, files, calls };
}

test('H6 recovery control preflight: original RED / v1.0.1 GREEN through frozen transport', async () => {
  assert.equal(process.platform, 'win32');
  const sourceHashes = Object.fromEntries(Object.entries(SOURCE_FILE_PINS).map(([relative, expected]) => {
    const actual = sha256(path.join(FROZEN_SOURCE, relative));
    assert.equal(actual, expected, 'frozen SOURCE file pin mismatch: ' + relative);
    return [relative, actual];
  }));
  const scratch = fs.mkdtempSync(path.join(H6_ROOT, 'evidence/protocol-unit-'));
  const endpointParent = path.join(H6_ROOT, 'endpoints/smoke', path.basename(scratch));
  fs.mkdirSync(endpointParent);
  const old = await preflight(OLD_PACKAGE, scratch, endpointParent, 'original');
  assert.equal(old.errorCode, 'SCHEMA');
  const green = await preflight(NEW_SOURCE, scratch, endpointParent, 'v1-0-1');
  assert.equal(green.errorCode, undefined);
  assert.equal(green.reply.state, 'ready');
  assert.deepEqual(green.reply.checked, ['runtime', 'config', 'connection', 'local-control-endpoint']);
  const evidence = {
    scope: 'simulated-platform protocol validation only; not Windows owner/native qualification',
    frozenSourceCommit: FROZEN_SOURCE_COMMIT,
    frozenSourceFiles: sourceHashes,
    old: { digest: old.digest, errorCode: old.errorCode, packageFiles: old.packageFiles, endpointFiles: old.files, calls: old.calls },
    new: { digest: green.digest, state: green.reply.state, checked: green.reply.checked, packageFiles: green.packageFiles, endpointFiles: green.files, calls: green.calls },
    executeCalls: 0,
    statusCalls: 0,
    acceptedEffects: 0,
  };
  fs.writeFileSync(path.join(scratch, 'conformance.json'), JSON.stringify(evidence, null, 2) + '\n', 'utf8');
});
