import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  canonicalManifestBytes,
  selectRuntimeArchiveEntries,
  verifyRuntime,
  verifyRuntimeBytes,
  type RuntimeManifest,
} from './isolated/runtime-manifest.js';

const h = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const signer = '5BE8A3F6C8A5C01D106C0AD820B1A390B168D356';
function manifest(): RuntimeManifest {
  return {
    version: 1,
    platform: 'ubuntu-noble-x64',
    toolchain: 'node',
    packages: [{ name: 'node', version: '22.23.5', digest: h('node archive'), signer }],
    artifacts: [{ name: 'node-linux-x64.tar.xz', digest: h('archive') }],
    files: [
      { target: '/bin/node', sha256: h('node'), size: 1024, executable: true },
      { target: '/lib/x86_64-linux-gnu/libdl.so.2', sha256: h('libdl'), size: 512, executable: false },
      { target: '/lib/x86_64-linux-gnu/libstdc++.so.6', sha256: h('libstdc++'), size: 2048, executable: false },
      { target: '/lib/x86_64-linux-gnu/libm.so.6', sha256: h('libm'), size: 512, executable: false },
      { target: '/lib/x86_64-linux-gnu/libgcc_s.so.1', sha256: h('libgcc'), size: 512, executable: false },
      { target: '/lib/x86_64-linux-gnu/libpthread.so.0', sha256: h('libpthread'), size: 512, executable: false },
      { target: '/lib64/ld-linux-x86-64.so.2', sha256: h('loader'), size: 4096, executable: false },
      { target: '/lib/x86_64-linux-gnu/libc.so.6', sha256: h('libc'), size: 8192, executable: false },
    ],
    filterDigest: h('filter'),
    workerDigest: h('worker'),
  };
}
function encode(value: RuntimeManifest): Uint8Array {
  return canonicalManifestBytes(value);
}
function verify(value: unknown) {
  const bytes = encode(value as RuntimeManifest);
  return verifyRuntime({ id: 'node-22-linux-x64', digest: h(bytes) }, bytes);
}

test('accepts a canonical manifest only when its Ref covers exact bytes', () => {
  const result = verify(manifest());
  assert.equal(result.toolchain, 'node');
  assert.equal(result.packages[0]?.version, '22.23.5');
  assert.throws(() => verifyRuntime({ id: 'node-22-linux-x64', digest: h('other') }, encode(manifest())), /digest mismatch/);
  const malformed = encode(manifest());
  malformed[malformed.length - 2] ^= 1;
  assert.throws(() => verifyRuntime({ id: 'node-22-linux-x64', digest: h(encode(manifest())) }, malformed), /digest mismatch/);
});

test('rejects unknown signers, missing dependencies and Windows shims', () => {
  const wrongSigner = manifest();
  (wrongSigner.packages[0] as unknown as { signer: string }).signer = 'A'.repeat(40);
  assert.throws(() => verify(wrongSigner), /untrusted package signer/);

  const missing = manifest();
  (missing.files as unknown as Array<{ target: string }>).splice(1, 1);
  assert.throws(() => verify(missing), /runtime dependency missing/);

  const shim = manifest();
  (shim.files as unknown as Array<{ target: string }>)[0]!.target = '/bin/node.exe';
  assert.throws(() => verify(shim), /invalid runtime target/);
});

test('rejects traversal, duplicate targets and unselected npm payloads', () => {
  const traversal = manifest();
  (traversal.files as unknown as Array<{ target: string }>)[0]!.target = '/bin/../tmp/node';
  assert.throws(() => verify(traversal), /invalid runtime target|traversal/);

  const duplicate = manifest();
  (duplicate.files as unknown as Array<{ target: string; executable: boolean }>)[1]!.target = '/bin/node';
  (duplicate.files as unknown as Array<{ target: string; executable: boolean }>)[1]!.executable = true;
  assert.throws(() => verify(duplicate), /duplicate runtime target/);

  assert.throws(
    () =>
      selectRuntimeArchiveEntries(
        [
          { name: 'package/bin/node', type: 'file' },
          { name: 'package/etc/passwd', type: 'file' },
        ],
        new Set(['package/bin/node']),
      ),
    /unselected archive entry/,
  );
});

test('rejects symlink and hardlink archive entries before extraction', () => {
  const allowed = new Set(['package/bin/node']);
  assert.throws(() => selectRuntimeArchiveEntries([{ name: 'package/bin/node', type: 'symlink' }], allowed), /link or non-regular/);
  assert.throws(() => selectRuntimeArchiveEntries([{ name: 'package/bin/node', type: 'hardlink' }], allowed), /link or non-regular/);
});

test('rejects damaged archive and runtime file bytes against pinned digests', () => {
  const pinnedArchive = h('trusted archive');
  const pinnedFile = h('trusted node image');
  assert.throws(() => verifyRuntimeBytes(pinnedArchive, Buffer.from('damaged archive'), 'archive'), /digest mismatch/);
  assert.throws(() => verifyRuntimeBytes(pinnedFile, Buffer.from('damaged image'), 'file'), /digest mismatch/);
});
