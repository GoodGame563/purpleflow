import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptions } from 'node:child_process';
import fsNative from 'node:fs/promises';
import path from 'node:path';
import type { DirectoryMode, DirIdentity } from './windows-profile-authority.js';

export type ProbeFileName = 'catalog.json' | 'config.toml';
export type ProbePurpose = 'offline-codex-check';
export interface ProfileWriter {
  bundled(): Promise<string>;
  writeNew(name: ProbeFileName, text: string): Promise<void>;
  startProbe(effort: string): Promise<ChildProcessWithoutNullStreams>;
  dispose(): Promise<void>;
}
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
  files: Map<ProbeFileName, string>;
  bundledModels?: Map<string, Record<string, unknown>>;
  state: 'ready' | 'failed' | 'disposed';
  cleanupPermitted: boolean;
  cleanupAttempted: boolean;
  child?: ChildProcessWithoutNullStreams;
  childClosed: boolean;
  bundledStarted: boolean;
  probeStarted: boolean;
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

  constructor(code: string, detail?: string) {
    super(code + (detail ? ': ' + detail : ''));
    this.name = 'ProfileError';
    this.code = code;
  }
}
class InputRefusal extends ProfileError {}
const denied = (detail?: string) => new ProfileError('PROFILE_PATH_DENIED', detail);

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
  const marker = await services.fs.readFile(services.path.join(owner.path, MARKER)).catch(() => {
    throw new ProfileError('PROFILE_MARKER_MISSING');
  });
  if (marker !== owner.markerText) throw new ProfileError('PROFILE_MARKER_MISMATCH');
}

function fail(owner: Registration, cleanupOnlyAllowed = false): never {
  const mayGrantCleanup = owner.state === 'ready' && cleanupOnlyAllowed;
  owner.state = 'failed';
  owner.cleanupPermitted = mayGrantCleanup;
  owner.cleanupAttempted = false;
  const error = new ProfileError('PROFILE_FAIL_STOP');
  error.ownerId = owner.id;
  error.cleanupOnlyAllowed = mayGrantCleanup;
  throw error;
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
function capture(child: ChildProcessWithoutNullStreams, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let output = '';
    let bytes = 0;
    let failed = false;
    const overflow = () => {
      if (failed) return;
      failed = true;
      child.kill();
      reject(new ProfileError('PROFILE_OUTPUT_LIMIT'));
    };
    child.stdout.on('data', (chunk: Buffer | string) => {
      const text = chunk.toString();
      bytes += Buffer.byteLength(text);
      if (bytes > maxBytes) overflow();
      else output += text;
    });
    child.stderr.on('data', (chunk: Buffer | string) => {
      bytes += Buffer.byteLength(chunk.toString());
      if (bytes > maxBytes) overflow();
    });
    child.once('error', (error) => {
      if (failed) return;
      failed = true;
      reject(error);
    });
    child.once('close', (code) => (code === 0 ? resolve(output) : reject(new ProfileError('PROFILE_PROBE_FAILED', String(code)))));
  });
}

/** Create a probe writer from a trusted Core layout service and injected OS adapters. */
export async function createProbeProfile(exe: string, services: ProfileServices): Promise<ProfileWriter> {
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
  const owner: Registration = {
    id,
    purpose: 'offline-codex-check',
    path: profilePath,
    canonicalPath: initial.canonical,
    identity: identity(initial.info),
    authorityIdentity,
    nonce,
    markerText,
    files: new Map(),
    state: 'ready',
    cleanupPermitted: false,
    cleanupAttempted: false,
    childClosed: true,
    bundledStarted: false,
    probeStarted: false,
  };
  const markerPath = p.join(profilePath, MARKER);
  try {
    const handle = await fs.openNew(markerPath, 0o600);
    try {
      await handle.writeFile(markerText, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    owner.state = 'failed';
    throw new ProfileError('PROFILE_MARKER_CREATE_FAILED');
  }
  registrations.set(id, owner);
  const env = childEnv(profilePath, services.envSource, p === path.win32);
  const writer: ProfileWriter = {
    async bundled() {
      let child: ChildProcessWithoutNullStreams | undefined;
      let closed: Promise<void> | undefined;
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
        child = services.spawn(exeFile.canonical, ['debug', 'models', '--bundled'], {
          cwd: profilePath,
          env: { ...env },
          shell: false,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        owner.child = child;
        owner.childClosed = false;
        closed = new Promise((resolve) =>
          child!.once('close', () => {
            owner.childClosed = true;
            owner.child = undefined;
            resolve();
          }),
        );
        const output = await capture(child, MAX_CAPTURE);
        const bundled = JSON.parse(output) as { models?: Record<string, unknown>[] };
        if (!Array.isArray(bundled.models) || bundled.models.length === 0) throw new ProfileError('PROFILE_CATALOG_INVALID');
        owner.bundledModels = new Map(
          bundled.models.filter((model) => typeof model.slug === 'string').map((model) => [String(model.slug), structuredClone(model)]),
        );
        await checkOwned(services, owner);
        return output;
      } catch {
        if (child && !owner.childClosed) {
          child.kill();
          await closed;
        }
        return fail(owner);
      }
    },
    async writeNew(name, text) {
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
        const handle = await fs.openNew(target, 0o600);
        try {
          await handle.writeFile(text, 'utf8');
          await handle.sync();
        } finally {
          await handle.close();
        }
        owner.files.set(name, text);
        await checkOwned(services, owner);
      } catch (error) {
        return fail(owner, error instanceof InputRefusal);
      }
    },
    async startProbe(effort) {
      let child: ChildProcessWithoutNullStreams | undefined;
      try {
        await checkOwned(services, owner);
        if (!owner.childClosed || owner.probeStarted) throw new ProfileError('PROFILE_PROCESS_RUNNING');
        const modelText = owner.files.get('catalog.json');
        const configText = owner.files.get('config.toml');
        if (!modelText || !configText || !restrictedCatalog(modelText, effort, owner.bundledModels) || !restrictedConfig(configText))
          throw new ProfileError('PROFILE_PROBE_CONFIG_DENIED');
        const catalogPath = p.join(profilePath, 'catalog.json');
        const configPath = p.join(profilePath, 'config.toml');
        if ((await fs.readFile(catalogPath)) !== modelText || (await fs.readFile(configPath)) !== configText)
          throw new ProfileError('PROFILE_FILE_CHANGED');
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
        child = services.spawn(exeFile.canonical, args, {
          cwd: profilePath,
          env: { ...env },
          shell: false,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        owner.child = child;
        owner.childClosed = false;
        owner.probeStarted = true;
        child.once('close', () => {
          owner.childClosed = true;
          owner.child = undefined;
        });
        await checkOwned(services, owner);
        return child;
      } catch {
        if (child && !owner.childClosed) {
          child.kill();
          await new Promise<void>((resolve) => child!.once('close', () => resolve()));
        }
        return fail(owner);
      }
    },
    async dispose() {
      if (owner.state === 'disposed') return;
      const cleanupOnly = owner.state === 'failed' && owner.cleanupPermitted && !owner.cleanupAttempted;
      if (owner.state !== 'ready' && !cleanupOnly) throw new ProfileError('PROFILE_FAILED');
      owner.cleanupAttempted = true;
      try {
        await checkOwned(services, owner, cleanupOnly);
        if (!owner.childClosed) throw new ProfileError('PROFILE_PROCESS_RUNNING');
        const names = await fs.readdir(profilePath);
        const allowedNames = new Set([MARKER, ...owner.files.keys()]);
        if (names.some((entry) => !allowedNames.has(entry)) || names.length !== allowedNames.size)
          throw new ProfileError('PROFILE_CLEANUP_UNKNOWN_FILES');
        for (const entry of names) {
          const file = p.join(profilePath, entry);
          const st = await fs.lstat(file);
          const expected = entry === MARKER ? owner.markerText : owner.files.get(entry as ProbeFileName);
          if (st.kind !== 'file' || expected === undefined || (await fs.readFile(file)) !== expected)
            throw new ProfileError('PROFILE_CLEANUP_CONTENT_CHANGED');
        }
        await checkOwned(services, owner, cleanupOnly);
        owner.state = 'failed';
        owner.cleanupPermitted = false;
        for (const entry of names) await fs.unlink(p.join(profilePath, entry));
        await fs.rmdir(profilePath);
        owner.state = 'disposed';
        registrations.delete(owner.id);
      } catch (error) {
        owner.state = 'failed';
        owner.cleanupPermitted = false;
        if (error instanceof ProfileError) throw error;
        throw new ProfileError('PROFILE_MANUAL_CLEANUP_REQUIRED');
      }
    },
  };
  return writer;
}
