import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export type OwnerBinary = Readonly<{ exe: string; sha256: string }>;
export type StopRef = Readonly<{ profileId: string; attemptId: string; ownerId: string }>;
export type ReceiptTarget = Readonly<{ root: string; ref: StopRef }>;
export type OwnedLaunch = Readonly<{ binary: OwnerBinary; target: ReceiptTarget; beforeSpawn: () => void }>;
export type StopProof = 'verified' | 'unverified';
export interface LocalOwnerPort {
  prepare(): Readonly<{ binary: OwnerBinary; target: ReceiptTarget }>;
  lookup(ref: StopRef): StopProof;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ZERO = '00000000-0000-0000-0000-000000000000';
function validId(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value) && value !== ZERO;
}
function validRef(value: unknown): value is StopRef {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const ref = value as Record<string, unknown>;
  return Object.keys(ref).length === 3 && validId(ref.profileId) && validId(ref.attemptId) && validId(ref.ownerId);
}
function sameRef(a: StopRef, b: StopRef): boolean {
  return a.profileId === b.profileId && a.attemptId === b.attemptId && a.ownerId === b.ownerId;
}

/** Construct the trusted local owner port from the profile's private data directory. */
export function createLocalOwnerPort(dataDir: string, profileId: string, binary: OwnerBinary): LocalOwnerPort {
  if (!validId(profileId) || !path.isAbsolute(dataDir) || !path.isAbsolute(binary.exe) || !/^[0-9a-f]{64}$/.test(binary.sha256))
    throw new Error('OWNER_UNAVAILABLE');
  const absoluteDataDir = path.resolve(dataDir);
  if (fs.realpathSync.native(absoluteDataDir) !== absoluteDataDir) throw new Error('OWNER_UNAVAILABLE');
  const adaptersDir = path.join(absoluteDataDir, 'adapters');
  if (fs.existsSync(adaptersDir) && fs.lstatSync(adaptersDir).isSymbolicLink()) throw new Error('OWNER_UNAVAILABLE');
  const root = path.join(adaptersDir, 'local-stops');
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const rootStat = fs.lstatSync(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error('OWNER_UNAVAILABLE');
  const normalizedRoot = fs.realpathSync.native(root);
  if (normalizedRoot !== path.resolve(root)) throw new Error('OWNER_UNAVAILABLE');
  const assertRoot = () => {
    const stat = fs.lstatSync(normalizedRoot);
    if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync.native(normalizedRoot) !== normalizedRoot)
      throw new Error('OWNER_UNAVAILABLE');
  };

  return {
    prepare() {
      assertRoot();
      const ref = Object.freeze({ profileId, attemptId: randomUUID(), ownerId: randomUUID() });
      const finalPath = path.join(normalizedRoot, `${ref.attemptId}.json`);
      try {
        fs.lstatSync(finalPath);
        throw new Error('OWNER_UNAVAILABLE');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      return Object.freeze({ binary: Object.freeze({ ...binary }), target: Object.freeze({ root: normalizedRoot, ref }) });
    },
    lookup(ref) {
      if (!validRef(ref) || ref.profileId !== profileId) return 'unverified';
      try {
        assertRoot();
        const entries = fs.readdirSync(normalizedRoot);
        if (entries.some((name) => name.startsWith(`.${ref.attemptId}.`) && name.endsWith('.tmp'))) return 'unverified';
        const file = path.join(normalizedRoot, `${ref.attemptId}.json`);
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) return 'unverified';
        const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!value || typeof value !== 'object' || Array.isArray(value)) return 'unverified';
        const obj = value as Record<string, unknown>;
        if (Object.keys(obj).sort().join(',') !== 'attemptId,localStop,ownerId,profileId,version') return 'unverified';
        const actual = { attemptId: obj.attemptId, ownerId: obj.ownerId, profileId: obj.profileId };
        return obj.version === 1 && obj.localStop === 'verified' && validRef(actual) && sameRef(actual, ref) ? 'verified' : 'unverified';
      } catch {
        return 'unverified';
      }
    },
  };
}

/** Internal helper used by tests to validate the binary at each launch. */
export function ownerBinaryMatches(binary: OwnerBinary): boolean {
  try {
    const stat = fs.lstatSync(binary.exe);
    if (!stat.isFile() || stat.isSymbolicLink()) return false;
    return createHash('sha256').update(fs.readFileSync(binary.exe)).digest('hex') === binary.sha256;
  } catch {
    return false;
  }
}
