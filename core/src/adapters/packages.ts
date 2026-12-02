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
function checkedPath(root: string, relative: string): string {
  const parts = relative.split(/[\\/]/);
  let current = root;
  for (const part of parts) {
    current = path.join(current, part);
    let st: fs.Stats | null = null;
    try {
      st = fs.lstatSync(current);
    } catch {
      fail('PACKAGE_FILE', `/${relative}`);
    }
    if (st!.isSymbolicLink() || norm(fs.realpathSync(current)) !== norm(current)) fail('PACKAGE_PATH', `/${relative}`);
  }
  const rootReal = norm(fs.realpathSync(root));
  if (!inside(current, rootReal)) fail('PACKAGE_PATH', `/${relative}`);
  const st = fs.lstatSync(current);
  if (!st.isFile() || st.nlink > 1) fail('PACKAGE_FILE', `/${relative}`);
  return current;
}
function readCheckedFile(file: string, maxBytes = MAX_FILE): Buffer {
  let fd = -1;
  try {
    fd = fs.openSync(file, 'r');
  } catch {
    fail('PACKAGE_FILE');
  }
  try {
    const before = fs.fstatSync(fd);
    if (!before.isFile() || before.nlink > 1) fail('PACKAGE_FILE');
    if (before.size > maxBytes) fail('LIMIT');
    const bytes = fs.readFileSync(fd);
    const after = fs.fstatSync(fd);
    if (
      !after.isFile() ||
      after.nlink > 1 ||
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== bytes.byteLength ||
      after.size !== bytes.byteLength ||
      before.mtimeMs !== after.mtimeMs
    )
      fail('PACKAGE_CHANGED');
    return bytes;
  } finally {
    if (fd >= 0) fs.closeSync(fd);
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
  return { path: chosenPath, bytes: readCheckedFile(chosenPath, Number.MAX_SAFE_INTEGER) };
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
    const p = checkedPath(root, 'adapter.json');
    manifestBytes = readCheckedFile(p, 256 * 1024);
  } catch (e) {
    if ((e as { code?: string }).code) throw e;
    fail('MANIFEST', '/adapter.json');
  }
  const manifest = parseManifest(manifestBytes);
  const files: Array<{ path: string; sha256: string }> = [];
  let total = manifestBytes.byteLength;
  for (const relative of [...manifest.files].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    const p = checkedPath(root, relative);
    const stBefore = fs.statSync(p);
    total += stBefore.size;
    if (total > MAX_FILE) fail('LIMIT', `/files/${relative}`);
    const bytes = readCheckedFile(p);
    if (stBefore.size !== bytes.byteLength || fs.statSync(p).mtimeMs !== stBefore.mtimeMs) fail('PACKAGE_CHANGED', `/${relative}`);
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
  const targetRoot = path.join(preview.dataDir, 'adapters', 'packages');
  const finalDir = path.join(targetRoot, preview.digest);
  if (ancestorGitRoot(path.resolve(preview.dataDir))) fail('PACKAGE_DATA_IN_GIT');
  ensurePackageRoot(preview.dataDir);
  if (fs.existsSync(finalDir)) {
    verifyInstalled(finalDir, preview);
    preview.installedPath = finalDir;
    return preview.digest;
  }
  const tempDir = path.join(targetRoot, `.install-${crypto.randomUUID()}`);
  fs.mkdirSync(tempDir);
  try {
    fs.writeFileSync(path.join(tempDir, 'adapter.json'), readCheckedFile(checkedPath(preview.directory, 'adapter.json'), 256 * 1024), {
      flag: 'wx',
    });
    for (const entry of preview.fileHashes) {
      const source = checkedPath(preview.directory, entry.path);
      const dest = path.join(tempDir, ...entry.path.split('/'));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(source, dest, fs.constants.COPYFILE_EXCL);
      if (hash(readCheckedFile(checkedPath(tempDir, entry.path))) !== entry.sha256) fail('PACKAGE_CHANGED', `/${entry.path}`);
    }
    verifyInstalled(tempDir, preview);
    for (const file of listFiles(tempDir)) fs.chmodSync(file, 0o444);
    ensurePackageRoot(preview.dataDir);
    fs.renameSync(tempDir, finalDir);
    verifyInstalled(finalDir, preview);
    preview.installedPath = finalDir;
    return preview.digest;
  } catch (e) {
    fs.rmSync(tempDir, { recursive: true, force: true });
    throw e;
  }
}

function ensurePackageRoot(dataDir: string): string {
  const profile = path.resolve(dataDir);
  fs.mkdirSync(profile, { recursive: true });
  const profileStat = fs.lstatSync(profile);
  const profileReal = fs.realpathSync(profile);
  if (!profileStat.isDirectory() || profileStat.isSymbolicLink() || norm(profileReal) !== norm(profile)) fail('PACKAGE_PATH');
  if (ancestorGitRoot(profileReal)) fail('PACKAGE_DATA_IN_GIT');
  let current = profile;
  for (const part of ['adapters', 'packages']) {
    current = path.join(current, part);
    if (!fs.existsSync(current)) fs.mkdirSync(current);
    const stat = fs.lstatSync(current);
    const real = fs.realpathSync(current);
    if (!stat.isDirectory() || stat.isSymbolicLink() || norm(real) !== norm(current) || !inside(real, profileReal)) fail('PACKAGE_PATH');
    if (ancestorGitRoot(real)) fail('PACKAGE_DATA_IN_GIT');
  }
  return current;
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
