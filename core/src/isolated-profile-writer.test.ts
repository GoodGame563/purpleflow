import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { test } from 'node:test';
import {
  createProbeProfile,
  nodeProfileServices,
  type ProfileFs,
  type ProfileFileHandle,
  type ProfileServices,
  type ProfileStat,
  type TrustedProfileLayout,
} from './isolated/profile-writer.js';

const p = path.win32;
const exePath = 'C:\\Program Files\\OpenAI\\Codex\\codex.exe';
const exeBytes = Buffer.from('fake trusted Codex executable');
const exeDigest = createHash('sha256').update(exeBytes).digest('hex');
const originalModelText = JSON.stringify({
  models: [
    {
      slug: 'gpt-6-luna',
      supported_reasoning_levels: ['low', 'medium', 'high'],
      shell_type: 'default',
      apply_patch_tool_type: 'default',
      tool_mode: 'default',
      experimental_supported_tools: ['shell'],
      multi_agent_version: 'v2',
      node_repl_disabled: false,
    },
  ],
});
const modelText = JSON.stringify({
  models: [
    {
      slug: 'gpt-6-luna',
      supported_reasoning_levels: ['low', 'medium', 'high'],
      shell_type: 'disabled',
      apply_patch_tool_type: null,
      tool_mode: null,
      experimental_supported_tools: [],
      multi_agent_version: null,
      node_repl_disabled: true,
    },
  ],
});
const configText = [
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
  'base_url="http://127.0.0.1:41234/v1"',
  'wire_api="responses"',
  'supports_websockets=false',
].join('\n');

type Entry = { kind: 'directory' | 'file' | 'link'; id: number; text?: string; target?: string };
class MemoryFs implements ProfileFs {
  readonly entries = new Map<string, Entry>();
  readonly mutations: string[] = [];
  failMkdir = false;
  failMarker = false;
  failConfigOpen = false;
  failConfigClose = false;
  denyPrivateInspection = false;
  nextId = 1;
  tempCounter = 0;
  constructor(readonly layout: TrustedProfileLayout) {
    for (const dir of [
      'C:\\',
      'C:\\Program Files',
      'C:\\Program Files\\OpenAI',
      'C:\\Program Files\\OpenAI\\Codex',
      'C:\\Users',
      layout.home,
      layout.primaryCodex,
      'D:\\',
      layout.customCodex!,
      'C:\\work',
      layout.project,
      'C:\\Users\\radio\\AppData',
      layout.appData,
      'C:\\Users\\radio\\AppData\\Local',
      layout.coreData,
      layout.tempBase,
      'D:\\foreign',
    ])
      this.addDir(dir);
    this.entries.set(this.key(exePath), { kind: 'file', id: this.nextId++, text: exeBytes.toString('base64') });
  }
  key(value: string) {
    return p.resolve(value).toLowerCase();
  }
  addDir(value: string) {
    const key = this.key(value);
    if (!this.entries.has(key)) this.entries.set(key, { kind: 'directory', id: this.nextId++ });
  }
  addLink(value: string, target: string) {
    this.entries.set(this.key(value), { kind: 'link', id: this.nextId++, target });
  }
  addFile(value: string, text: string) {
    this.entries.set(this.key(value), { kind: 'file', id: this.nextId++, text });
  }
  addHardlink(value: string, source: string) {
    const sourceEntry = this.entries.get(this.key(source));
    if (!sourceEntry || sourceEntry.kind !== 'file') throw new Error('SOURCE_NOT_FILE');
    this.entries.set(this.key(value), sourceEntry);
  }
  async lstat(file: string): Promise<ProfileStat> {
    const e = this.entries.get(this.key(file));
    if (!e) throw new Error('ENOENT');
    return { kind: e.kind, device: 'volume-C', fileId: String(e.id) };
  }
  async realpath(file: string): Promise<string> {
    const e = this.entries.get(this.key(file));
    if (!e) throw new Error('ENOENT');
    if (e.kind === 'link') return p.resolve(e.target!);
    return p.resolve(file);
  }
  async mkdtemp(prefix: string): Promise<string> {
    if (this.failMkdir) throw new Error('mkdir denied');
    const folder = prefix + 'fixture' + (++this.tempCounter).toString().padStart(4, '0');
    this.addDir(folder);
    this.mutations.push('mkdir:' + folder);
    return folder;
  }
  async readdir(dir: string): Promise<string[]> {
    const parent = this.key(dir);
    const values: string[] = [];
    for (const key of this.entries.keys()) {
      if (key === parent) continue;
      if (this.key(p.dirname(key)) === parent) values.push(p.basename(key));
    }
    return values;
  }
  async openNew(file: string, mode: number): Promise<ProfileFileHandle> {
    void mode;
    const key = this.key(file);
    const name = p.basename(file);
    if (this.entries.has(key) || (name === '.harness-profile-owner' && this.failMarker) || (name === 'config.toml' && this.failConfigOpen))
      throw new Error('EEXIST/injected failure');
    this.entries.set(key, { kind: 'file', id: this.nextId++, text: '' });
    this.mutations.push('open-wx:' + file);
    let closed = false;
    return {
      writeFile: async (text) => {
        if (closed) throw new Error('closed');
        this.entries.get(key)!.text = text;
        this.mutations.push('write:' + file);
      },
      sync: async () => {
        if (closed) throw new Error('closed');
      },
      close: async () => {
        if (closed) throw new Error('closed twice');
        closed = true;
        if (name === 'config.toml' && this.failConfigClose) throw new Error('close failed');
        this.mutations.push('close:' + file);
      },
    };
  }
  async readFile(file: string) {
    this.readAttempts.push(file);
    const entry = this.entries.get(this.key(file));
    if (!entry || entry.kind !== 'file') throw new Error('ENOENT');
    return entry.text ?? '';
  }
  async unlink(file: string) {
    this.entries.delete(this.key(file));
    this.mutations.push('unlink:' + file);
  }
  async rmdir(dir: string) {
    this.entries.delete(this.key(dir));
    this.mutations.push('rmdir:' + dir);
  }
  async readBytes(file: string) {
    const entry = this.entries.get(this.key(file));
    if (!entry || entry.kind !== 'file') throw new Error('ENOENT');
    return Buffer.from(entry.text!, 'base64');
  }
  readonly readAttempts: string[] = [];
}
function layout(tempBase = 'C:\\Users\\radio\\AppData\\Local\\Harness\\tmp'): TrustedProfileLayout {
  return {
    home: 'C:\\Users\\radio',
    primaryCodex: 'C:\\Users\\radio\\.codex',
    customCodex: 'D:\\CodexOverride',
    project: 'C:\\work\\repo',
    appData: 'C:\\Users\\radio\\AppData\\Roaming\\Harness',
    coreData: 'C:\\Users\\radio\\AppData\\Local\\Harness',
    tempBase,
  };
}
class FakeChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  pid = 77;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killCount = 0;
  killAction?: () => boolean;
  kill() {
    this.killCount++;
    return this.killAction?.() ?? true;
  }
  closeWith(code: number, signal: NodeJS.Signals | null = null) {
    this.exitCode = code;
    this.signalCode = signal;
    this.stdin.destroy();
    this.stdout.destroy();
    this.stderr.destroy();
    this.emit('exit', signal === null ? code : null, signal);
    this.emit('close', signal === null ? code : null, signal);
  }
}
function fixture(
  tempBase?: string,
  configure?: (fs: MemoryFs) => void,
  appServerEvents?: (child: FakeChild) => void,
  spawnThrows = false,
  bundledEvents?: (child: FakeChild) => void,
  bundledErrorBeforeSpawn = false,
) {
  const paths = layout(tempBase);
  const fakeFs = new MemoryFs(paths);
  configure?.(fakeFs);
  const children: FakeChild[] = [];
  const calls: Array<{ exe: string; args: string[]; options: Record<string, unknown> }> = [];
  const verifiedProfileReads: string[] = [];
  let raceNextProfileRead: (() => void) | undefined;
  const base = nodeProfileServices(paths, exeDigest, {
    PATH: 'PARENT_PATH_SENTINEL',
    HOME: 'PARENT_HOME_SENTINEL',
    TEMP: 'PARENT_TEMP_SENTINEL',
  });
  const services: ProfileServices = {
    ...base,
    fs: fakeFs,
    spawn: ((exe, args, options) => {
      calls.push({ exe, args, options: options as unknown as Record<string, unknown> });
      if (spawnThrows && args[0] === 'app-server') throw new Error('spawn ENOENT SECRET_SPAWN_SENTINEL');
      const child = new FakeChild();
      children.push(child);
      queueMicrotask(() => {
        if (args[0] === 'debug') {
          if (bundledEvents && bundledErrorBeforeSpawn) bundledEvents(child);
          else {
            child.emit('spawn');
            if (bundledEvents) bundledEvents(child);
            else {
              child.stdout.end(originalModelText);
              child.closeWith(0);
            }
          }
        } else {
          child.emit('spawn');
          appServerEvents?.(child);
        }
      });
      return child as never;
    }) as ProfileServices['spawn'],
    inspectDirectory: async (directory, mode) => {
      if (mode !== 'private' || fakeFs.denyPrivateInspection) throw new Error('PROFILE_PATH_DENIED');
      const info = await fakeFs.lstat(directory);
      if (info.kind !== 'directory') throw new Error('PROFILE_PATH_DENIED');
      return {
        sid: 'S-1-5-21-1001',
        canonicalPath: await fakeFs.realpath(directory),
        volume: info.device,
        fileId: info.fileId,
      };
    },
    createProfileFile: async (file, bytes) => {
      const handle = await fakeFs.openNew(file, 0o600);
      try {
        await handle.writeFile(Buffer.from(bytes).toString('utf8'), 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      const info = await fakeFs.lstat(file);
      const text = await fakeFs.readFile(file);
      return {
        canonicalPath: p.resolve(file),
        volume: info.device,
        fileId: info.fileId,
        size: Buffer.byteLength(text),
        linkCount: 1,
        sha256: createHash('sha256').update(text).digest('hex'),
      };
    },
    readProfileFile: async (file, expected) => {
      const info = await fakeFs.lstat(file);
      if (info.kind !== 'file') throw new Error('PROFILE_FILE_TYPE_DENIED');
      raceNextProfileRead?.();
      raceNextProfileRead = undefined;
      const currentEntry = fakeFs.entries.get(fakeFs.key(file));
      if (!currentEntry || currentEntry.kind !== 'file' || String(currentEntry.id) !== info.fileId)
        throw new Error('PROFILE_FILE_IDENTITY_CHANGED');
      const matching = [...fakeFs.entries.values()].filter((entry) => entry.id === Number(info.fileId));
      if (matching.length !== 1) throw new Error('PROFILE_FILE_LINK_DENIED');
      const text = await fakeFs.readFile(file);
      const identity = {
        canonicalPath: p.resolve(file),
        volume: info.device,
        fileId: info.fileId,
        size: Buffer.byteLength(text),
        linkCount: matching.length,
        sha256: createHash('sha256').update(text).digest('hex'),
      };
      if (
        expected &&
        (identity.canonicalPath.toLowerCase() !== expected.canonicalPath.toLowerCase() ||
          identity.volume !== expected.volume ||
          identity.fileId !== expected.fileId ||
          identity.size !== expected.size ||
          identity.linkCount !== expected.linkCount ||
          identity.sha256 !== expected.sha256)
      )
        throw new Error('PROFILE_FILE_IDENTITY_CHANGED');
      verifiedProfileReads.push(p.resolve(file));
      return { identity, bytes: Buffer.from(text, 'utf8') };
    },
    deleteProfileFile: async (file, expected) => {
      await services.readProfileFile(file, expected);
      await fakeFs.unlink(file);
    },
    stopTimeoutMs: 25,
  };
  return {
    paths,
    fakeFs,
    children,
    calls,
    services,
    verifiedProfileReads,
    raceProfileRead(callback: () => void) {
      raceNextProfileRead = callback;
    },
    envBefore: { ...process.env },
  };
}
async function writer(f: ReturnType<typeof fixture>) {
  return createProbeProfile(exePath, f.services);
}
function markerPath(f: ReturnType<typeof fixture>) {
  return [...f.fakeFs.entries.keys()].find((key) => key.endsWith('\\.harness-profile-owner'))!;
}

test('denied Windows roots, protected profiles, project, junctions and foreign bases cause no mutation or spawn', async () => {
  const homeUpper = layout().home.toUpperCase();
  const junctionBase = 'C:\\Users\\radio\\AppData\\Local\\Harness\\jump';
  for (const base of [
    layout().home,
    homeUpper,
    layout().primaryCodex,
    layout().customCodex,
    junctionBase,
    'D:\\foreign',
    layout().project,
    'C:\\',
  ]) {
    const f = fixture(base, (mem) => {
      if (base === junctionBase) mem.addLink(junctionBase, 'D:\\foreign');
    });
    await assert.rejects(createProbeProfile(exePath, f.services), /PROFILE_PATH_DENIED/);
    assert.deepEqual(f.fakeFs.mutations, [], 'denied path changed filesystem: ' + base);
    assert.equal(f.calls.length, 0);
  }
});

test('native directory authority denial occurs before profile creation or spawn', async () => {
  const f = fixture();
  f.fakeFs.denyPrivateInspection = true;
  await assert.rejects(createProbeProfile(exePath, f.services), /PROFILE_PATH_DENIED/);
  assert.deepEqual(f.fakeFs.mutations, []);
  assert.equal(f.calls.length, 0);
});

test('checked profile reads reject marker substitution, symbolic links, hardlinks, and new file IDs', async () => {
  const raced = fixture();
  const racedWriter = await writer(raced);
  const racedMarker = markerPath(raced);
  const markerText = await raced.fakeFs.readFile(racedMarker);
  const readAttemptsBeforeRace = [...raced.fakeFs.readAttempts];
  raced.raceProfileRead(() => raced.fakeFs.addFile(racedMarker, markerText));
  await assert.rejects(racedWriter.bundled(), /PROFILE_FILE_IDENTITY_CHANGED/);
  assert.deepEqual(
    raced.fakeFs.readAttempts.filter((file) => !readAttemptsBeforeRace.includes(file)),
    [],
    'bytes were not read after an lstat/open identity change',
  );
  assert.equal(raced.calls.length, 0);

  const symbolic = fixture();
  const symbolicWriter = await writer(symbolic);
  await symbolicWriter.bundled();
  await symbolicWriter.writeNew('catalog.json', modelText);
  const symbolicCatalog = [...symbolic.fakeFs.entries.keys()].find((key) => key.endsWith('\\catalog.json'))!;
  const symbolicReadAttempts = [...symbolic.fakeFs.readAttempts];
  symbolic.fakeFs.addLink(symbolicCatalog, 'D:\\foreign\\target.txt');
  await assert.rejects(symbolicWriter.startProbe('high'), /PROFILE_FILE_TYPE_DENIED/);
  assert.deepEqual(
    symbolic.fakeFs.readAttempts.filter((file) => !symbolicReadAttempts.includes(file)),
    [],
    'the symbolic-link target was not read',
  );
  assert.equal(symbolic.calls.length, 1, 'only synthetic bundled discovery ran');
  assert.equal(
    symbolic.fakeFs.mutations.some((entry) => entry.startsWith('unlink:') || entry.startsWith('rmdir:')),
    false,
  );

  const hardlinked = fixture();
  const hardlinkedWriter = await writer(hardlinked);
  await hardlinkedWriter.bundled();
  await hardlinkedWriter.writeNew('catalog.json', modelText);
  await hardlinkedWriter.writeNew('config.toml', configText);
  const configPath = [...hardlinked.fakeFs.entries.keys()].find((key) => key.endsWith('\\config.toml'))!;
  const hardlinkAlias = path.win32.join(hardlinked.paths.tempBase, 'config-hardlink.txt');
  hardlinked.fakeFs.addHardlink(hardlinkAlias, configPath);
  const hardlinkReadAttempts = [...hardlinked.fakeFs.readAttempts];
  await assert.rejects(hardlinkedWriter.startProbe('high'), /PROFILE_FILE_LINK_DENIED/);
  assert.deepEqual(
    hardlinked.fakeFs.readAttempts.filter((file) => !hardlinkReadAttempts.includes(file)),
    [],
    'hardlinked content was not read',
  );
  assert.equal(hardlinked.calls.length, 1, 'app-server was not spawned');
  assert.equal(
    hardlinked.fakeFs.mutations.some((entry) => entry.startsWith('unlink:') || entry.startsWith('rmdir:')),
    false,
  );
});

test('marker and independent registry bind a unique directory identity; copied marker is not ownership', async () => {
  const f = fixture();
  const w = await writer(f);
  const profile = markerPath(f).slice(0, -'\\.harness-profile-owner'.length);
  assert.ok(f.fakeFs.entries.has(f.fakeFs.key(profile)));
  const marker = await f.fakeFs.readFile(markerPath(f));
  assert.match(marker, /offline-codex-check/);
  const old = f.fakeFs.entries.get(f.fakeFs.key(profile))!;
  f.fakeFs.entries.set(f.fakeFs.key(profile), { kind: 'directory', id: old.id + 1000 });
  await assert.rejects(w.writeNew('catalog.json', modelText), /PROFILE_IDENTITY_CHANGED/);
  assert.equal(f.fakeFs.mutations.filter((x) => x.startsWith('open-wx:')).length, 1, 'only owner marker was created');
  assert.equal(f.calls.length, 0);
});

test('writes only new allowlisted files using exclusive create and fail-stops on duplicate', async () => {
  const f = fixture();
  const w = await writer(f);
  assert.match(await w.bundled(), /gpt-6-luna/);
  await w.writeNew('catalog.json', modelText);
  await assert.rejects(w.writeNew('catalog.json', modelText), /PROFILE_FILE_DENIED/);
  await assert.rejects(w.startProbe('high'), /PROFILE_FAILED/);
  assert.equal(f.calls.length, 1, 'only bundled catalog discovery may spawn');
  assert.equal(f.fakeFs.mutations.filter((x) => x.includes('catalog.json')).length, 3);
});

test('rejects catalog metadata drift and any config change before app-server can start', async () => {
  const catalogFixture = fixture();
  const catalogWriter = await writer(catalogFixture);
  await catalogWriter.bundled();
  const changedCatalog = JSON.parse(modelText) as { models: Record<string, unknown>[] };
  changedCatalog.models[0].some_new_builtin = true;
  await assert.rejects(catalogWriter.writeNew('catalog.json', JSON.stringify(changedCatalog)), /PROFILE_CATALOG_DENIED/);
  assert.equal(catalogFixture.calls.length, 1);
  assert.equal(
    [...catalogFixture.fakeFs.entries.keys()].some((key) => key.endsWith('\\catalog.json')),
    false,
  );

  const configFixture = fixture();
  const configWriter = await writer(configFixture);
  await configWriter.bundled();
  await configWriter.writeNew('catalog.json', modelText);
  await assert.rejects(
    configWriter.writeNew('config.toml', configText.replace('shell_tool=false', 'shell_tool=true')),
    /PROFILE_CONFIG_DENIED/,
  );
  await assert.rejects(configWriter.startProbe('high'), /PROFILE_FAILED/);
  assert.equal(configFixture.calls.length, 1);
  assert.equal(
    [...configFixture.fakeFs.entries.keys()].some((key) => key.endsWith('\\config.toml')),
    false,
  );

  const fileFixture = fixture();
  const fileWriter = await writer(fileFixture);
  await fileWriter.bundled();
  await fileWriter.writeNew('catalog.json', modelText);
  await fileWriter.writeNew('config.toml', configText);
  const catalogKey = [...fileFixture.fakeFs.entries.keys()].find((key) => key.endsWith('\\catalog.json'))!;
  fileFixture.fakeFs.entries.get(catalogKey)!.text = '{}';
  await assert.rejects(fileWriter.startProbe('high'), /PROFILE_FILE_IDENTITY_CHANGED/);
  assert.equal(fileFixture.calls.length, 1, 'changed catalog was rejected before app-server spawn');
});

test('probe requires the exact locked fixture files and uses an owned environment', async () => {
  const f = fixture();
  const savedEnv = JSON.stringify(Object.entries(process.env).sort(([a], [b]) => a.localeCompare(b)));
  const w = await writer(f);
  assert.match(await w.bundled(), /gpt-6-luna/);
  await w.writeNew('catalog.json', modelText);
  await w.writeNew('config.toml', configText);
  const child = await w.startProbe('high');
  const spawnCall = f.calls[1];
  assert.deepEqual(spawnCall.args.slice(0, 2), ['app-server', '--strict-config']);
  assert.equal(spawnCall.options.shell, false);
  const childEnvironment = spawnCall.options.env as NodeJS.ProcessEnv;
  assert.ok(childEnvironment.CODEX_HOME && childEnvironment.CODEX_HOME !== process.env.CODEX_HOME);
  assert.equal(childEnvironment.HOME, childEnvironment.CODEX_HOME);
  assert.ok(!JSON.stringify(childEnvironment).includes('PARENT_HOME_SENTINEL'));
  assert.ok(!JSON.stringify(childEnvironment).includes('PARENT_TEMP_SENTINEL'));
  assert.equal(JSON.stringify(Object.entries(process.env).sort(([a], [b]) => a.localeCompare(b))), savedEnv);
  child.emit('close', 0, null);
  await w.dispose();
  const afterDispose = [...f.fakeFs.mutations];
  await w.dispose();
  assert.deepEqual(f.fakeFs.mutations, afterDispose, 'successful dispose is idempotent without filesystem effects');
  assert.ok(f.fakeFs.mutations.some((x) => x.startsWith('rmdir:')));
  assert.equal(JSON.stringify(Object.entries(process.env).sort(([a], [b]) => a.localeCompare(b))), savedEnv);
});

test('latched child failure observes a later ownership rejection', async () => {
  const f = fixture();
  const w = await writer(f);
  await w.bundled();
  await w.writeNew('catalog.json', modelText);
  await w.writeNew('config.toml', configText);
  const child = await w.startProbe('high');
  assert.equal(await w.raceProcessFailure(Promise.resolve(42)), 42);
  child.emit('error', new Error('synthetic'));
  child.emit('close', 1, null);
  const mutations = [...f.fakeFs.mutations];
  const calls = f.calls.length;
  let refuse!: (error: Error) => void;
  const ownership = new Promise<void>((_, reject) => {
    refuse = reject;
  });
  await assert.rejects(w.raceProcessFailure(ownership), /PROFILE_SPAWN_FAILED/);
  refuse(new Error('PROFILE_MARKER_MISSING'));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(f.fakeFs.mutations, mutations);
  assert.equal(f.calls.length, calls);
});

test('parallel probes receive distinct roots and cleanup of one preserves the other', async () => {
  const f = fixture();
  const first = await writer(f);
  const second = await writer(f);
  await Promise.all([first.bundled(), second.bundled()]);
  const roots = [...f.fakeFs.entries.keys()].filter((key) => key.includes('harness-probe-') && !key.endsWith('.harness-profile-owner'));
  assert.ok(new Set(roots).size >= 2);
  const firstOwnerMarker = markerPath(f);
  const markers = [...f.fakeFs.entries.keys()].filter((key) => key.endsWith('\\.harness-profile-owner'));
  const secondRoot = markers.find((key) => key !== firstOwnerMarker)!.slice(0, -'\\.harness-profile-owner'.length);
  await first.dispose();
  assert.ok(f.fakeFs.entries.has(f.fakeFs.key(secondRoot)));
  assert.ok(f.fakeFs.entries.has(f.fakeFs.key(secondRoot + '\\.harness-profile-owner')));
  await second.dispose();
});

test('unknown cleanup content and marker loss fail before any deletion', async () => {
  const f = fixture();
  const w = await writer(f);
  await w.bundled();
  await w.writeNew('catalog.json', modelText);
  const root = markerPath(f).slice(0, -'\\.harness-profile-owner'.length);
  f.fakeFs.addFile(root + '\\unknown.txt', 'leave');
  const before = [...f.fakeFs.mutations];
  await assert.rejects(w.dispose(), /PROFILE_CLEANUP_UNKNOWN_FILES/);
  assert.deepEqual(f.fakeFs.mutations, before);
  assert.ok(f.fakeFs.entries.has(f.fakeFs.key(root + '\\unknown.txt')));
  await assert.rejects(w.dispose(), /PROFILE_FAILED/);
  assert.deepEqual(f.fakeFs.mutations, before, 'failed cleanup must never retry deletion');
  const lost = fixture();
  const lostWriter = await writer(lost);
  const lostRoot = markerPath(lost).slice(0, -'\\.harness-profile-owner'.length);
  lost.fakeFs.entries.delete(lost.fakeFs.key(lostRoot + '\\.harness-profile-owner'));
  const lostBefore = [...lost.fakeFs.mutations];
  await assert.rejects(lostWriter.dispose(), /PROFILE_MARKER_MISSING/);
  assert.deepEqual(lost.fakeFs.mutations, lostBefore);
});

test('one verified cleanup is allowed after a request-content refusal; successful cleanup stays idempotent', async () => {
  const f = fixture();
  const w = await writer(f);
  await w.bundled();
  await assert.rejects(w.writeNew('catalog.json', '{"models":[]}'), /PROFILE_CATALOG_DENIED/);
  const root = markerPath(f).slice(0, -'\\.harness-profile-owner'.length);
  const beforeCleanup = [...f.fakeFs.mutations];
  assert.ok(f.fakeFs.entries.has(f.fakeFs.key(root + '\\.harness-profile-owner')));
  await w.dispose();
  assert.ok(f.fakeFs.mutations.length > beforeCleanup.length);
  assert.equal(f.fakeFs.entries.has(f.fakeFs.key(root)), false);
  const afterCleanup = [...f.fakeFs.mutations];
  await w.dispose();
  assert.deepEqual(f.fakeFs.mutations, afterCleanup);
});

test('a later child error revokes cleanup-only permission after a content refusal', async () => {
  const f = fixture();
  const w = await writer(f);
  await w.bundled();
  const before = [...f.fakeFs.mutations];
  await assert.rejects(w.writeNew('catalog.json', '{"models":[]}'), /PROFILE_CATALOG_DENIED/);
  f.children[0]!.emit('error', new Error('spawn SECRET_AFTER_REFUSAL_ERROR'));
  await assert.rejects(w.dispose(), /PROFILE_FAILED/);
  assert.deepEqual(f.fakeFs.mutations, before);
});

test('a failed disposal after a live child is closed permanently cannot retry cleanup', async () => {
  const f = fixture();
  const w = await writer(f);
  await w.bundled();
  await w.writeNew('catalog.json', modelText);
  await w.writeNew('config.toml', configText);
  const child = await w.startProbe('high');
  const before = [...f.fakeFs.mutations];
  await assert.rejects(w.dispose(), /PROFILE_PROCESS_RUNNING/);
  assert.deepEqual(f.fakeFs.mutations, before);
  child.emit('close', 0, null);
  await assert.rejects(w.dispose(), /PROFILE_FAILED/);
  assert.deepEqual(f.fakeFs.mutations, before);
});

test('child error before handoff preserves a safe first code and permanently denies cleanup', async () => {
  const secret = 'SECRET_SPAWN_SENTINEL';
  const f = fixture(undefined, undefined, (child) => {
    child.emit('error', new Error('spawn ENOENT ' + secret));
    child.closeWith(-4058);
  });
  const w = await writer(f);
  await w.bundled();
  await w.writeNew('catalog.json', modelText);
  await w.writeNew('config.toml', configText);
  const mutations = [...f.fakeFs.mutations];
  await assert.rejects(w.startProbe('high'), (error: Error) => {
    assert.equal(error.message, 'PROFILE_SPAWN_FAILED');
    assert.equal(JSON.stringify(error).includes(secret), false);
    assert.equal(error.stack?.includes(secret), false);
    return true;
  });
  assert.equal(f.children[1].killCount, 0, 'already closed child is not stopped again');
  await assert.rejects(w.dispose(), /PROFILE_FAILED/);
  assert.deepEqual(f.fakeFs.mutations, mutations);
});

test('child error without close uses bounded stop and leaves cleanup permanently blocked', async () => {
  const f = fixture(undefined, undefined, (child) => child.emit('error', new Error('spawn SECRET_SPAWN_SENTINEL')));
  const w = await writer(f);
  await w.bundled();
  await w.writeNew('catalog.json', modelText);
  await w.writeNew('config.toml', configText);
  const mutations = [...f.fakeFs.mutations];
  await assert.rejects(w.startProbe('high'), (error: Error & { stopUnverified?: boolean }) => {
    assert.equal(error.message, 'PROFILE_SPAWN_FAILED');
    assert.equal(error.stopUnverified, true);
    assert.equal(error.message.includes('SECRET_SPAWN_SENTINEL'), false);
    return true;
  });
  assert.equal(f.children[1].killCount, 1);
  await assert.rejects(w.dispose(), /PROFILE_FAILED/);
  assert.deepEqual(f.fakeFs.mutations, mutations);
});

test('late bundled child error rejects capture, starts one bounded stop, and cannot restore cleanup', async () => {
  let releaseSpawn!: () => void;
  const spawned = new Promise<void>((resolve) => (releaseSpawn = resolve));
  const f = fixture(undefined, undefined, undefined, false, (child) => {
    releaseSpawn();
    setTimeout(() => child.emit('error', new Error('spawn SECRET_LATE_CHILD_ERROR')), 0);
  });
  const w = await writer(f);
  const before = [...f.fakeFs.mutations];
  const first = w.bundled();
  await spawned;
  await assert.rejects(first, (error: Error & { stopUnverified?: boolean }) => {
    assert.equal(error.message, 'PROFILE_SPAWN_FAILED');
    assert.equal(error.stopUnverified, true);
    assert.equal(error.message.includes('SECRET_LATE_CHILD_ERROR'), false);
    assert.equal(error.stack?.includes('SECRET_LATE_CHILD_ERROR'), false);
    return true;
  });
  assert.equal(f.children[0]?.killCount, 1);
  await assert.rejects(w.dispose(), /PROFILE_FAILED/);
  assert.deepEqual(f.fakeFs.mutations, before);
  f.children[0]!.closeWith(-4058);
  await assert.rejects(w.bundled(), /PROFILE_FAILED/);
  await assert.rejects(w.dispose(), /PROFILE_FAILED/);
  assert.equal(f.children[0]?.killCount, 1, 'late close does not trigger a retry or restore the writer');
});

test('ownership refusal remains the first cause when stop emits a later child error and close', async () => {
  const state: { fakeFs?: MemoryFs; profilePath: string } = { profilePath: '' };
  const secret = 'SECRET_SECONDARY_STOP_ERROR';
  const f = fixture(undefined, undefined, (child) => {
    const profileEntry = state.fakeFs!.entries.get(state.fakeFs!.key(state.profilePath))!;
    profileEntry.id++;
    child.killAction = () => {
      child.emit('error', new Error('spawn ' + secret));
      child.closeWith(-4058);
      return true;
    };
  });
  state.fakeFs = f.fakeFs;
  const w = await writer(f);
  await w.bundled();
  await w.writeNew('catalog.json', modelText);
  await w.writeNew('config.toml', configText);
  state.profilePath = w.profileRegistration().path;
  const mutations = [...f.fakeFs.mutations];
  await assert.rejects(w.startProbe('high'), (error: Error) => {
    assert.equal(error.message, 'PROFILE_IDENTITY_CHANGED');
    assert.equal(error.message.includes(secret), false);
    assert.equal(error.stack?.includes(secret), false);
    return true;
  });
  assert.equal(f.children[1]?.killCount, 1);
  await assert.rejects(w.dispose(), /PROFILE_FAILED/);
  assert.deepEqual(f.fakeFs.mutations, mutations);
});

test('early clean and unsuccessful app-server closes are not handed off', async (t) => {
  for (const [label, code, expected] of [
    ['clean', 0, 'PROFILE_PROBE_ENDED'],
    ['unsuccessful', -4058, 'PROFILE_PROBE_FAILED'],
  ] as const) {
    await t.test(label, async () => {
      const f = fixture(undefined, undefined, (child) => child.closeWith(code));
      const w = await writer(f);
      await w.bundled();
      await w.writeNew('catalog.json', modelText);
      await w.writeNew('config.toml', configText);
      const mutations = [...f.fakeFs.mutations];
      await assert.rejects(w.startProbe('high'), (error: Error) => error.message === expected);
      assert.equal(f.children[1].killCount, 0);
      await assert.rejects(w.dispose(), /PROFILE_FAILED/);
      assert.deepEqual(f.fakeFs.mutations, mutations);
    });
  }
});

test('exit without close is never re-killed and requires manual cleanup', async () => {
  const f = fixture(undefined, undefined, (child) => child.emit('exit', 1, null));
  const w = await writer(f);
  await w.bundled();
  await w.writeNew('catalog.json', modelText);
  await w.writeNew('config.toml', configText);
  const mutations = [...f.fakeFs.mutations];
  await assert.rejects(w.startProbe('high'), (error: Error & { stopUnverified?: boolean }) => {
    assert.equal(error.message, 'PROFILE_PROBE_FAILED');
    assert.equal(error.stopUnverified, true);
    return true;
  });
  assert.equal(f.children[1].killCount, 0);
  await assert.rejects(w.dispose(), /PROFILE_FAILED/);
  assert.deepEqual(f.fakeFs.mutations, mutations);
});

test('synchronous spawn throw uses fixed safe failure code and denies cleanup', async () => {
  const f = fixture(undefined, undefined, undefined, true);
  const w = await writer(f);
  await w.bundled();
  await w.writeNew('catalog.json', modelText);
  await w.writeNew('config.toml', configText);
  const mutations = [...f.fakeFs.mutations];
  await assert.rejects(w.startProbe('high'), (error: Error) => error.message === 'PROFILE_SPAWN_FAILED');
  await assert.rejects(w.dispose(), /PROFILE_FAILED/);
  assert.deepEqual(f.fakeFs.mutations, mutations);
});

test('mkdir, marker, second-file write and close failures stop before any CLI spawn', async () => {
  const cases: Array<[string, () => ReturnType<typeof fixture>]> = [
    [
      'mkdir',
      () =>
        fixture(undefined, (mem) => {
          mem.failMkdir = true;
        }),
    ],
    [
      'marker',
      () =>
        fixture(undefined, (mem) => {
          mem.failMarker = true;
        }),
    ],
    [
      'second file open',
      () =>
        fixture(undefined, (mem) => {
          mem.failConfigOpen = true;
        }),
    ],
    [
      'second file close',
      () =>
        fixture(undefined, (mem) => {
          mem.failConfigClose = true;
        }),
    ],
  ];
  for (const [label, create] of cases) {
    const f = create();
    const w = await writer(f).catch((error) => error);
    if (label === 'mkdir' || label === 'marker') {
      assert.ok(w instanceof Error, label);
      assert.equal(f.calls.length, 0);
      continue;
    }
    await w.bundled();
    await w.writeNew('catalog.json', modelText);
    await assert.rejects(w.writeNew('config.toml', configText), /PROFILE_OPERATION_FAILED/);
    await assert.rejects(w.startProbe('high'), /PROFILE_FAILED/);
    assert.equal(f.calls.length, 1, label + ': no app-server start');
  }
});
