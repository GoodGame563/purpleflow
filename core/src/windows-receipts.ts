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

function assertOutsideGitAncestors(value: string): void {
  let current = path.resolve(value);
  while (true) {
    try {
      fs.lstatSync(path.join(current, '.git'));
      throw new Error('OWNER_UNAVAILABLE');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const parent = path.dirname(current);
    if (parent === current) return;
    current = parent;
  }
}

function parseReceipt(text: string): unknown {
  let i = 0;
  const ws = () => {
    while (text[i] === ' ' || text[i] === '\t' || text[i] === '\r' || text[i] === '\n') i++;
  };
  const fail = (): never => {
    throw new Error('invalid receipt');
  };
  const string = (): string => {
    const start = i;
    if (text[i++] !== '"') return fail();
    while (i < text.length) {
      const c = text[i++]!;
      if (c === '"') return JSON.parse(text.slice(start, i)) as string;
      if (c < ' ') return fail();
      if (c === '\\') {
        if (i >= text.length) return fail();
        if (text[i++] === 'u') for (let n = 0; n < 4; n++) if (!/[0-9a-f]/i.test(text[i++] ?? '')) return fail();
      }
    }
    return fail();
  };
  const value = (): void => {
    ws();
    if (text[i] === '{') {
      i++;
      ws();
      const keys = new Set<string>();
      if (text[i] === '}') {
        i++;
        return;
      }
      while (true) {
        ws();
        if (text[i] !== '"') fail();
        const key = string();
        if (keys.has(key)) fail();
        keys.add(key);
        ws();
        if (text[i++] !== ':') fail();
        value();
        ws();
        if (text[i] === '}') {
          i++;
          return;
        }
        if (text[i++] !== ',') fail();
      }
    }
    if (text[i] === '[') {
      i++;
      ws();
      if (text[i] === ']') {
        i++;
        return;
      }
      while (true) {
        value();
        ws();
        if (text[i] === ']') {
          i++;
          return;
        }
        if (text[i++] !== ',') fail();
      }
    }
    if (text[i] === '"') {
      string();
      return;
    }
    for (const literal of ['true', 'false', 'null'])
      if (text.startsWith(literal, i)) {
        i += literal.length;
        return;
      }
    const number = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(i));
    if (number) {
      i += number[0].length;
      return;
    }
    fail();
  };
  value();
  ws();
  if (i !== text.length) fail();
  return JSON.parse(text) as unknown;
}

/** Construct the trusted local owner port from the profile's private data directory. */
export function createLocalOwnerPort(dataDir: string, profileId: string, binary: OwnerBinary): LocalOwnerPort {
  if (!validId(profileId) || !path.isAbsolute(dataDir) || !path.isAbsolute(binary.exe) || !/^[0-9a-f]{64}$/.test(binary.sha256))
    throw new Error('OWNER_UNAVAILABLE');
  const absoluteDataDir = path.resolve(dataDir);
  assertOutsideGitAncestors(absoluteDataDir);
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
    assertOutsideGitAncestors(normalizedRoot);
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
        const bytes = fs.readFileSync(file);
        const value: unknown = parseReceipt(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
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
