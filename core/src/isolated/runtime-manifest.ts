import { createHash } from 'node:crypto';

export type RuntimeFile = Readonly<{
  target: string;
  sha256: string;
  size: number;
  executable: boolean;
}>;

export type RuntimeManifest = Readonly<{
  version: 1;
  platform: 'ubuntu-noble-x64';
  toolchain: 'node' | 'python' | 'npm';
  packages: readonly Readonly<{ name: string; version: string; digest: string; signer: string }>[];
  artifacts: readonly Readonly<{ name: string; digest: string }>[];
  files: readonly RuntimeFile[];
  filterDigest: string;
  workerDigest: string;
}>;

export type Ref = Readonly<{ id: string; digest: string }>;

export type RuntimePackageAliasEvidence = Readonly<{
  source: Readonly<{ package: string; packageDigest: string; architecture: string; path: string; linkText: string }>;
  target: Readonly<{ package: string; packageDigest: string; architecture: string; path: string; size: number; sha256: string }>;
}>;

const HEX = /^[a-f0-9]{64}$/;
const SAFE_ID = /^[a-z0-9][a-z0-9._-]{0,80}$/;
const ARTIFACT_NAME = /^[a-z0-9][a-z0-9.+_-]{0,100}$/;
const TARGET = /^\/(?:bin|lib|lib64|npm|python)\/[A-Za-z0-9._+@/-]+$/;
const WINDOWS = /(?:\.exe$|\.dll$|\.cmd$|\.bat$|\.ps1$|\\|:)/i;
// Node.js release fingerprints are copied from nodejs/node README. Ubuntu's archive
// signing key is the Noble archive key. Neither key material nor signer identity is
// learned from the artifact being verified.
const TRUSTED_SIGNERS = new Set(['5BE8A3F6C8A5C01D106C0AD820B1A390B168D356', 'F6ECB3762474EDA9D21B7022871920D1991BC93C']);
const NODE_REQUIRED_FILES = [
  '/bin/node',
  '/lib/x86_64-linux-gnu/libdl.so.2',
  '/lib/x86_64-linux-gnu/libstdc++.so.6',
  '/lib/x86_64-linux-gnu/libm.so.6',
  '/lib/x86_64-linux-gnu/libgcc_s.so.1',
  '/lib/x86_64-linux-gnu/libpthread.so.0',
  '/lib/x86_64-linux-gnu/libc.so.6',
  '/lib64/ld-linux-x86-64.so.2',
] as const;

export function verifyRuntimePackageAliasEvidence(manifest: RuntimeManifest, evidence: readonly RuntimePackageAliasEvidence[]): void {
  if (manifest.toolchain !== 'python') throw new Error('package alias evidence requires the Python manifest');
  if (evidence.length !== 1) throw new Error('unexpected number of signed package aliases');
  for (const alias of evidence) {
    const { source, target } = alias;
    if (
      source.package !== 'libpython3.12-stdlib' ||
      target.package !== 'libpython3.12-minimal' ||
      source.architecture !== 'amd64' ||
      target.architecture !== 'amd64' ||
      source.packageDigest === target.packageDigest ||
      !HEX.test(source.packageDigest) ||
      !HEX.test(target.packageDigest) ||
      !HEX.test(target.sha256) ||
      !Number.isSafeInteger(target.size) ||
      target.size < 0
    ) {
      throw new Error('invalid signed package alias identity');
    }
    const sourcePath = source.path.split('/');
    const targetPath = target.path.split('/');
    if (
      sourcePath.length < 4 ||
      sourcePath[0] !== 'usr' ||
      sourcePath[1] !== 'lib' ||
      sourcePath[2] !== 'python3.12' ||
      sourcePath.some((part) => !part || part === '.' || part === '..') ||
      targetPath.length !== sourcePath.length ||
      targetPath.slice(0, -1).join('/') !== sourcePath.slice(0, -1).join('/') ||
      !source.linkText ||
      source.linkText === '.' ||
      source.linkText === '..' ||
      source.linkText.includes('/') ||
      source.linkText.includes('\\') ||
      targetPath[targetPath.length - 1] !== source.linkText ||
      targetPath.join('/') !== [...sourcePath.slice(0, -1), source.linkText].join('/')
    ) {
      throw new Error('invalid signed package alias path');
    }
    const sourcePackages = manifest.packages.filter((item) => item.name === source.package && item.digest === source.packageDigest);
    const targetPackages = manifest.packages.filter((item) => item.name === target.package && item.digest === target.packageDigest);
    const sourceNamed = manifest.packages.filter((item) => item.name === source.package);
    const targetNamed = manifest.packages.filter((item) => item.name === target.package);
    const sourceArtifacts = manifest.artifacts.filter((item) => item.name === `${source.package}.deb`);
    const targetArtifacts = manifest.artifacts.filter((item) => item.name === `${target.package}.deb`);
    if (
      sourcePackages.length !== 1 ||
      targetPackages.length !== 1 ||
      sourceNamed.length !== 1 ||
      targetNamed.length !== 1 ||
      sourcePackages[0]!.version !== '3.12.3-1ubuntu0.18' ||
      targetPackages[0]!.version !== '3.12.3-1ubuntu0.18' ||
      sourcePackages[0]!.version !== targetPackages[0]!.version ||
      sourcePackages[0]!.signer !== targetPackages[0]!.signer ||
      !TRUSTED_SIGNERS.has(sourcePackages[0]!.signer) ||
      sourceArtifacts.length !== 1 ||
      targetArtifacts.length !== 1 ||
      sourceArtifacts[0]!.digest !== source.packageDigest ||
      targetArtifacts[0]!.digest !== target.packageDigest
    ) {
      throw new Error('signed package alias artifacts are absent or ambiguous');
    }
    const aliasTarget = `/python/lib/python3.12/${sourcePath.slice(3).join('/')}`;
    const targetTarget = `/python/lib/python3.12/${targetPath.slice(3).join('/')}`;
    const aliasFiles = manifest.files.filter((item) => item.target === aliasTarget);
    const targetFiles = manifest.files.filter((item) => item.target === targetTarget);
    if (
      aliasFiles.length !== 1 ||
      targetFiles.length !== 1 ||
      aliasFiles[0]!.size !== target.size ||
      targetFiles[0]!.size !== target.size ||
      aliasFiles[0]!.sha256 !== target.sha256 ||
      targetFiles[0]!.sha256 !== target.sha256 ||
      aliasFiles[0]!.executable ||
      targetFiles[0]!.executable
    ) {
      throw new Error('signed package alias bytes are absent or inconsistent');
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(',')}}`;
  }
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new Error('unsupported canonical JSON value');
  return encoded;
}

function exactKeys(value: Record<string, unknown>, expected: readonly string[], label: string): void {
  if (Object.keys(value).sort().join('\0') !== [...expected].sort().join('\0')) throw new Error(`invalid ${label} fields`);
}

function digest(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || !HEX.test(value)) throw new Error(`invalid ${label} digest`);
}

/** Compare untrusted artifact/file bytes to a digest pinned by verified provenance. */
export function verifyRuntimeBytes(expectedSha256: string, bytes: Uint8Array, label = 'runtime bytes'): void {
  digest(expectedSha256, label);
  if (createHash('sha256').update(bytes).digest('hex') !== expectedSha256) throw new Error(`${label} digest mismatch`);
}

function safeTarget(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !TARGET.test(value) || WINDOWS.test(value)) throw new Error('invalid runtime target');
  const parts = value.slice(1).split('/');
  if (parts.some((part) => part === '.' || part === '..' || part === '')) throw new Error('runtime target traversal');
}

/** Hashes the byte-exact canonical JSON envelope used as the runtime Ref digest. */
export function canonicalManifestBytes(value: Omit<RuntimeManifest, never>): Uint8Array {
  return Buffer.from(`${canonicalJson(value)}\n`, 'utf8');
}

/** Validate a canonical, closed manifest before trusting any declared runtime file. */
export function verifyRuntime(expected: Ref, bytes: Uint8Array): RuntimeManifest {
  if (!SAFE_ID.test(expected.id)) throw new Error('invalid runtime id');
  digest(expected.digest, 'runtime reference');
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== expected.digest) throw new Error('runtime manifest digest mismatch');
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new Error('invalid runtime manifest encoding');
  }
  if (!isRecord(parsed)) throw new Error('invalid runtime manifest');
  exactKeys(
    parsed,
    ['version', 'platform', 'toolchain', 'packages', 'artifacts', 'files', 'filterDigest', 'workerDigest'],
    'runtime manifest',
  );
  if (parsed.version !== 1 || parsed.platform !== 'ubuntu-noble-x64' || !['node', 'python', 'npm'].includes(String(parsed.toolchain)))
    throw new Error('unsupported runtime manifest');
  digest(parsed.filterDigest, 'filter');
  digest(parsed.workerDigest, 'worker');
  if (!Array.isArray(parsed.packages) || parsed.packages.length === 0) throw new Error('runtime package provenance missing');
  const packages = parsed.packages.map((value) => {
    if (!isRecord(value)) throw new Error('invalid runtime package');
    exactKeys(value, ['name', 'version', 'digest', 'signer'], 'runtime package');
    if (
      typeof value.name !== 'string' ||
      !/^[a-z0-9][a-z0-9.+_-]{0,80}$/.test(value.name) ||
      typeof value.version !== 'string' ||
      !/^\d[\w.+:~-]{0,63}$/.test(value.version)
    )
      throw new Error('invalid runtime package identity');
    digest(value.digest, 'package');
    if (typeof value.signer !== 'string' || !TRUSTED_SIGNERS.has(value.signer)) throw new Error('untrusted package signer');
    return Object.freeze({ name: value.name, version: value.version, digest: value.digest, signer: value.signer });
  });
  if (new Set(packages.map((item) => item.name)).size !== packages.length) throw new Error('duplicate runtime package');
  if (!Array.isArray(parsed.artifacts) || parsed.artifacts.length === 0) throw new Error('runtime archive provenance missing');
  const artifacts = parsed.artifacts.map((value) => {
    if (!isRecord(value)) throw new Error('invalid runtime artifact');
    exactKeys(value, ['name', 'digest'], 'runtime artifact');
    if (typeof value.name !== 'string' || !ARTIFACT_NAME.test(value.name)) throw new Error('invalid runtime artifact name');
    digest(value.digest, 'artifact');
    return Object.freeze({ name: value.name, digest: value.digest });
  });
  if (new Set(artifacts.map((item) => item.name)).size !== artifacts.length) throw new Error('duplicate runtime artifact');
  if (!Array.isArray(parsed.files) || parsed.files.length === 0) throw new Error('runtime files missing');
  const files = parsed.files.map((value) => {
    if (!isRecord(value)) throw new Error('invalid runtime file');
    exactKeys(value, ['target', 'sha256', 'size', 'executable'], 'runtime file');
    safeTarget(value.target);
    digest(value.sha256, 'file');
    if (!Number.isSafeInteger(value.size) || Number(value.size) < 0 || typeof value.executable !== 'boolean')
      throw new Error('invalid runtime file metadata');
    if (value.target.startsWith('/npm/') && parsed.toolchain !== 'npm') throw new Error('unselected npm file');
    if (value.target.startsWith('/python/') && parsed.toolchain !== 'python') throw new Error('unselected Python file');
    if (value.target === '/bin/node' && parsed.toolchain === 'python') throw new Error('unselected Node file');
    if (value.target === '/bin/python3' && parsed.toolchain !== 'python') throw new Error('unselected Python file');
    if (value.executable !== value.target.startsWith('/bin/')) throw new Error('unexpected executable runtime file');
    return Object.freeze({ target: value.target, sha256: value.sha256, size: Number(value.size), executable: value.executable });
  });
  if (new Set(files.map((item) => item.target)).size !== files.length) throw new Error('duplicate runtime target');
  for (const required of requiredFiles(parsed.toolchain as RuntimeManifest['toolchain'])) {
    if (!files.some((file) => file.target === required)) throw new Error(`runtime dependency missing: ${required}`);
  }
  // The byte representation itself must be canonical, preventing duplicate keys and alternate encodings.
  if (!expected.id.startsWith(`${parsed.toolchain}-`)) throw new Error('runtime reference toolchain mismatch');
  const canonical = `${canonicalJson(parsed)}\n`;
  if (Buffer.compare(Buffer.from(bytes), Buffer.from(canonical)) !== 0) throw new Error('noncanonical runtime manifest');
  return Object.freeze({
    version: 1,
    platform: 'ubuntu-noble-x64',
    toolchain: parsed.toolchain as RuntimeManifest['toolchain'],
    packages: Object.freeze(packages),
    artifacts: Object.freeze(artifacts),
    files: Object.freeze(files),
    filterDigest: parsed.filterDigest as string,
    workerDigest: parsed.workerDigest as string,
  });
}

/** Reject archive entries beyond the exact allowlist before extracting any bytes. */
export function selectRuntimeArchiveEntries(entries: readonly { name: string; type: string }[], allowlist: ReadonlySet<string>): string[] {
  const selected: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const name = entry.name.replace(/^\.\//, '');
    if (name.startsWith('/') || name.split('/').some((part) => part === '..' || part === '.')) throw new Error('archive path traversal');
    if (entry.type !== 'file') throw new Error('archive link or non-regular entry');
    if (!allowlist.has(name)) throw new Error(`unselected archive entry: ${name}`);
    if (seen.has(name)) throw new Error(`duplicate archive entry: ${name}`);
    seen.add(name);
    selected.push(name);
  }
  for (const required of allowlist) if (!seen.has(required)) throw new Error(`runtime archive file missing: ${required}`);
  return selected;
}

function requiredFiles(toolchain: RuntimeManifest['toolchain']): readonly string[] {
  switch (toolchain) {
    case 'node':
      return NODE_REQUIRED_FILES;
    case 'python':
      return ['/bin/python3', '/python/lib/python3.12/os.py', '/lib64/ld-linux-x86-64.so.2', '/lib/x86_64-linux-gnu/libc.so.6'];
    case 'npm':
      return [...NODE_REQUIRED_FILES, '/npm/bin/npm-cli.js'];
  }
}
