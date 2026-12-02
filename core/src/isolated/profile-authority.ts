import { randomBytes } from 'node:crypto';
import path from 'node:path';
import {
  createProbeProfile,
  isProfileCleanupOnlyAllowed,
  nodeProfileServices,
  type ProfileServices,
  type ProfileSpawn,
  type ProfileWriter,
} from './profile-writer.js';
import { createWindowsProfileInspector, type DirIdentity, type WindowsProfileInspector } from './windows-profile-authority.js';

type CodexInstall = Readonly<{ executable: string; sha256: string }>;
type ProtectedPaths = Readonly<{ customCodex?: string; projects: readonly string[] }>;

/** Internal Core bootstrap provider. The renderer never supplies paths, CLI arguments, or executable identity. */
export type CoreProfileBootstrap = Readonly<{
  inspectorSha256: string;
  codexInstallation(): Promise<CodexInstall>;
  protectedPaths(): Promise<ProtectedPaths>;
}>;

type TestAdapters = Readonly<{ spawn?: ProfileSpawn; envSource?: NodeJS.ProcessEnv }>;

export type IssuedProfileWriter = ProfileWriter;

type BaseRegistration = {
  nonce: string;
  purpose: 'offline-codex-check';
  path: string;
  parentPath: string;
  identity: DirIdentity;
  parentIdentity: DirIdentity;
  markerText: string;
  writer: ProfileWriter;
  services: ProfileServices;
  state: 'ready' | 'disposed' | 'failed';
  queue: Promise<void>;
  cleanupPermitted: boolean;
  cleanupAttempted: boolean;
};

const roots = new Map<string, BaseRegistration>();
const OWNER_MARKER = '.harness-profile-base-owner';
const HEX = /^[a-f\d]{64}$/;

function normalized(p: typeof path.win32, value: string): string {
  return p
    .resolve(value)
    .replace(/[\\/]+$/, '')
    .toLowerCase();
}
function contains(p: typeof path.win32, parent: string, child: string): boolean {
  const rel = p.relative(normalized(p, parent), normalized(p, child));
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + p.sep) && !p.isAbsolute(rel));
}
function intersects(p: typeof path.win32, a: string, b: string): boolean {
  return contains(p, a, b) || contains(p, b, a);
}
function sameIdentity(a: DirIdentity, b: DirIdentity): boolean {
  return (
    a.sid === b.sid &&
    normalized(path.win32, a.canonicalPath) === normalized(path.win32, b.canonicalPath) &&
    a.volume === b.volume &&
    a.fileId === b.fileId
  );
}
function assertTargetIsNotProtected(
  target: string,
  known: { profile: string; localAppData: string },
  protectedPaths: ProtectedPaths,
): void {
  const p = path.win32;
  const primaryCodex = p.join(known.profile, '.codex');
  const candidates = [primaryCodex, protectedPaths.customCodex, ...protectedPaths.projects].filter((x): x is string => !!x);
  if (
    candidates.some((candidate) => intersects(p, target, candidate)) ||
    !contains(p, known.profile, target) ||
    !contains(p, known.localAppData, target)
  )
    throw new Error('PROFILE_PATH_DENIED');
  if (!contains(p, known.localAppData, target) || normalized(p, p.dirname(target)) !== normalized(p, known.localAppData))
    throw new Error('PROFILE_PATH_DENIED');
}

async function verifyBaseRegistration(inspector: WindowsProfileInspector, owner: BaseRegistration, cleanupOnly = false): Promise<void> {
  const stateOkay = owner.state === 'ready' || (cleanupOnly && owner.state === 'failed');
  if (!stateOkay || roots.get(owner.nonce) !== owner) throw new Error('PROFILE_NOT_OWNED');
  const actual = await inspector.check(owner.path, 'private');
  if (!sameIdentity(actual, owner.identity)) throw new Error('PROFILE_IDENTITY_CHANGED');
  const parent = await inspector.check(owner.parentPath, 'ancestor');
  if (!sameIdentity(parent, owner.parentIdentity)) throw new Error('PROFILE_PARENT_IDENTITY_CHANGED');
  const marker = await owner.services.fs.readFile(path.win32.join(owner.path, OWNER_MARKER)).catch(() => {
    throw new Error('PROFILE_MARKER_MISSING');
  });
  if (marker !== owner.markerText) throw new Error('PROFILE_MARKER_MISMATCH');
}

async function assertBaseOwned(inspector: WindowsProfileInspector, owner: BaseRegistration): Promise<void> {
  return verifyBaseRegistration(inspector, owner);
}

function enqueue<T>(owner: BaseRegistration, operation: () => Promise<T>): Promise<T> {
  const result = owner.queue.then(operation, operation);
  owner.queue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

function failed(): Error {
  return new Error('PROFILE_FAILED');
}

function wrappedOperation<T>(inspector: WindowsProfileInspector, owner: BaseRegistration, operation: () => Promise<T>): Promise<T> {
  return enqueue(owner, async () => {
    if (owner.state !== 'ready') throw failed();
    let baseChecked = false;
    try {
      await assertBaseOwned(inspector, owner);
      baseChecked = true;
      const result = await operation();
      await assertBaseOwned(inspector, owner);
      return result;
    } catch (error) {
      const cleanupOnly = baseChecked && isProfileCleanupOnlyAllowed(error);
      owner.state = 'failed';
      owner.cleanupPermitted = false;
      owner.cleanupAttempted = false;
      if (cleanupOnly) {
        try {
          await verifyBaseRegistration(inspector, owner, true);
          owner.cleanupPermitted = true;
        } catch {
          owner.cleanupPermitted = false;
        }
      }
      throw error;
    }
  });
}

async function writeMarker(services: ProfileServices, markerPath: string, text: string): Promise<void> {
  const handle = await services.fs.openNew(markerPath, 0o600);
  try {
    await handle.writeFile(text, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function wrapWriter(inspector: WindowsProfileInspector, owner: BaseRegistration): IssuedProfileWriter {
  const issued: ProfileWriter = {
    bundled() {
      return wrappedOperation(inspector, owner, () => owner.writer.bundled());
    },
    writeNew(name, text) {
      return wrappedOperation(inspector, owner, () => owner.writer.writeNew(name, text));
    },
    startProbe(effort) {
      return wrappedOperation(inspector, owner, () => owner.writer.startProbe(effort));
    },
    dispose() {
      return enqueue(owner, async () => {
        if (owner.state === 'disposed') return;
        const cleanupOnly = owner.state === 'failed' && owner.cleanupPermitted && !owner.cleanupAttempted;
        if (owner.state !== 'ready' && !cleanupOnly) throw failed();
        owner.cleanupAttempted = true;
        owner.cleanupPermitted = false;
        try {
          await verifyBaseRegistration(inspector, owner, cleanupOnly);
          const { fs: fileSystem, path: p } = owner.services;
          const entries = await fileSystem.readdir(owner.path);
          if (entries.length !== 2 || !entries.includes(OWNER_MARKER)) throw new Error('PROFILE_CLEANUP_UNKNOWN_FILES');
          const profileName = entries.find((entry) => entry !== OWNER_MARKER)!;
          if (!/^harness-probe-[A-Za-z0-9_-]+$/.test(profileName)) throw new Error('PROFILE_CLEANUP_UNKNOWN_FILES');
          const profilePath = p.join(owner.path, profileName);
          const profileStat = await fileSystem.lstat(profilePath);
          if (profileStat.kind !== 'directory') throw new Error('PROFILE_CLEANUP_UNKNOWN_FILES');
          await inspector.check(profilePath, 'private');
          await owner.writer.dispose();
          await verifyBaseRegistration(inspector, owner, cleanupOnly);
          const after = await fileSystem.readdir(owner.path);
          if (after.length !== 1 || after[0] !== OWNER_MARKER) throw new Error('PROFILE_CLEANUP_UNKNOWN_FILES');
          await inspector.check(owner.path, 'private');
          const marker = await fileSystem.readFile(p.join(owner.path, OWNER_MARKER));
          if (marker !== owner.markerText) throw new Error('PROFILE_MARKER_MISMATCH');
          owner.state = 'failed';
          await fileSystem.unlink(p.join(owner.path, OWNER_MARKER));
          await fileSystem.rmdir(owner.path);
          owner.state = 'disposed';
          roots.delete(owner.nonce);
        } catch (error) {
          owner.state = 'failed';
          owner.cleanupPermitted = false;
          throw error;
        }
      });
    },
  };
  return Object.freeze(issued);
}

async function createIssuer(bootstrap: CoreProfileBootstrap, inspector: WindowsProfileInspector, testAdapters?: TestAdapters) {
  if (
    !bootstrap ||
    !HEX.test(bootstrap.inspectorSha256) ||
    typeof bootstrap.codexInstallation !== 'function' ||
    typeof bootstrap.protectedPaths !== 'function'
  )
    throw new Error('PROFILE_AUTHORITY_UNAVAILABLE');
  return Object.freeze({
    async openProbeProfile(): Promise<IssuedProfileWriter> {
      const known = await inspector.known();
      const install = await bootstrap.codexInstallation();
      if (!path.win32.isAbsolute(install.executable) || !HEX.test(install.sha256)) throw new Error('CODEX_EXE_DENIED');
      const protectedPaths = await bootstrap.protectedPaths();
      if (!protectedPaths || !Array.isArray(protectedPaths.projects)) throw new Error('PROFILE_PATH_DENIED');
      const parentIdentity = await inspector.check(known.localAppData, 'ancestor');
      if (
        parentIdentity.sid !== known.sid ||
        normalized(path.win32, parentIdentity.canonicalPath) !== normalized(path.win32, known.localAppData)
      )
        throw new Error('PROFILE_PARENT_DENIED');
      const nonce = randomBytes(16).toString('hex');
      const rootPath = path.win32.join(known.localAppData, 'PurpleFlow-Probe-' + nonce);
      assertTargetIsNotProtected(rootPath, known, protectedPaths);
      const identity = await inspector.createProbeRoot(nonce, parentIdentity);
      if (
        identity.sid !== known.sid ||
        normalized(path.win32, identity.canonicalPath) !== normalized(path.win32, rootPath) ||
        roots.has(nonce)
      )
        throw new Error('PROFILE_CREATED_PATH_MISMATCH');
      const rechecked = await inspector.check(rootPath, 'private');
      if (!sameIdentity(rechecked, identity)) throw new Error('PROFILE_CREATED_IDENTITY_CHANGED');
      const servicesWithoutWriter = nodeProfileServices(
        {
          home: known.profile,
          primaryCodex: path.win32.join(known.profile, '.codex'),
          customCodex: protectedPaths.customCodex,
          project: protectedPaths.projects[0] ?? path.win32.join(known.profile, '.harness-protected-project'),
          protectedProjects: protectedPaths.projects,
          appData: known.localAppData,
          coreData: known.localAppData,
          tempBase: rootPath,
        },
        install.sha256,
        testAdapters?.envSource ?? process.env,
      );
      const services: ProfileServices = {
        ...servicesWithoutWriter,
        ...(testAdapters?.spawn ? { spawn: testAdapters.spawn } : {}),
        inspectDirectory: (directory, mode) => inspector.check(directory, mode),
      };
      const markerText = JSON.stringify({
        nonce,
        purpose: 'offline-codex-check',
        path: identity.canonicalPath,
        sid: identity.sid,
        volume: identity.volume,
        fileId: identity.fileId,
        parentVolume: parentIdentity.volume,
        parentFileId: parentIdentity.fileId,
      });
      await writeMarker(services, path.win32.join(rootPath, OWNER_MARKER), markerText);
      const owner: BaseRegistration = {
        nonce,
        purpose: 'offline-codex-check',
        path: rootPath,
        parentPath: known.localAppData,
        identity,
        parentIdentity,
        markerText,
        writer: undefined as unknown as ProfileWriter,
        services,
        state: 'ready',
        queue: Promise.resolve(),
        cleanupPermitted: false,
        cleanupAttempted: false,
      };
      roots.set(nonce, owner);
      owner.writer = await createProbeProfile(install.executable, services);
      await assertBaseOwned(inspector, owner);
      return wrapWriter(inspector, owner);
    },
  });
}

/** Core-only factory; only Core startup can reach it and callers receive a sealed writer capability. */
export async function createCoreProfileIssuer(bootstrap: CoreProfileBootstrap) {
  const inspector = await createWindowsProfileInspector(bootstrap.inspectorSha256);
  return createIssuer(bootstrap, inspector);
}

/** Test-only constructor with a separately compiled helper and synthetic KnownFolders boundary. */
export function createCoreProfileIssuerForTests(
  bootstrap: CoreProfileBootstrap,
  inspector: WindowsProfileInspector,
  testAdapters: TestAdapters,
) {
  return createIssuer(bootstrap, inspector, testAdapters);
}
