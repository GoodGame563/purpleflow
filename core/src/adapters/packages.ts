import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { AdapterManifest, AdapterPreview, Json } from '../model/adapters.js';
import { canonical } from './schema.js';
import { parseManifest } from './manifest.js';

const MAX_FILE = 64 * 1024 * 1024;
const hash = (bytes: Uint8Array) => crypto.createHash('sha256').update(bytes).digest('hex');
const norm = (p: string) =>
  path
    .resolve(p)
    .replace(/[\\/]+$/, '')
    .toLowerCase();
const fail = (code: string, p = ''): never => {
  throw { code, path: p };
};

function ancestorGitRoot(dir: string): string | null {
  let current = path.resolve(dir);
  while (true) {
    if (fs.existsSync(path.join(current, '.git'))) return current;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}
function inside(candidate: string, parent: string): boolean {
  const rel = path.relative(norm(parent), norm(candidate));
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}
type FileIdentity = {
  path: string;
  type: 'file' | 'directory';
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  nlink: bigint;
};
type CheckedFile = { path: string; root: string; rootReal: string; chain: FileIdentity[]; file: FileIdentity };
type DirectoryChain = { path: string; chain: FileIdentity[] };
type StagingDirectory = { path: string; identity: FileIdentity; directories: Map<string, FileIdentity> };
function identity(filePath: string, stat: fs.BigIntStats): FileIdentity {
  return {
    path: filePath,
    type: stat.isDirectory() ? 'directory' : 'file',
    dev: stat.dev,
    ino: stat.ino,
    size: stat.size,
    mtimeNs: stat.mtimeNs,
    ctimeNs: stat.ctimeNs,
    nlink: stat.nlink,
  };
}
function sameObject(expected: FileIdentity, actual: FileIdentity): boolean {
  return expected.dev === actual.dev && expected.ino === actual.ino && expected.type === actual.type;
}
function hasStableIdentity(value: FileIdentity): boolean {
  return value.dev !== 0n && value.ino !== 0n;
}
function pathEntryExists(filePath: string): boolean {
  try {
    fs.lstatSync(filePath);
    return true;
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return false;
    return fail('PACKAGE_PATH');
  }
}
function checkedPath(root: string, relative: string): CheckedFile {
  const resolvedRoot = path.resolve(root);
  let rootReal: string;
  const chain: FileIdentity[] = [];
  try {
    rootReal = fs.realpathSync(resolvedRoot);
    const rootStat = fs.lstatSync(resolvedRoot, { bigint: true });
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || norm(rootReal) !== norm(resolvedRoot)) fail('PACKAGE_PATH', `/${relative}`);
    const rootIdentity = identity(resolvedRoot, rootStat);
    if (!hasStableIdentity(rootIdentity)) fail('PACKAGE_PATH', `/${relative}`);
    chain.push(rootIdentity);
  } catch (error) {
    if ((error as { code?: string }).code === 'PACKAGE_PATH') throw error;
    fail('PACKAGE_PATH', `/${relative}`);
  }
  let current = resolvedRoot;
  const parts = relative.split(/[\\/]/);
  for (let i = 0; i < parts.length; i++) {
    current = path.join(current, parts[i]);
    let stat: fs.BigIntStats;
    try {
      stat = fs.lstatSync(current, { bigint: true });
    } catch {
      fail('PACKAGE_FILE', `/${relative}`);
    }
    const isLeaf = i === parts.length - 1;
    let real: string;
    try {
      real = fs.realpathSync(current);
    } catch {
      fail('PACKAGE_PATH', `/${relative}`);
    }
    const fileIdentity = identity(current, stat!);
    if (
      stat!.isSymbolicLink() ||
      (isLeaf ? !stat!.isFile() : !stat!.isDirectory()) ||
      !hasStableIdentity(fileIdentity) ||
      norm(real!) !== norm(current)
    )
      fail('PACKAGE_PATH', `/${relative}`);
    chain.push(fileIdentity);
  }
  const leaf = chain[chain.length - 1];
  if (!inside(current, rootReal!)) fail('PACKAGE_PATH', `/${relative}`);
  if (leaf.nlink !== 1n) fail('PACKAGE_FILE', `/${relative}`);
  return { path: current, root: resolvedRoot, rootReal: rootReal!, chain, file: leaf };
}
function verifyPathChain(checked: CheckedFile): void {
  for (const expected of checked.chain) {
    let stat: fs.BigIntStats;
    let real: string;
    try {
      stat = fs.lstatSync(expected.path, { bigint: true });
      real = fs.realpathSync(expected.path);
    } catch {
      fail('PACKAGE_CHANGED', `/${path.relative(checked.root, checked.path).replace(/\\/g, '/')}`);
    }
    const actual = identity(expected.path, stat!);
    if (
      stat!.isSymbolicLink() ||
      !sameObject(expected, actual) ||
      !hasStableIdentity(actual) ||
      (expected.type === 'directory' ? !stat!.isDirectory() : !stat!.isFile()) ||
      norm(real!) !== norm(expected.path) ||
      !inside(expected.path, checked.rootReal)
    )
      fail('PACKAGE_CHANGED', `/${path.relative(checked.root, checked.path).replace(/\\/g, '/')}`);
  }
}
function sameFileSnapshot(expected: FileIdentity, actual: FileIdentity): boolean {
  return (
    sameObject(expected, actual) &&
    expected.size === actual.size &&
    expected.mtimeNs === actual.mtimeNs &&
    expected.ctimeNs === actual.ctimeNs
  );
}
function readCheckedFile(checked: CheckedFile, maxBytes = MAX_FILE): Buffer {
  verifyPathChain(checked);
  let fd = -1;
  try {
    fd = fs.openSync(checked.path, 'r');
  } catch {
    fail('PACKAGE_CHANGED', `/${path.relative(checked.root, checked.path).replace(/\\/g, '/')}`);
  }
  try {
    let beforeStat: fs.BigIntStats;
    try {
      beforeStat = fs.fstatSync(fd, { bigint: true });
    } catch {
      fail('PACKAGE_CHANGED', `/${path.relative(checked.root, checked.path).replace(/\\/g, '/')}`);
    }
    const before = identity(checked.path, beforeStat!);
    if (!beforeStat!.isFile()) fail('PACKAGE_CHANGED', `/${path.relative(checked.root, checked.path).replace(/\\/g, '/')}`);
    if (!sameObject(checked.file, before)) fail('PACKAGE_CHANGED', `/${path.relative(checked.root, checked.path).replace(/\\/g, '/')}`);
    if (before.nlink !== 1n) fail('PACKAGE_FILE', `/${path.relative(checked.root, checked.path).replace(/\\/g, '/')}`);
    if (!sameFileSnapshot(checked.file, before))
      fail('PACKAGE_CHANGED', `/${path.relative(checked.root, checked.path).replace(/\\/g, '/')}`);
    if (before.size > BigInt(maxBytes)) fail('LIMIT');
    verifyPathChain(checked);
    const chunks: Buffer[] = [];
    let total = 0;
    while (true) {
      const requestBytes = Math.max(1, Math.min(64 * 1024, maxBytes - total + 1));
      const chunk = Buffer.allocUnsafe(requestBytes);
      let count = 0;
      try {
        count = fs.readSync(fd, chunk, 0, requestBytes, null);
      } catch {
        fail('PACKAGE_CHANGED', `/${path.relative(checked.root, checked.path).replace(/\\/g, '/')}`);
      }
      if (count === 0) break;
      if (total + count > maxBytes) fail('LIMIT');
      chunks.push(chunk.subarray(0, count));
      total += count;
    }
    let afterStat: fs.BigIntStats;
    try {
      afterStat = fs.fstatSync(fd, { bigint: true });
    } catch {
      fail('PACKAGE_CHANGED', `/${path.relative(checked.root, checked.path).replace(/\\/g, '/')}`);
    }
    const after = identity(checked.path, afterStat!);
    if (!afterStat!.isFile()) fail('PACKAGE_CHANGED', `/${path.relative(checked.root, checked.path).replace(/\\/g, '/')}`);
    verifyPathChain(checked);
    if (after.nlink !== 1n) fail('PACKAGE_FILE', `/${path.relative(checked.root, checked.path).replace(/\\/g, '/')}`);
    if (!sameFileSnapshot(before, after) || BigInt(total) !== after.size)
      fail('PACKAGE_CHANGED', `/${path.relative(checked.root, checked.path).replace(/\\/g, '/')}`);
    return Buffer.concat(chunks, total);
  } finally {
    if (fd >= 0) {
      try {
        fs.closeSync(fd);
      } catch {
        fail('PACKAGE_CHANGED', `/${path.relative(checked.root, checked.path).replace(/\\/g, '/')}`);
      }
    }
  }
}
function runtimeInfo(
  runtime: AdapterManifest['runtime'],
  runtimePath: string | null,
  entryFile: string,
): { path: string | null; bytes: Buffer | null } {
  if (runtime === 'native') {
    if (runtimePath !== null || !entryFile.toLowerCase().endsWith('.exe')) fail('RUNTIME', '/runtime');
    return { path: null, bytes: null };
  }
  if (!runtimePath || !path.isAbsolute(runtimePath)) fail('RUNTIME', '/runtimePath');
  const chosenPath = runtimePath as string;
  let real = '';
  let stat: fs.Stats | null = null;
  try {
    real = fs.realpathSync(chosenPath);
    stat = fs.lstatSync(chosenPath);
  } catch {
    fail('RUNTIME', '/runtimePath');
  }
  if (stat!.isSymbolicLink() || norm(real) !== norm(chosenPath) || !stat!.isFile() || stat!.nlink > 1 || !/\.(?:exe)$/i.test(chosenPath))
    fail('RUNTIME', '/runtimePath');
  const expected = runtime === 'node' ? 'node.exe' : 'python.exe';
  if (path.basename(chosenPath).toLowerCase() !== expected) fail('RUNTIME', '/runtimePath');
  return {
    path: chosenPath,
    bytes: readCheckedFile(checkedPath(path.dirname(chosenPath), path.basename(chosenPath)), Number.MAX_SAFE_INTEGER),
  };
}

function inspectAt(directory: string, runtimePath: string | null, dataDir: string): AdapterPreview {
  const root = path.resolve(directory);
  let rootReal: string;
  try {
    rootReal = fs.realpathSync(root);
  } catch {
    fail('PACKAGE_PATH');
  }
  if (norm(rootReal!) !== norm(root)) fail('PACKAGE_PATH');
  const gitRoot = ancestorGitRoot(rootReal!);
  if (gitRoot) fail('PACKAGE_IN_GIT');
  let manifestBytes: Uint8Array = new Uint8Array(0);
  try {
    const file = checkedPath(root, 'adapter.json');
    manifestBytes = readCheckedFile(file, 256 * 1024);
  } catch (e) {
    if ((e as { code?: string }).code) throw e;
    fail('MANIFEST', '/adapter.json');
  }
  const manifest = parseManifest(manifestBytes);
  const files: Array<{ path: string; sha256: string }> = [];
  let total = manifestBytes.byteLength;
  for (const relative of [...manifest.files].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    const file = checkedPath(root, relative);
    total += Number(file.file.size);
    if (total > MAX_FILE) fail('LIMIT', `/files/${relative}`);
    const bytes = readCheckedFile(file);
    files.push({ path: relative.replace(/\\/g, '/'), sha256: hash(bytes) });
  }
  const entry = files.find((f) => f.path === manifest.entry.replace(/\\/g, '/'));
  if (!entry) fail('PACKAGE_FILE', '/entry');
  if (manifest.runtime === 'native') {
    const executable = readCheckedFile(checkedPath(root, manifest.entry));
    if (executable.length < 2 || executable[0] !== 0x4d || executable[1] !== 0x5a) fail('RUNTIME', '/entry');
  }
  const rt = runtimeInfo(manifest.runtime, runtimePath, manifest.entry);
  const manifestHash = hash(manifestBytes);
  const runtimeHash = rt.bytes ? hash(rt.bytes) : null;
  const digestInput: Json = [['manifest', manifestHash], ['runtime', rt.path, runtimeHash], ...files.map((f) => [f.path, f.sha256])];
  const digest = hash(Buffer.from(canonical(digestInput), 'utf8'));
  return { manifest, directory: rootReal!, dataDir: path.resolve(dataDir), runtimePath: rt.path, fileHashes: files, runtimeHash, digest };
}

export async function inspect(
  directory: string,
  runtimePath: string | null,
  dataDir = path.join(os.tmpdir(), 'purpleflow-adapters-data'),
): Promise<AdapterPreview> {
  return inspectAt(directory, runtimePath, dataDir);
}

/** Copy only pinned package files to a digest-named directory, rechecking the source and published bytes. */
export async function install(preview: AdapterPreview): Promise<string> {
  const fresh = inspectAt(preview.directory, preview.runtimePath, preview.dataDir);
  if (fresh.digest !== preview.digest) fail('PACKAGE_CHANGED');
  if (ancestorGitRoot(path.resolve(preview.dataDir))) fail('PACKAGE_DATA_IN_GIT');
  const packageRoot = ensurePackageRoot(preview.dataDir);
  const targetRoot = packageRoot.path;
  const finalDir = path.join(targetRoot, preview.digest);
  verifyDirectoryChain(packageRoot);
  if (pathEntryExists(finalDir)) {
    verifyInstalled(finalDir, preview);
    preview.installedPath = finalDir;
    return preview.digest;
  }
  const tempDir = path.join(targetRoot, `.install-${crypto.randomUUID()}`);
  let staging: StagingDirectory | null = null;
  let published = false;
  try {
    verifyDirectoryChain(packageRoot);
    fs.mkdirSync(tempDir);
    staging = captureStagingDirectory(tempDir, packageRoot);
    const manifestBytes = readCheckedFile(checkedPath(preview.directory, 'adapter.json'), 256 * 1024);
    if (canonical(parseManifest(manifestBytes) as unknown as Json) !== canonical(preview.manifest as unknown as Json))
      fail('PACKAGE_CHANGED', '/manifest');
    writeStagedFile(staging, packageRoot, 'adapter.json', manifestBytes, hash(manifestBytes));
    for (const entry of preview.fileHashes) {
      const bytes = readCheckedFile(checkedPath(preview.directory, entry.path));
      if (hash(bytes) !== entry.sha256) fail('PACKAGE_CHANGED', `/${entry.path}`);
      writeStagedFile(staging, packageRoot, entry.path, bytes, entry.sha256);
    }
    verifyInstalled(tempDir, preview);
    for (const file of listFiles(tempDir)) fs.chmodSync(file, 0o444);
    verifyStagingDirectory(staging, packageRoot);
    if (pathEntryExists(finalDir)) fail('PACKAGE_CHANGED');
    fs.renameSync(tempDir, finalDir);
    published = true;
    verifyMovedStagingDirectory(staging, finalDir, packageRoot);
    verifyInstalled(finalDir, preview);
    preview.installedPath = finalDir;
    return preview.digest;
  } catch (e) {
    if (staging) removeOwnStagingDirectory(staging, published ? finalDir : staging.path, packageRoot);
    throw e;
  }
}

function ensurePackageRoot(dataDir: string): DirectoryChain {
  const profile = path.resolve(dataDir);
  if (ancestorGitRoot(profile)) fail('PACKAGE_DATA_IN_GIT');
  const chain: FileIdentity[] = [];
  const volumeRoot = path.parse(profile).root;
  let current = volumeRoot;
  let rootStat: fs.BigIntStats;
  try {
    rootStat = fs.lstatSync(current, { bigint: true });
  } catch {
    fail('PACKAGE_PATH');
  }
  let volumeReal: string;
  try {
    volumeReal = fs.realpathSync(current);
  } catch {
    fail('PACKAGE_PATH');
  }
  if (!rootStat!.isDirectory() || rootStat!.isSymbolicLink() || norm(volumeReal!) !== norm(current)) fail('PACKAGE_PATH');
  const volumeIdentity = identity(current, rootStat!);
  if (!hasStableIdentity(volumeIdentity)) fail('PACKAGE_PATH');
  chain.push(volumeIdentity);
  const profileParts = path.relative(volumeRoot, profile).split(path.sep).filter(Boolean);
  for (const part of profileParts) {
    const next = path.join(current, part);
    verifyDirectoryChain({ path: current, chain: [...chain] });
    if (!fs.existsSync(next)) {
      try {
        fs.mkdirSync(next);
      } catch {
        fail('PACKAGE_PATH');
      }
    }
    let stat: fs.BigIntStats;
    let real: string;
    try {
      stat = fs.lstatSync(next, { bigint: true });
      real = fs.realpathSync(next);
    } catch {
      fail('PACKAGE_PATH');
    }
    if (!stat!.isDirectory() || stat!.isSymbolicLink() || norm(real!) !== norm(next)) fail('PACKAGE_PATH');
    const nextIdentity = identity(next, stat!);
    if (!hasStableIdentity(nextIdentity)) fail('PACKAGE_PATH');
    chain.push(nextIdentity);
    current = next;
  }
  if (norm(current) !== norm(profile)) fail('PACKAGE_PATH');
  let profileReal = '';
  try {
    profileReal = fs.realpathSync(profile);
  } catch {
    fail('PACKAGE_PATH');
  }
  if (ancestorGitRoot(profileReal)) fail('PACKAGE_DATA_IN_GIT');
  const profileRoot = { path: profile, chain: [...chain] };
  verifyDirectoryChain(profileRoot);
  for (const part of ['adapters', 'packages']) {
    const next = path.join(current, part);
    verifyDirectoryChain({ path: current, chain: [...chain] });
    if (!fs.existsSync(next)) {
      try {
        fs.mkdirSync(next);
      } catch {
        fail('PACKAGE_PATH');
      }
    }
    let stat: fs.BigIntStats | null = null;
    let real = '';
    try {
      stat = fs.lstatSync(next, { bigint: true });
      real = fs.realpathSync(next);
    } catch {
      fail('PACKAGE_PATH');
    }
    if (!stat!.isDirectory() || stat!.isSymbolicLink() || norm(real) !== norm(next) || !inside(real, profileReal)) fail('PACKAGE_PATH');
    if (ancestorGitRoot(real)) fail('PACKAGE_DATA_IN_GIT');
    const nextIdentity = identity(next, stat!);
    if (!hasStableIdentity(nextIdentity)) fail('PACKAGE_PATH');
    chain.push(nextIdentity);
    current = next;
  }
  return { path: current, chain };
}

function verifyDirectoryChain(root: DirectoryChain): void {
  for (const expected of root.chain) {
    let stat: fs.BigIntStats;
    let real: string;
    try {
      stat = fs.lstatSync(expected.path, { bigint: true });
      real = fs.realpathSync(expected.path);
    } catch {
      fail('PACKAGE_PATH');
    }
    if (
      stat!.isSymbolicLink() ||
      !stat!.isDirectory() ||
      !hasStableIdentity(identity(expected.path, stat!)) ||
      !sameObject(expected, identity(expected.path, stat!)) ||
      norm(real!) !== norm(expected.path)
    )
      fail('PACKAGE_PATH');
  }
  if (ancestorGitRoot(root.path)) fail('PACKAGE_DATA_IN_GIT');
}

function captureStagingDirectory(directory: string, packageRoot: DirectoryChain): StagingDirectory {
  verifyDirectoryChain(packageRoot);
  let stat: fs.BigIntStats;
  let real: string;
  try {
    stat = fs.lstatSync(directory, { bigint: true });
    real = fs.realpathSync(directory);
  } catch {
    fail('PACKAGE_PATH');
  }
  if (!stat!.isDirectory() || stat!.isSymbolicLink() || norm(real!) !== norm(directory)) fail('PACKAGE_PATH');
  const rootIdentity = identity(directory, stat!);
  if (!inside(directory, packageRoot.path) || !hasStableIdentity(rootIdentity)) fail('PACKAGE_PATH');
  return { path: directory, identity: rootIdentity, directories: new Map([[directory, rootIdentity]]) };
}

function verifyStagingDirectory(staging: StagingDirectory, packageRoot: DirectoryChain): void {
  verifyDirectoryChain(packageRoot);
  for (const expected of staging.directories.values()) {
    let stat: fs.BigIntStats;
    let real: string;
    try {
      stat = fs.lstatSync(expected.path, { bigint: true });
      real = fs.realpathSync(expected.path);
    } catch {
      fail('PACKAGE_CHANGED');
    }
    if (
      !stat!.isDirectory() ||
      stat!.isSymbolicLink() ||
      !hasStableIdentity(identity(expected.path, stat!)) ||
      !sameObject(expected, identity(expected.path, stat!)) ||
      norm(real!) !== norm(expected.path) ||
      !inside(expected.path, staging.path)
    )
      fail('PACKAGE_CHANGED');
  }
}

function writeStagedFile(
  staging: StagingDirectory,
  packageRoot: DirectoryChain,
  relative: string,
  bytes: Buffer,
  expectedHash: string,
): void {
  verifyStagingDirectory(staging, packageRoot);
  const parts = relative.split(/[\\/]/);
  let directory = staging.path;
  for (const part of parts.slice(0, -1)) {
    directory = path.join(directory, part);
    if (!staging.directories.has(directory)) {
      verifyStagingDirectory(staging, packageRoot);
      try {
        fs.mkdirSync(directory);
      } catch {
        fail('PACKAGE_CHANGED', `/${relative}`);
      }
      let stat: fs.BigIntStats;
      let real: string;
      try {
        stat = fs.lstatSync(directory, { bigint: true });
        real = fs.realpathSync(directory);
      } catch {
        fail('PACKAGE_CHANGED', `/${relative}`);
      }
      if (
        !stat!.isDirectory() ||
        stat!.isSymbolicLink() ||
        !hasStableIdentity(identity(directory, stat!)) ||
        norm(real!) !== norm(directory)
      )
        fail('PACKAGE_CHANGED', `/${relative}`);
      staging.directories.set(directory, identity(directory, stat!));
      verifyStagingDirectory(staging, packageRoot);
    }
  }
  verifyStagingDirectory(staging, packageRoot);
  const destination = path.join(directory, parts[parts.length - 1]);
  try {
    fs.writeFileSync(destination, bytes, { flag: 'wx' });
  } catch {
    fail('PACKAGE_CHANGED', `/${relative}`);
  }
  verifyStagingDirectory(staging, packageRoot);
  if (hash(readCheckedFile(checkedPath(staging.path, relative))) !== expectedHash) fail('PACKAGE_CHANGED', `/${relative}`);
}

function verifyMovedStagingDirectory(staging: StagingDirectory, destination: string, packageRoot: DirectoryChain): void {
  verifyDirectoryChain(packageRoot);
  let stat: fs.BigIntStats;
  let real: string;
  try {
    stat = fs.lstatSync(destination, { bigint: true });
    real = fs.realpathSync(destination);
  } catch {
    fail('PACKAGE_CHANGED');
  }
  if (
    !stat!.isDirectory() ||
    stat!.isSymbolicLink() ||
    !hasStableIdentity(identity(destination, stat!)) ||
    !sameObject(staging.identity, identity(destination, stat!)) ||
    norm(real!) !== norm(destination) ||
    !inside(destination, packageRoot.path)
  )
    fail('PACKAGE_CHANGED');
}

function removeOwnStagingDirectory(staging: StagingDirectory, directory: string, packageRoot: DirectoryChain): void {
  try {
    verifyDirectoryChain(packageRoot);
    const stat = fs.lstatSync(directory, { bigint: true });
    if (
      stat.isDirectory() &&
      !stat.isSymbolicLink() &&
      hasStableIdentity(identity(directory, stat)) &&
      sameObject(staging.identity, identity(directory, stat)) &&
      norm(fs.realpathSync(directory)) === norm(directory)
    )
      fs.rmSync(directory, { recursive: true, force: true });
  } catch {
    // Keep an unverified path; never recursively clean a path whose identity changed.
  }
}

function listFiles(root: string): string[] {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(root);
  } catch {
    fail('PACKAGE_PATH');
  }
  if (stat!.isSymbolicLink() || norm(fs.realpathSync(root)) !== norm(root)) fail('PACKAGE_PATH');
  if (stat!.isDirectory()) return fs.readdirSync(root).flatMap((name) => listFiles(path.join(root, name)));
  if (!stat!.isFile() || stat!.nlink > 1) fail('PACKAGE_FILE');
  return [root];
}
function verifyInstalled(directory: string, preview: AdapterPreview) {
  const rootStat = fs.lstatSync(directory);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || norm(fs.realpathSync(directory)) !== norm(directory)) fail('PACKAGE_PATH');
  const manifest = parseManifest(readCheckedFile(checkedPath(directory, 'adapter.json'), 256 * 1024));
  if (canonical(manifest as unknown as Json) !== canonical(preview.manifest as unknown as Json)) fail('PACKAGE_CHANGED', '/manifest');
  for (const entry of preview.fileHashes) {
    const p = checkedPath(directory, entry.path);
    if (hash(readCheckedFile(p)) !== entry.sha256) fail('PACKAGE_CHANGED', `/${entry.path}`);
  }
  const expected = new Set(['adapter.json', ...preview.fileHashes.map((x) => x.path.replace(/\\/g, '/'))]);
  const actual = listFiles(directory).map((p) => path.relative(directory, p).replace(/\\/g, '/'));
  if (actual.length !== expected.size || actual.some((p) => !expected.has(p))) fail('PACKAGE_CHANGED', '/files');
  if (manifest.id !== preview.manifest.id || manifest.version !== preview.manifest.version) fail('PACKAGE_CHANGED', '/manifest');
  if (inspectAt(directory, preview.runtimePath, preview.dataDir).digest !== preview.digest) fail('PACKAGE_CHANGED');
}

export function verifyInstalledPackage(preview: AdapterPreview): void {
  if (!preview.installedPath) fail('PACKAGE_CHANGED');
  verifyInstalled(preview.installedPath as string, preview);
}

/** Host-only bounded metadata read using the same installed-file identity checks.
 * This validates this declared file, not execution readiness of the whole package. */
export function readPinnedInstalledFile(preview: AdapterPreview, relative: string, maxBytes: number): Buffer {
  if (!preview.installedPath || !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_FILE) fail('PACKAGE_FILE');
  if (!preview.manifest.files.includes(relative)) fail('PACKAGE_FILE');
  const expected = preview.fileHashes.find((file) => file.path === relative);
  if (!expected) fail('PACKAGE_FILE');
  const bytes = readCheckedFile(checkedPath(preview.installedPath!, relative), maxBytes);
  if (hash(bytes) !== expected!.sha256) fail('PACKAGE_CHANGED');
  return bytes;
}
