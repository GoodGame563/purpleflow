import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  canonicalManifestBytes,
  selectRuntimeArchiveEntries,
  verifyRuntime,
  verifyRuntimePackageAliasEvidence,
  verifyRuntimeBytes,
  type RuntimePackageAliasEvidence,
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
  const toolchain = (value as RuntimeManifest).toolchain;
  return verifyRuntime({ id: `${toolchain}-22-linux-x64`, digest: h(bytes) }, bytes);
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

test('npm requires every shared Node ELF dependency from its canonical manifest', () => {
  const node = manifest();
  const npm: RuntimeManifest = {
    ...node,
    toolchain: 'npm',
    packages: [...node.packages, { name: 'npm', version: '10.9.9', digest: h('npm'), signer }],
    artifacts: [...node.artifacts, { name: 'npm-package.tar.xz', digest: h('npm archive') }],
    files: [...node.files, { target: '/npm/bin/npm-cli.js', sha256: h('npm cli'), size: 128, executable: false }],
  };

  assert.equal(verify(npm).toolchain, 'npm');

  const requiredByNode = new Set([
    '/bin/node',
    '/lib/x86_64-linux-gnu/libdl.so.2',
    '/lib/x86_64-linux-gnu/libstdc++.so.6',
    '/lib/x86_64-linux-gnu/libm.so.6',
    '/lib/x86_64-linux-gnu/libgcc_s.so.1',
    '/lib/x86_64-linux-gnu/libpthread.so.0',
    '/lib/x86_64-linux-gnu/libc.so.6',
    '/lib64/ld-linux-x86-64.so.2',
  ]);
  for (const target of requiredByNode) {
    const changed: RuntimeManifest = { ...npm, files: npm.files.filter((file) => file.target !== target) };
    assert.throws(() => verify(changed), new RegExp(`runtime dependency missing: ${target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  }
});

test('binds a cross-package Python alias witness to two signed artifacts and identical selected bytes', () => {
  const sourceDigest = h('signed stdlib archive');
  const targetDigest = h('signed minimal archive');
  const targetSha = h('selected target bytes');
  const aliasPath = 'usr/lib/python3.12/arbitrary_alias_name.py';
  const targetPath = 'usr/lib/python3.12/arbitrary_payload.py';
  const python: RuntimeManifest = {
    ...manifest(),
    toolchain: 'python',
    packages: [
      { name: 'libpython3.12-stdlib', version: '3.12.3-1ubuntu0.18', digest: sourceDigest, signer },
      { name: 'libpython3.12-minimal', version: '3.12.3-1ubuntu0.18', digest: targetDigest, signer },
    ],
    artifacts: [
      { name: 'libpython3.12-stdlib.deb', digest: sourceDigest },
      { name: 'libpython3.12-minimal.deb', digest: targetDigest },
    ],
    files: [
      { target: `/python/lib/python3.12/${aliasPath.slice('usr/lib/python3.12/'.length)}`, sha256: targetSha, size: 37, executable: false },
      {
        target: `/python/lib/python3.12/${targetPath.slice('usr/lib/python3.12/'.length)}`,
        sha256: targetSha,
        size: 37,
        executable: false,
      },
    ],
  };
  const evidence: RuntimePackageAliasEvidence = {
    source: {
      package: 'libpython3.12-stdlib',
      packageDigest: sourceDigest,
      architecture: 'amd64',
      path: aliasPath,
      linkText: 'arbitrary_payload.py',
    },
    target: {
      package: 'libpython3.12-minimal',
      packageDigest: targetDigest,
      architecture: 'amd64',
      path: targetPath,
      size: 37,
      sha256: targetSha,
    },
  };

  verifyRuntimePackageAliasEvidence(python, [evidence]);
  verifyRuntimePackageAliasEvidence({ ...python, packages: [...python.packages].reverse() }, [evidence]);

  const rejects = (change: (value: RuntimePackageAliasEvidence) => RuntimePackageAliasEvidence, message: RegExp) => {
    assert.throws(() => verifyRuntimePackageAliasEvidence(python, [change(evidence)]), message);
  };
  rejects((value) => ({ ...value, source: { ...value.source, architecture: 'arm64' } }), /invalid signed package alias identity/);
  rejects((value) => ({ ...value, target: { ...value.target, architecture: 'arm64' } }), /invalid signed package alias identity/);
  rejects((value) => ({ ...value, source: { ...value.source, linkText: '../outside.py' } }), /invalid signed package alias path/);
  rejects((value) => ({ ...value, source: { ...value.source, linkText: '/etc/passwd' } }), /invalid signed package alias path/);
  rejects((value) => ({ ...value, source: { ...value.source, linkText: 'nested/target.py' } }), /invalid signed package alias path/);
  rejects(
    (value) => ({ ...value, target: { ...value.target, path: 'usr/lib/python3.12/elsewhere/target.py' } }),
    /invalid signed package alias path/,
  );
  rejects(
    (value) => ({ ...value, target: { ...value.target, sha256: h('changed bytes') } }),
    /signed package alias bytes are absent or inconsistent/,
  );
  rejects(
    (value) => ({ ...value, target: { ...value.target, packageDigest: h('unregistered archive') } }),
    /signed package alias artifacts are absent or ambiguous/,
  );
  assert.throws(
    () => verifyRuntimePackageAliasEvidence({ ...python, artifacts: [python.artifacts[0]!] }, [evidence]),
    /signed package alias artifacts are absent or ambiguous/,
  );
  assert.throws(
    () => verifyRuntimePackageAliasEvidence({ ...python, artifacts: [python.artifacts[1]!] }, [evidence]),
    /signed package alias artifacts are absent or ambiguous/,
  );
  assert.throws(
    () => verifyRuntimePackageAliasEvidence({ ...python, files: [python.files[0]!] }, [evidence]),
    /signed package alias bytes are absent or inconsistent/,
  );
  assert.throws(() => verifyRuntimePackageAliasEvidence(python, []), /unexpected number of signed package aliases/);
  assert.throws(
    () => verifyRuntimePackageAliasEvidence({ ...python, packages: [...python.packages, python.packages[1]!] }, [evidence]),
    /signed package alias artifacts are absent or ambiguous/,
  );
  assert.throws(
    () =>
      verifyRuntimePackageAliasEvidence(
        {
          ...python,
          packages: python.packages.map((item) =>
            item.name === 'libpython3.12-minimal' ? { ...item, version: '3.12.3-1ubuntu0.19' } : item,
          ),
        },
        [evidence],
      ),
    /signed package alias artifacts are absent or ambiguous/,
  );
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
