import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptions } from 'node:child_process';
import fsNative from 'node:fs/promises';
import path from 'node:path';
import type { DirectoryMode, DirIdentity, ProfileFileIdentity } from './windows-profile-authority.js';

export type ProbeFileName = 'catalog.json' | 'config.toml';
export type ProbePurpose = 'offline-codex-check';
export interface ProfileWriter {
  bundled(): Promise<string>;
  writeNew(name: ProbeFileName, text: string): Promise<void>;
  startProbe(effort: string): Promise<ChildProcessWithoutNullStreams>;
  dispose(): Promise<void>;
}
export type ProfileDirectoryRegistration = Readonly<{ path: string; identity: DirIdentity }>;
export type StopResult = Readonly<{ verified: boolean; stopUnverified: boolean }>;
export type RegisteredProfileWriter = ProfileWriter & {
  profileRegistration(): ProfileDirectoryRegistration;
  failureCode(): string | undefined;
  latchFailure(code: string): string;
  raceProcessFailure<T>(operation: Promise<T>): Promise<T>;
  assertNoActiveChild(allowCleanupOnly?: boolean): void;
  assertProcessTransfer(child: ChildProcessWithoutNullStreams): void;
  stopActiveChild(): Promise<StopResult>;
};
export type ProfileStat = Readonly<{ kind: 'file' | 'directory' | 'link'; device: string; fileId: string }>;
export interface ProfileFileHandle {
  writeFile(text: string, encoding: 'utf8'): Promise<void>;
  sync(): Promise<void>;
  close(): Promise<void>;
}
export interface ProfileFs {
  lstat(path: string): Promise<ProfileStat>;
  realpath(path: string): Promise<string>;
  mkdtemp(prefix: string): Promise<string>;
  readdir(path: string): Promise<string[]>;
  openNew(path: string, mode: number): Promise<ProfileFileHandle>;
  readFile(path: string): Promise<string>;
  unlink(path: string): Promise<void>;
  rmdir(path: string): Promise<void>;
  readBytes(path: string): Promise<Uint8Array>;
}
export type TrustedProfileLayout = Readonly<{
  home: string;
  primaryCodex: string;
  customCodex?: string;
  project: string;
  appData: string;
  coreData: string;
  tempBase: string;
  protectedProjects?: readonly string[];
}>;
export type ProfilePath = typeof path.win32;
export type ProfileSpawn = (exe: string, args: string[], options: SpawnOptions) => ChildProcessWithoutNullStreams;
export type ProfileServices = Readonly<{
  layout: TrustedProfileLayout;
  fs: ProfileFs;
  path: ProfilePath;
  spawn: ProfileSpawn;
  expectedExeSha256: string;
  envSource: NodeJS.ProcessEnv;
  inspectDirectory: (directory: string, mode: DirectoryMode) => Promise<DirIdentity>;
  createProfileFile: (file: string, bytes: Uint8Array) => Promise<ProfileFileIdentity>;
  readProfileFile: (file: string, expected?: ProfileFileIdentity) => Promise<{ identity: ProfileFileIdentity; bytes: Uint8Array }>;
  deleteProfileFile: (file: string, expected: ProfileFileIdentity) => Promise<void>;
  stopTimeoutMs?: number;
}>;
type Registration = {
  id: string;
  purpose: ProbePurpose;
  path: string;
  canonicalPath: string;
  identity: string;
  authorityIdentity: DirIdentity;
  nonce: string;
  markerText: string;
  markerFile: ProfileFileIdentity;
  files: Map<ProbeFileName, { text: string; identity: ProfileFileIdentity }>;
  bundledModels?: Map<string, Record<string, unknown>>;
  state: 'ready' | 'failed' | 'disposed';
  firstFailureCode?: string;
  cleanupPermitted: boolean;
  cleanupAttempted: boolean;
  child?: SupervisedChild;
  childClosed: boolean;
  stopUnverified: boolean;
  stopPromise?: Promise<StopResult>;
  bundledStarted: boolean;
  probeStarted: boolean;
};
type SupervisedChild = {
  process: ChildProcessWithoutNullStreams;
  close: Promise<void>;
  failure: Promise<string>;
  resolveFailure: (code: string) => void;
  failureNotified: boolean;
  spawnReady: Promise<void>;
  resolveSpawnReady: () => void;
  spawnObserved: boolean;
  closeCode?: number | null;
  closeSignal?: NodeJS.Signals | null;
  exitObserved: boolean;
  exitCode?: number | null;
  exitSignal?: NodeJS.Signals | null;
  closeObserved: boolean;
  errorObserved: boolean;
  firstFailureCode?: string;
  stopUnverified: boolean;
};
const registrations = new Map<string, Registration>();
const ALLOWED = new Set<ProbeFileName>(['catalog.json', 'config.toml']);
const MARKER = '.harness-profile-owner';
const MAX_FILE = 20 * 1024 * 1024;
const MAX_CAPTURE = 32 * 1024 * 1024;

class ProfileError extends Error {
  readonly code: string;
  ownerId?: string;
  cleanupOnlyAllowed = false;
  stopUnverified = false;

  constructor(code: string, detail?: string) {
    super(code + (detail ? ': ' + detail : ''));
    this.name = 'ProfileError';
    this.code = code;
  }
}
class InputRefusal extends ProfileError {}
const denied = (detail?: string) => new ProfileError('PROFILE_PATH_DENIED', detail);
const SAFE_CODE = /^(?:PROFILE|CODEX)_[A-Z0-9_]+$/;

function safeFailureCode(cause: unknown, fallback = 'PROFILE_OPERATION_FAILED'): string {
  if (cause instanceof ProfileError && SAFE_CODE.test(cause.code)) return cause.code;
  const message = cause instanceof Error ? cause.message : '';
  const code = /^((?:PROFILE|CODEX)_[A-Z0-9_]+)(?:$|:)/.exec(message)?.[1];
  return code && SAFE_CODE.test(code) ? code : fallback;
}

export function getSafeProfileFailureCode(error: unknown, fallback = 'PROFILE_OPERATION_FAILED'): string {
  return safeFailureCode(error, fallback);
}

export function safeProfileFailure(code: string, stopUnverified = false): Error {
  const error = new ProfileError(SAFE_CODE.test(code) ? code : 'PROFILE_OPERATION_FAILED');
  error.stopUnverified = stopUnverified;
  return error;
}

function notifyChildFailure(record: SupervisedChild, code: string): void {
  if (record.failureNotified) return;
  record.firstFailureCode = code;
  record.failureNotified = true;
  record.resolveFailure(code);
}

function latchFailure(owner: Registration, cause: unknown, fallback = 'PROFILE_OPERATION_FAILED'): string {
  if (!owner.firstFailureCode) {
    owner.firstFailureCode = safeFailureCode(cause, fallback);
    owner.state = 'failed';
    owner.cleanupPermitted = false;
    owner.cleanupAttempted = false;
  }
  if (owner.child) notifyChildFailure(owner.child, owner.firstFailureCode);
  return owner.firstFailureCode;
}

function rejectLatchedFailure(owner: Registration, cleanupOnlyAllowed: boolean, stopUnverified: boolean): never {
  const code = owner.firstFailureCode ?? 'PROFILE_OPERATION_FAILED';
  const mayGrantCleanup = cleanupOnlyAllowed && !stopUnverified;
  owner.state = 'failed';
  owner.cleanupPermitted = mayGrantCleanup;
  owner.cleanupAttempted = false;
  owner.stopUnverified = owner.stopUnverified || stopUnverified;
  const error = new ProfileError(code);
  error.ownerId = owner.id;
  error.cleanupOnlyAllowed = mayGrantCleanup;
  error.stopUnverified = owner.stopUnverified;
  throw error;
}

function registerChild(owner: Registration, child: ChildProcessWithoutNullStreams): SupervisedChild {
  let resolveClosed!: () => void;
  let resolveFailure!: (code: string) => void;
  let resolveSpawnReady!: () => void;
  const record: SupervisedChild = {
    process: child,
    close: new Promise<void>((resolve) => (resolveClosed = resolve)),
    failure: new Promise<string>((resolve) => (resolveFailure = resolve)),
    resolveFailure: (code) => resolveFailure(code),
    failureNotified: false,
    spawnReady: new Promise<void>((resolve) => (resolveSpawnReady = resolve)),
    resolveSpawnReady: () => resolveSpawnReady(),
    spawnObserved: false,
    exitObserved: false,
    closeObserved: false,
    errorObserved: false,
    stopUnverified: false,
  };
  child.once('spawn', () => {
    record.spawnObserved = true;
    record.resolveSpawnReady();
  });
  child.once('exit', (code, signal) => {
    record.exitObserved = true;
    record.exitCode = code;
    record.exitSignal = signal;
    record.resolveSpawnReady();
  });
  child.once('error', () => {
    record.errorObserved = true;
    const code = latchFailure(owner, new ProfileError('PROFILE_SPAWN_FAILED'));
    notifyChildFailure(record, code);
    record.resolveSpawnReady();
  });
  const closed = (code: number | null = child.exitCode, signal: NodeJS.Signals | null = child.signalCode) => {
    if (record.closeObserved) return;
    record.closeCode = code;
    record.closeSignal = signal;
    record.closeObserved = true;
    if (!record.exitObserved) {
      record.exitObserved = true;
      record.exitCode = code;
      record.exitSignal = signal;
    }
    owner.childClosed = true;
    record.resolveSpawnReady();
    resolveClosed();
  };
  child.once('close', closed);
  owner.child = record;
  owner.childClosed = false;
  const alreadyClosed =
    (child.exitCode !== null || child.signalCode !== null) && child.stdin.destroyed && child.stdout.destroyed && child.stderr.destroyed;
  if (alreadyClosed) closed(child.exitCode, child.signalCode);
  return record;
}

async function waitForSpawn(record: SupervisedChild, timeoutMs = 2000): Promise<void> {
  if (record.errorObserved) return;
  if (record.spawnObserved) return;
  if (record.exitObserved || record.closeObserved) throw new ProfileError('PROFILE_SPAWN_FAILED');
  let timer: NodeJS.Timeout | undefined;
  const timeout = Math.max(1, Math.min(30000, timeoutMs));
  const timedOut = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeout);
  });
  const ready = record.spawnReady.then(() => 'ready' as const);
  const result = await Promise.race([ready, timedOut]);
  if (timer) clearTimeout(timer);
  if (result === 'timeout') throw new ProfileError('PROFILE_SPAWN_TIMEOUT');
  if (!record.spawnObserved && !record.errorObserved) throw new ProfileError('PROFILE_SPAWN_FAILED');
}

function assertProbeTransfer(record: SupervisedChild): void {
  if (record.firstFailureCode) throw new ProfileError(record.firstFailureCode);
  if (record.exitObserved || record.closeObserved) {
    if (record.exitCode === 0 && record.exitSignal === null) throw new ProfileError('PROFILE_PROBE_ENDED');
    throw new ProfileError('PROFILE_PROBE_FAILED');
  }
}

function raceChildFailure<T>(record: SupervisedChild, operation: Promise<T>): Promise<T> {
  if (record.firstFailureCode) {
    void operation.catch(() => undefined);
    return Promise.reject(new ProfileError(record.firstFailureCode));
  }
  const failure = record.failure.then((code) => {
    throw new ProfileError(code);
  });
  return Promise.race([operation, failure]);
}

async function waitForChildClose(owner: Registration, record: SupervisedChild, timeoutMs = 2000): Promise<boolean> {
  if (record.closeObserved) return true;
  const timeout = Math.max(1, Math.min(30000, timeoutMs));
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), timeout);
  });
  const closed = record.close.then(() => true as const);
  const verified = await Promise.race([closed, timedOut]);
  if (timer) clearTimeout(timer);
  if (!verified) {
    record.stopUnverified = true;
    owner.stopUnverified = true;
  }
  return verified;
}

async function stopChild(owner: Registration, record: SupervisedChild, timeoutMs?: number): Promise<StopResult> {
  if (record.closeObserved) return { verified: true, stopUnverified: record.stopUnverified };
  if (record.stopUnverified) return { verified: false, stopUnverified: true };
  if (record.exitObserved) {
    const verified = await waitForChildClose(owner, record, timeoutMs);
    return { verified, stopUnverified: !verified || record.stopUnverified };
  }
  try {
    record.process.kill();
  } catch {
    // Close confirmation, not kill()'s return value, decides the result.
  }
  const verified = await waitForChildClose(owner, record, timeoutMs);
  return { verified, stopUnverified: !verified || record.stopUnverified };
}

async function stopActiveChild(owner: Registration, timeoutMs?: number): Promise<StopResult> {
  if (!owner.child) {
    if (owner.childClosed) return { verified: true, stopUnverified: owner.stopUnverified };
    owner.stopUnverified = true;
    return { verified: false, stopUnverified: true };
  }
  if (owner.stopPromise) return owner.stopPromise;
  if (owner.child.closeObserved) {
    owner.stopPromise = Promise.resolve({ verified: true, stopUnverified: owner.child.stopUnverified });
    return owner.stopPromise;
  }
  owner.stopPromise = stopChild(owner, owner.child, timeoutMs);
  return owner.stopPromise;
}

function norm(p: ProfilePath, value: string): string {
  return p.resolve(value).replace(/[\\/]+$/, '') || p.parse(value).root;
}
function equal(p: ProfilePath, a: string, b: string): boolean {
  const x = norm(p, a);
  const y = norm(p, b);
  return x.toLowerCase() === y.toLowerCase();
}
function contains(p: ProfilePath, parent: string, child: string): boolean {
  const rel = p.relative(norm(p, parent), norm(p, child));
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + p.sep) && !p.isAbsolute(rel));
}
function intersects(p: ProfilePath, a: string, b: string): boolean {
  return contains(p, a, b) || contains(p, b, a);
}
function identity(info: ProfileStat): string {
  if (info.kind !== 'directory' || !info.device || !info.fileId) throw denied('unstable directory identity');
  return info.device + ':' + info.fileId;
}
function defaultFs(): ProfileFs {
  return {
    async lstat(file) {
      const s = await fsNative.lstat(file);
      return { kind: s.isSymbolicLink() ? 'link' : s.isDirectory() ? 'directory' : 'file', device: String(s.dev), fileId: String(s.ino) };
    },
    realpath: (file) => fsNative.realpath(file),
    mkdtemp: (prefix) => fsNative.mkdtemp(prefix),
    readdir: (file) => fsNative.readdir(file),
    async openNew(file, mode) {
      const h = await fsNative.open(file, 'wx', mode);
      return {
        writeFile: (text, encoding) => h.writeFile(text, { encoding }),
        sync: () => h.sync(),
        close: () => h.close(),
      };
    },
    readFile: (file) => fsNative.readFile(file, 'utf8'),
    unlink: (file) => fsNative.unlink(file),
    rmdir: (file) => fsNative.rmdir(file),
    readBytes: async (file) => new Uint8Array(await fsNative.readFile(file)),
  };
}
export function nodeProfileServices(
  layout: TrustedProfileLayout,
  expectedExeSha256: string,
  envSource: NodeJS.ProcessEnv = process.env,
): ProfileServices {
  return {
    layout,
    expectedExeSha256,
    envSource,
    fs: defaultFs(),
    path: path.win32,
    spawn: spawn as ProfileSpawn,
    inspectDirectory: async () => {
      throw new ProfileError('PROFILE_INSPECTOR_UNAVAILABLE');
    },
    createProfileFile: async () => {
      throw new ProfileError('PROFILE_INSPECTOR_UNAVAILABLE');
    },
    readProfileFile: async () => {
      throw new ProfileError('PROFILE_INSPECTOR_UNAVAILABLE');
    },
    deleteProfileFile: async () => {
      throw new ProfileError('PROFILE_INSPECTOR_UNAVAILABLE');
    },
  };
}

function childEnv(profilePath: string, source: NodeJS.ProcessEnv, windows = true): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    CODEX_HOME: profilePath,
    HOME: profilePath,
    USERPROFILE: profilePath,
    APPDATA: profilePath,
    LOCALAPPDATA: profilePath,
    TEMP: profilePath,
    TMP: profilePath,
    NO_COLOR: '1',
  };
  if (windows) {
    for (const name of ['SystemRoot', 'WINDIR', 'COMSPEC']) {
      const key = Object.keys(source).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
      if (key && source[key]) env[name] = source[key];
    }
    const root = env.SystemRoot ?? env.WINDIR;
    env.PATH = root ? [path.win32.join(root, 'System32'), root].join(path.win32.delimiter) : '';
  } else env.PATH = '/usr/bin:/bin';
  return env;
}

async function canonicalNoLinks(services: ProfileServices, target: string): Promise<{ canonical: string; info: ProfileStat }> {
  const { fs, path: p } = services;
  if (!p.isAbsolute(target)) throw denied('path is not absolute');
  const resolved = norm(p, target);
  const root = p.parse(resolved).root;
  const relative = p.relative(root, resolved);
  let current = root;
  const components = relative.split(/[\\/]+/).filter(Boolean);
  for (const component of components) {
    current = p.join(current, component);
    let st: ProfileStat;
    try {
      st = await fs.lstat(current);
    } catch {
      throw denied('missing or unreadable path component');
    }
    if (st.kind === 'link') throw denied('link or junction in path');
    const real = await fs.realpath(current);
    if (!equal(p, real, current)) throw denied('path component resolves elsewhere');
  }
  const info = await fs.lstat(resolved);
  return { canonical: norm(p, await fs.realpath(resolved)), info };
}

function allowedBase(layout: TrustedProfileLayout, p: ProfilePath, base: string): boolean {
  if (!p.isAbsolute(base) || equal(p, base, p.parse(base).root)) return false;
  const trusted = [layout.appData, layout.coreData].some((root) => contains(p, root, base));
  if (!trusted) return false;
  const protectedPaths = [layout.home, layout.primaryCodex, layout.customCodex, layout.project, ...(layout.protectedProjects ?? [])].filter(
    (x): x is string => !!x,
  );
  for (const blocked of protectedPaths) {
    if (equal(p, base, blocked) || contains(p, base, blocked)) return false;
    if (
      equal(p, blocked, layout.home) &&
      contains(p, blocked, base) &&
      ![layout.appData, layout.coreData].some((allowed) => contains(p, allowed, base))
    )
      return false;
    if (equal(p, blocked, layout.project) && contains(p, blocked, base)) return false;
    if (equal(p, blocked, layout.primaryCodex) && contains(p, blocked, base)) return false;
    if (layout.customCodex && equal(p, blocked, layout.customCodex) && contains(p, blocked, base)) return false;
  }
  if (
    intersects(p, base, layout.project) ||
    (layout.protectedProjects ?? []).some((project) => intersects(p, base, project)) ||
    intersects(p, base, layout.primaryCodex) ||
    (layout.customCodex && intersects(p, base, layout.customCodex))
  )
    return false;
  return true;
}

async function validateLayout(services: ProfileServices): Promise<{ canonical: string; authorityIdentity: DirIdentity }> {
  const { layout, path: p } = services;
  const base = norm(p, layout.tempBase);
  if (!allowedBase(layout, p, base)) throw denied('temporary base is outside registered Core/AppData roots');
  const basePath = await canonicalNoLinks(services, base);
  if (basePath.info.kind !== 'directory') throw denied('temporary base is not a directory');
  const authorityIdentity = await services.inspectDirectory(base, 'private');
  if (!equal(p, authorityIdentity.canonicalPath, basePath.canonical)) throw denied('temporary base identity mismatch');
  const trustedRoots = [layout.appData, layout.coreData].filter((x) => contains(p, x, base));
  if (!trustedRoots.length) throw denied('unregistered temporary base');
  const root = norm(
    p,
    trustedRoots.find((x) => contains(p, x, base))!,
  );
  const canonicalRoot = await canonicalNoLinks(services, root);
  if (canonicalRoot.info.kind !== 'directory' || !contains(p, canonicalRoot.canonical, basePath.canonical))
    throw denied('temporary base canonical path escaped trust root');
  return { canonical: basePath.canonical, authorityIdentity };
}

async function checkOwned(services: ProfileServices, owner: Registration, cleanupOnly = false): Promise<void> {
  const stateOkay =
    owner.state === 'ready' || (cleanupOnly && owner.state === 'failed' && owner.cleanupPermitted && owner.cleanupAttempted);
  if (!stateOkay || registrations.get(owner.id) !== owner) throw new ProfileError('PROFILE_NOT_OWNED');
  const checked = await canonicalNoLinks(services, owner.path);
  if (!equal(services.path, checked.canonical, owner.canonicalPath) || identity(checked.info) !== owner.identity)
    throw new ProfileError('PROFILE_IDENTITY_CHANGED');
  const authority = await services.inspectDirectory(owner.path, 'private');
  if (
    authority.sid !== owner.authorityIdentity.sid ||
    !equal(services.path, authority.canonicalPath, owner.authorityIdentity.canonicalPath) ||
    authority.volume !== owner.authorityIdentity.volume ||
    authority.fileId !== owner.authorityIdentity.fileId
  )
    throw new ProfileError('PROFILE_AUTHORITY_IDENTITY_CHANGED');
  const expectedNames = [MARKER, ...owner.files.keys()].sort();
  const actualNames = (await services.fs.readdir(owner.path)).sort();
  if (!actualNames.includes(MARKER)) throw new ProfileError('PROFILE_MARKER_MISSING');
  if (expectedNames.some((name) => !actualNames.includes(name))) throw new ProfileError('PROFILE_FILE_MISSING');
  if (actualNames.length !== expectedNames.length || actualNames.some((name) => !expectedNames.includes(name)))
    throw new ProfileError('PROFILE_CLEANUP_UNKNOWN_FILES');
  const marker = await services.readProfileFile(services.path.join(owner.path, MARKER), owner.markerFile).catch((error) => {
    const code = safeFailureCode(error);
    throw new ProfileError(code === 'PROFILE_FILE_OPEN_FAILED' ? 'PROFILE_MARKER_MISSING' : code);
  });
  if (new TextDecoder('utf-8', { fatal: true }).decode(marker.bytes) !== owner.markerText)
    throw new ProfileError('PROFILE_MARKER_MISMATCH');
  for (const [name, registered] of owner.files) {
    const checkedFile = await services.readProfileFile(services.path.join(owner.path, name), registered.identity).catch((error) => {
      const code = safeFailureCode(error);
      throw new ProfileError(code === 'PROFILE_FILE_OPEN_FAILED' ? 'PROFILE_FILE_MISSING' : code);
    });
    if (new TextDecoder('utf-8', { fatal: true }).decode(checkedFile.bytes) !== registered.text)
      throw new ProfileError('PROFILE_FILE_CONTENT_CHANGED');
  }
}

function fail(owner: Registration, cause: unknown, cleanupOnlyAllowed = false, stopUnverified = false): never {
  if (owner.state !== 'ready') throw new ProfileError('PROFILE_FAILED');
  latchFailure(owner, cause);
  return rejectLatchedFailure(owner, cleanupOnlyAllowed, stopUnverified);
}

/** Internal capability check used by the Core wrapper after a delegated request refusal. */
export function isProfileCleanupOnlyAllowed(error: unknown): boolean {
  if (!(error instanceof ProfileError) || !error.ownerId || !error.cleanupOnlyAllowed) return false;
  const owner = registrations.get(error.ownerId);
  return !!owner && owner.state === 'failed' && owner.cleanupPermitted && !owner.cleanupAttempted;
}
function restrictedConfig(config: string): boolean {
  const lines = config
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));
  const fixed = [
    'model_provider="localp4"',
    'tools.experimental_request_user_input.enabled=false',
    'tools.update_plan.enabled=false',
    'skills.include_instructions=false',
    'skills.bundled.enabled=false',
    'skills.config=[{name="fake",enabled=false}]',
    'agents.enabled=false',
    'web_search="disabled"',
    'project_doc_max_bytes=0',
    '[features]',
    'skip_host_skill_discovery=true',
    'code_mode=false',
    'code_mode_only=false',
    'incremental_tools=false',
    'incremental_tools_legacy=false',
    'incremental_tools_legacy_gcp=false',
    'apps=false',
    'api_key_model_discovery=false',
    'browser_use=false',
    'code_mode_host=false',
    'computer_use=false',
    'goals=false',
    'hooks=false',
    'image_generation=false',
    'multi_agent=false',
    'multi_agent_v2=false',
    'plugins=false',
    'remote_plugin=false',
    'shell_snapshot=false',
    'shell_tool=false',
    'skill_mcp_dependency_install=false',
    'skill_search=false',
    'sleep_tool=false',
    'tool_suggest=false',
    'unified_exec=false',
    'view_image=false',
    'workspace_dependencies=false',
    'memories=false',
    'enable_request_compression=false',
    '[model_providers.localp4]',
    'name="p4"',
  ];
  if (lines.length !== fixed.length + 3 || fixed.some((line, i) => lines[i] !== line)) return false;
  return (
    /^base_url="http:\/\/127\.0\.0\.1:\d+\/v1"$/.test(lines[fixed.length]) &&
    lines[fixed.length + 1] === 'wire_api="responses"' &&
    lines[fixed.length + 2] === 'supports_websockets=false'
  );
}
function restrictedCatalog(text: string, effort: string, originals?: Map<string, Record<string, unknown>>): boolean {
  try {
    const data = JSON.parse(text) as { models?: Record<string, unknown>[] };
    if (!Array.isArray(data.models) || data.models.length !== 1) return false;
    const model = data.models[0];
    if (!['gpt-6-luna', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6.2-astra'].includes(String(model.slug))) return false;
    const supported = model.supported_reasoning_levels;
    const found =
      Array.isArray(supported) &&
      supported.some(
        (item) => item === effort || (!!item && typeof item === 'object' && (item as Record<string, unknown>).effort === effort),
      );
    const toolRestrictions =
      found &&
      model.shell_type === 'disabled' &&
      model.apply_patch_tool_type === null &&
      model.tool_mode === null &&
      Array.isArray(model.experimental_supported_tools) &&
      model.experimental_supported_tools.length === 0 &&
      model.multi_agent_version === null &&
      model.node_repl_disabled === true;
    if (!toolRestrictions) return false;
    if (originals) {
      const original = originals.get(String(model.slug));
      if (!original) return false;
      const expected = structuredClone(original);
      Object.assign(expected, {
        shell_type: 'disabled',
        apply_patch_tool_type: null,
        tool_mode: null,
        experimental_supported_tools: [],
        multi_agent_version: null,
        node_repl_disabled: true,
      });
      if (JSON.stringify(expected) !== JSON.stringify(model)) return false;
    }
    return true;
  } catch {
    return false;
  }
}
function capture(owner: Registration, record: SupervisedChild, maxBytes: number): Promise<string> {
  const child = record.process;
  return new Promise((resolve, reject) => {
    let output = '';
    let bytes = 0;
    let settled = false;
    const cleanupOutput = () => {
      child.stdout.removeListener('data', onStdout);
      child.stderr.removeListener('data', onStderr);
    };
    const settle = (finish: () => void) => {
      if (settled) return;
      settled = true;
      cleanupOutput();
      finish();
    };
    const fail = (cause: unknown) => {
      const code = latchFailure(owner, cause);
      settle(() => reject(new ProfileError(code)));
    };
    const onStdout = (chunk: Buffer | string) => {
      if (settled) return;
      const text = chunk.toString();
      bytes += Buffer.byteLength(text);
      if (bytes > maxBytes) fail(new ProfileError('PROFILE_OUTPUT_LIMIT'));
      else output += text;
    };
    const onStderr = (chunk: Buffer | string) => {
      if (settled) return;
      bytes += Buffer.byteLength(chunk.toString());
      if (bytes > maxBytes) fail(new ProfileError('PROFILE_OUTPUT_LIMIT'));
    };
    child.stdout.on('data', onStdout);
    child.stderr.on('data', onStderr);
    void record.failure.then((code) => settle(() => reject(new ProfileError(code))));
    void record.close.then(() => {
      if (record.firstFailureCode) settle(() => reject(new ProfileError(record.firstFailureCode!)));
      else if (!record.spawnObserved) fail(new ProfileError('PROFILE_SPAWN_FAILED'));
      else if (record.closeCode === 0 && record.closeSignal === null) settle(() => resolve(output));
      else fail(new ProfileError('PROFILE_PROBE_FAILED'));
    });
  });
}

/** Create a probe writer from a trusted Core layout service and injected OS adapters. */
export async function createProbeProfile(exe: string, services: ProfileServices): Promise<RegisteredProfileWriter> {
  const { fs, path: p } = services;
  if (!p.isAbsolute(exe)) throw new ProfileError('CODEX_EXE_DENIED');
  const exeFile = await canonicalNoLinks(services, exe);
  if (exeFile.info.kind !== 'file') throw new ProfileError('CODEX_EXE_DENIED');
  const exeDigest = createHash('sha256')
    .update(await fs.readBytes(exeFile.canonical))
    .digest('hex');
  if (exeDigest !== services.expectedExeSha256) throw new ProfileError('CODEX_EXE_DIGEST_MISMATCH');
  const baseResult = await validateLayout(services);
  const base = baseResult.canonical;
  const prefix = p.join(base, 'harness-probe-');
  let profilePath: string;
  try {
    profilePath = await fs.mkdtemp(prefix);
  } catch {
    throw new ProfileError('PROFILE_MKDIR_FAILED');
  }
  const expectedParent = norm(p, p.dirname(profilePath));
  if (!equal(p, expectedParent, base) || !p.basename(profilePath).startsWith('harness-probe-'))
    throw denied('temporary path is not a direct unique child');
  const initial = await canonicalNoLinks(services, profilePath);
  if (initial.info.kind !== 'directory' || !contains(p, base, initial.canonical) || equal(p, base, initial.canonical))
    throw denied('invalid created profile');
  const authorityIdentity = await services.inspectDirectory(profilePath, 'private');
  if (authorityIdentity.sid !== baseResult.authorityIdentity.sid || !equal(p, authorityIdentity.canonicalPath, initial.canonical))
    throw denied('created profile ACL or identity denied');
  const id = randomUUID();
  const nonce = randomBytes(32).toString('hex');
  const markerText = JSON.stringify({
    id,
    nonce,
    purpose: 'offline-codex-check',
    path: initial.canonical,
    device: initial.info.device,
    fileId: initial.info.fileId,
  });
  const markerPath = p.join(profilePath, MARKER);
  let markerFile: ProfileFileIdentity;
  try {
    markerFile = await services.createProfileFile(markerPath, Buffer.from(markerText, 'utf8'));
  } catch (error) {
    throw new ProfileError(safeFailureCode(error, 'PROFILE_MARKER_CREATE_FAILED'));
  }
  const owner: Registration = {
    id,
    purpose: 'offline-codex-check',
    path: profilePath,
    canonicalPath: initial.canonical,
    identity: identity(initial.info),
    authorityIdentity,
    nonce,
    markerText,
    markerFile,
    files: new Map(),
    state: 'ready',
    cleanupPermitted: false,
    cleanupAttempted: false,
    childClosed: true,
    stopUnverified: false,
    bundledStarted: false,
    probeStarted: false,
  };
  registrations.set(id, owner);
  const env = childEnv(profilePath, services.envSource, p === path.win32);
  const writer: RegisteredProfileWriter = {
    async bundled() {
      if (owner.state !== 'ready') throw new ProfileError('PROFILE_FAILED');
      try {
        await checkOwned(services, owner);
        if (owner.files.size || owner.bundledStarted) throw new ProfileError('PROFILE_BUNDLED_ORDER');
        owner.bundledStarted = true;
        if (
          createHash('sha256')
            .update(await fs.readBytes(exeFile.canonical))
            .digest('hex') !== services.expectedExeSha256
        )
          throw new ProfileError('CODEX_EXE_DIGEST_MISMATCH');
        let child: ChildProcessWithoutNullStreams;
        try {
          child = services.spawn(exeFile.canonical, ['debug', 'models', '--bundled'], {
            cwd: profilePath,
            env: { ...env },
            shell: false,
            windowsHide: true,
            stdio: ['pipe', 'pipe', 'pipe'],
          });
        } catch {
          throw new ProfileError('PROFILE_SPAWN_FAILED');
        }
        const record = registerChild(owner, child);
        const captured = capture(owner, record, MAX_CAPTURE).then(
          (output) => ({ output, error: undefined as unknown }),
          (error: unknown) => ({ output: undefined, error }),
        );
        await waitForSpawn(record, services.stopTimeoutMs);
        if (owner.firstFailureCode || record.firstFailureCode) throw new ProfileError(owner.firstFailureCode ?? record.firstFailureCode!);
        const capturedResult = await captured;
        if (capturedResult.error) throw capturedResult.error;
        const output = capturedResult.output!;
        let bundled: { models?: Record<string, unknown>[] };
        try {
          bundled = JSON.parse(output) as { models?: Record<string, unknown>[] };
        } catch {
          throw new ProfileError('PROFILE_CATALOG_INVALID');
        }
        if (!Array.isArray(bundled.models) || bundled.models.length === 0) throw new ProfileError('PROFILE_CATALOG_INVALID');
        owner.bundledModels = new Map(
          bundled.models.filter((model) => typeof model.slug === 'string').map((model) => [String(model.slug), structuredClone(model)]),
        );
        await raceChildFailure(record, checkOwned(services, owner));
        return output;
      } catch (error) {
        latchFailure(owner, error);
        const stopped = await stopActiveChild(owner, services.stopTimeoutMs);
        return rejectLatchedFailure(owner, false, stopped.stopUnverified);
      }
    },
    async writeNew(name, text) {
      if (owner.state !== 'ready') throw new ProfileError('PROFILE_FAILED');
      try {
        await checkOwned(services, owner);
        if (!ALLOWED.has(name) || owner.files.has(name)) throw new ProfileError('PROFILE_FILE_DENIED');
        if (Buffer.byteLength(text) > MAX_FILE) throw new ProfileError('PROFILE_FILE_TOO_LARGE');
        if (name === 'catalog.json' && owner.files.size !== 0) throw new ProfileError('PROFILE_FILE_ORDER');
        if (name === 'config.toml' && !owner.files.has('catalog.json')) throw new ProfileError('PROFILE_FILE_ORDER');
        if (name === 'catalog.json' && !owner.bundledModels) throw new ProfileError('PROFILE_CATALOG_UNAVAILABLE');
        if (
          name === 'catalog.json' &&
          !['low', 'medium', 'high', 'xhigh', 'max'].some((effort) => restrictedCatalog(text, effort, owner.bundledModels))
        ) {
          throw new InputRefusal('PROFILE_CATALOG_DENIED');
        }
        if (name === 'config.toml' && !restrictedConfig(text)) throw new InputRefusal('PROFILE_CONFIG_DENIED');
        const target = p.join(profilePath, name);
        const identity = await services.createProfileFile(target, Buffer.from(text, 'utf8'));
        owner.files.set(name, { text, identity });
        await checkOwned(services, owner);
      } catch (error) {
        if (owner.firstFailureCode) return rejectLatchedFailure(owner, false, owner.stopUnverified);
        return fail(owner, error, error instanceof InputRefusal);
      }
    },
    async startProbe(effort) {
      if (owner.state !== 'ready') throw new ProfileError('PROFILE_FAILED');
      try {
        await checkOwned(services, owner);
        if (!owner.childClosed || owner.probeStarted) throw new ProfileError('PROFILE_PROCESS_RUNNING');
        if (owner.stopUnverified) throw new ProfileError('PROFILE_STOP_UNVERIFIED');
        const modelText = owner.files.get('catalog.json')?.text;
        const configText = owner.files.get('config.toml')?.text;
        if (!modelText || !configText || !restrictedCatalog(modelText, effort, owner.bundledModels) || !restrictedConfig(configText))
          throw new ProfileError('PROFILE_PROBE_CONFIG_DENIED');
        const catalogPath = p.join(profilePath, 'catalog.json');
        const currentExe = await canonicalNoLinks(services, exeFile.canonical);
        if (
          !equal(p, currentExe.canonical, exeFile.canonical) ||
          createHash('sha256')
            .update(await fs.readBytes(currentExe.canonical))
            .digest('hex') !== services.expectedExeSha256
        )
          throw new ProfileError('CODEX_EXE_DIGEST_MISMATCH');
        const args = [
          'app-server',
          '--strict-config',
          '-c',
          'model_catalog_json=' + JSON.stringify(catalogPath),
          '-c',
          'model_reasoning_effort=' + JSON.stringify(effort),
        ];
        let child: ChildProcessWithoutNullStreams;
        try {
          child = services.spawn(exeFile.canonical, args, {
            cwd: profilePath,
            env: { ...env },
            shell: false,
            windowsHide: true,
            stdio: ['pipe', 'pipe', 'pipe'],
          });
        } catch {
          throw new ProfileError('PROFILE_SPAWN_FAILED');
        }
        const record = registerChild(owner, child);
        owner.probeStarted = true;
        await waitForSpawn(record, services.stopTimeoutMs);
        assertProbeTransfer(record);
        await raceChildFailure(record, checkOwned(services, owner));
        assertProbeTransfer(record);
        return child;
      } catch (error) {
        latchFailure(owner, error);
        const stopped = await stopActiveChild(owner, services.stopTimeoutMs);
        return rejectLatchedFailure(owner, false, stopped.stopUnverified);
      }
    },
    async dispose() {
      if (owner.state === 'disposed') return;
      const cleanupOnly = owner.state === 'failed' && owner.cleanupPermitted && !owner.cleanupAttempted;
      if (owner.state !== 'ready' && !cleanupOnly) throw new ProfileError('PROFILE_FAILED');
      owner.cleanupAttempted = true;
      try {
        if (cleanupOnly && owner.child?.errorObserved) throw new ProfileError('PROFILE_FAILED');
        await checkOwned(services, owner, cleanupOnly);
        if (!owner.childClosed) throw new ProfileError('PROFILE_PROCESS_RUNNING');
        const names = await fs.readdir(profilePath);
        const allowedNames = [MARKER, ...owner.files.keys()].sort();
        if (names.length !== allowedNames.length || names.some((entry, index) => entry !== allowedNames[index]))
          throw new ProfileError('PROFILE_CLEANUP_UNKNOWN_FILES');
        await checkOwned(services, owner, cleanupOnly);
        owner.state = 'failed';
        owner.cleanupPermitted = false;
        for (const entry of names) {
          const registered = entry === MARKER ? owner.markerFile : owner.files.get(entry as ProbeFileName)?.identity;
          if (!registered) throw new ProfileError('PROFILE_FILE_REGISTRATION_MISSING');
          await services.deleteProfileFile(p.join(profilePath, entry), registered);
        }
        await fs.rmdir(profilePath);
        owner.state = 'disposed';
        registrations.delete(owner.id);
      } catch (error) {
        owner.state = 'failed';
        owner.cleanupPermitted = false;
        owner.firstFailureCode ??= safeFailureCode(error, 'PROFILE_MANUAL_CLEANUP_REQUIRED');
        if (error instanceof ProfileError) throw error;
        throw new ProfileError(owner.firstFailureCode);
      }
    },
    profileRegistration() {
      return Object.freeze({ path: profilePath, identity: authorityIdentity });
    },
    failureCode() {
      return owner.firstFailureCode;
    },
    latchFailure(code) {
      return latchFailure(owner, new ProfileError(SAFE_CODE.test(code) ? code : 'PROFILE_OPERATION_FAILED'));
    },
    raceProcessFailure<T>(operation: Promise<T>) {
      return owner.child ? raceChildFailure(owner.child, operation) : operation;
    },
    assertNoActiveChild(allowCleanupOnly = false) {
      const cleanupOnly = allowCleanupOnly && owner.cleanupPermitted && !owner.cleanupAttempted;
      if (owner.firstFailureCode && !cleanupOnly) throw new ProfileError(owner.firstFailureCode);
      if (owner.child?.firstFailureCode && (!cleanupOnly || owner.child.errorObserved))
        throw new ProfileError(owner.child.firstFailureCode);
      if (owner.stopUnverified) throw new ProfileError('PROFILE_STOP_UNVERIFIED');
      if (!owner.childClosed) throw new ProfileError('PROFILE_PROCESS_RUNNING');
    },
    assertProcessTransfer(child) {
      if (!owner.child || owner.child.process !== child) throw new ProfileError('PROFILE_PROCESS_UNKNOWN');
      assertProbeTransfer(owner.child);
    },
    stopActiveChild() {
      return stopActiveChild(owner, services.stopTimeoutMs);
    },
  };
  return writer;
}
