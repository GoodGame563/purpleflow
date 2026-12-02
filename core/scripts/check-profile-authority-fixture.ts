import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, readdir, rmdir, unlink, writeFile } from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createCoreProfileIssuerForTests, type CoreProfileBootstrap } from '../src/isolated/profile-authority.js';
import { createWindowsProfileInspectorForTests, type ProfileFileIdentity } from '../src/isolated/windows-profile-authority.js';
import type { ProfileSpawn } from '../src/isolated/profile-writer.js';

class FixtureChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  pid = 150;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killCount = 0;
  killAction?: () => boolean;
  kill() {
    this.killCount++;
    if (this.killAction) return this.killAction();
    queueMicrotask(() => this.emit('close', 1, null));
    return true;
  }
  closeWith(code: number) {
    this.exitCode = code;
    this.stdin.destroy();
    this.stdout.destroy();
    this.stderr.destroy();
    this.emit('close', code, null);
  }
}

type Mode =
  | 'positive'
  | 'unknown-cleanup'
  | 'marker-restore'
  | 'base-check-failure'
  | 'post-base-check-failure'
  | 'queued-alias'
  | 'content-refusal-cleanup'
  | 'bundled-early-close'
  | 'bundled-late-error-no-close'
  | 'handoff-control'
  | 'handoff-early-close'
  | 'handoff-delayed-close'
  | 'handoff-kill-false'
  | 'handoff-kill-throws'
  | 'handoff-unverified'
  | 'handoff-error'
  | 'handoff-error-close-zero'
  | 'handoff-error-no-close'
  | 'handoff-nonzero-close'
  | 'handoff-zero-close'
  | 'handoff-error-inner-check'
  | 'handoff-error-outer-check'
  | 'handoff-postcheck-stop-error';

const syntheticCatalog = JSON.stringify({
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
const syntheticConfig = [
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

function parseArgs(): [string, string, string, Mode] {
  const [, , inspectorExe, syntheticLocalAppData, codexExe, mode] = process.argv;
  if (
    !inspectorExe ||
    !syntheticLocalAppData ||
    !codexExe ||
    ![
      'positive',
      'unknown-cleanup',
      'marker-restore',
      'base-check-failure',
      'post-base-check-failure',
      'queued-alias',
      'content-refusal-cleanup',
      'bundled-early-close',
      'bundled-late-error-no-close',
      'handoff-control',
      'handoff-early-close',
      'handoff-delayed-close',
      'handoff-kill-false',
      'handoff-kill-throws',
      'handoff-unverified',
      'handoff-error',
      'handoff-error-close-zero',
      'handoff-error-no-close',
      'handoff-nonzero-close',
      'handoff-zero-close',
      'handoff-error-inner-check',
      'handoff-error-outer-check',
      'handoff-postcheck-stop-error',
    ].includes(mode ?? '')
  ) {
    throw new Error('FIXTURE_ARGUMENTS_INVALID');
  }
  return [inspectorExe, syntheticLocalAppData, codexExe, mode as Mode];
}

async function main() {
  const [inspectorExe, syntheticLocalAppData, codexExe, mode] = parseArgs();
  const inspectorSha = createHash('sha256')
    .update(await readFile(inspectorExe))
    .digest('hex');
  const codexBytes = Buffer.from('SYNTHETIC_CODEX_EXECUTABLE_DO_NOT_LAUNCH');
  let codexCreated = false;
  try {
    await writeFile(codexExe, codexBytes, { flag: 'wx', mode: 0o600 });
    codexCreated = true;
    const codexSha = createHash('sha256').update(codexBytes).digest('hex');
    const calls: Array<{ exe: string; args: string[]; env: NodeJS.ProcessEnv; shell: boolean }> = [];
    let appServerChild: FixtureChild | undefined;
    let bundledChild: FixtureChild | undefined;
    let resolveAppServerSpawn!: () => void;
    const appServerSpawned = new Promise<void>((resolve) => (resolveAppServerSpawn = resolve));
    let resolveKill!: () => void;
    const killObserved = new Promise<void>((resolve) => (resolveKill = resolve));
    const spawnFake: ProfileSpawn = (exe, args, options) => {
      const child = new FixtureChild();
      calls.push({ exe, args: [...args], env: { ...options.env }, shell: options.shell === true });
      if (args[0] === 'debug' && args[1] === 'models' && args[2] === '--bundled') {
        bundledChild = child;
        if (mode === 'bundled-early-close') {
          child.exitCode = 1;
          child.stdin.destroy();
          child.stdout.destroy();
          child.stderr.destroy();
          child.emit('close', 1, null);
          return child as never;
        }
        queueMicrotask(() => {
          child.emit('spawn');
          if (mode === 'bundled-late-error-no-close') {
            child.killAction = () => true;
            child.stdout.end(
              JSON.stringify({
                models: [
                  {
                    slug: 'gpt-6-luna',
                    supported_reasoning_levels: ['low', 'medium', 'high'],
                    shell_type: 'default',
                    apply_patch_tool_type: 'default',
                    tool_mode: 'default',
                    experimental_supported_tools: ['shell'],
                    multi_agent_version: 'fixture',
                    node_repl_disabled: false,
                  },
                ],
              }),
            );
            setTimeout(() => child.emit('error', new Error('spawn SECRET_SYNTHETIC_LATE_CHILD_ERROR')), 10);
            return;
          }
          child.stdout.end(
            JSON.stringify({
              models: [
                {
                  slug: 'gpt-6-luna',
                  supported_reasoning_levels: ['low', 'medium', 'high'],
                  shell_type: 'default',
                  apply_patch_tool_type: 'default',
                  tool_mode: 'default',
                  experimental_supported_tools: ['shell'],
                  multi_agent_version: 'fixture',
                  node_repl_disabled: false,
                },
              ],
            }),
          );
          child.closeWith(0);
        });
      } else if (args[0] === 'app-server' && mode.startsWith('handoff-')) {
        appServerChild = child;
        child.killAction = () => {
          resolveKill();
          if (mode === 'handoff-kill-throws') throw new Error('SYNTHETIC_KILL_REFUSED');
          if (mode === 'handoff-kill-false') return false;
          if (mode === 'handoff-unverified') return true;
          if (mode === 'handoff-postcheck-stop-error') {
            child.emit('error', new Error('spawn SECRET_SYNTHETIC_STOP_ERROR'));
            child.closeWith(-4058);
            return true;
          }
          return mode === 'handoff-control';
        };
        resolveAppServerSpawn();
        queueMicrotask(() => {
          child.emit('spawn');
          if (mode === 'handoff-early-close') child.closeWith(1);
          else if (mode === 'handoff-error' || mode === 'handoff-error-close-zero' || mode === 'handoff-error-no-close') {
            child.emit('error', new Error('spawn ENOENT SECRET_SYNTHETIC_CHILD_ERROR'));
            if (mode !== 'handoff-error-no-close') child.closeWith(mode === 'handoff-error' ? -4058 : 0);
          } else if (mode === 'handoff-nonzero-close') child.closeWith(-4058);
          else if (mode === 'handoff-zero-close') child.closeWith(0);
        });
      } else {
        throw new Error('FIXTURE_CODEX_SPAWN_DENIED');
      }
      return child as never;
    };
    const parentEnv = JSON.stringify(Object.entries(process.env).sort(([a], [b]) => a.localeCompare(b)));
    const nativeInspector = await createWindowsProfileInspectorForTests(inspectorExe, inspectorSha, syntheticLocalAppData);
    let injectedRoot = '';
    let injectBaseFailure = false;
    let failRootCheckNumber = 0;
    let rootCheckCount = 0;
    let childCheckCount = 0;
    let pauseBaseCheck = false;
    let checkEntered!: () => void;
    let releaseCheck!: () => void;
    const entered = new Promise<void>((resolve) => (checkEntered = resolve));
    const barrier = new Promise<void>((resolve) => (releaseCheck = resolve));
    const inspector = {
      known: () => nativeInspector.known(),
      createProbeRoot: (nonce: string, parent: Awaited<ReturnType<typeof nativeInspector.check>>) =>
        nativeInspector.createProbeRoot(nonce, parent),
      createFile: (target: string, bytes: Uint8Array) => nativeInspector.createFile(target, bytes),
      readFile: (target: string, expected?: ProfileFileIdentity) => nativeInspector.readFile(target, expected),
      deleteFile: (target: string, expected: ProfileFileIdentity) => nativeInspector.deleteFile(target, expected),
      async check(target: string, checkMode: 'private' | 'ancestor') {
        if (
          appServerChild &&
          path.win32.resolve(target).toLowerCase() === path.win32.resolve(childPath).toLowerCase() &&
          (mode === 'handoff-error-inner-check' || mode === 'handoff-error-outer-check')
        ) {
          childCheckCount++;
          const targetCount = mode === 'handoff-error-inner-check' ? 1 : 2;
          if (childCheckCount === targetCount) {
            appServerChild.emit('error', new Error('spawn ENOENT SECRET_SYNTHETIC_CHILD_ERROR'));
            appServerChild.closeWith(-4058);
          }
        }
        if (injectedRoot && path.win32.resolve(target).toLowerCase() === path.win32.resolve(injectedRoot).toLowerCase()) {
          if (failRootCheckNumber && ++rootCheckCount === failRootCheckNumber) throw new Error('PROFILE_BASE_NATIVE_CHECK_INJECTED');
          if (injectBaseFailure) {
            injectBaseFailure = false;
            throw new Error('PROFILE_BASE_NATIVE_CHECK_INJECTED');
          }
          if (pauseBaseCheck) {
            pauseBaseCheck = false;
            checkEntered();
            await barrier;
            throw new Error('PROFILE_BASE_NATIVE_CHECK_INJECTED');
          }
        }
        return nativeInspector.check(target, checkMode);
      },
    };
    const bootstrap: CoreProfileBootstrap = {
      inspectorSha256: inspectorSha,
      async codexInstallation() {
        return { executable: codexExe, sha256: codexSha };
      },
      async protectedPaths() {
        return { projects: [] };
      },
    };
    const issuer = await createCoreProfileIssuerForTests(bootstrap, inspector, {
      spawn: spawnFake,
      envSource: {
        SystemRoot: process.env.SystemRoot,
        HOME: 'PARENT_HOME_SENTINEL',
        USERPROFILE: 'PARENT_USERPROFILE_SENTINEL',
        CODEX_HOME: 'PARENT_CODEX_HOME_SENTINEL',
        TMP: 'PARENT_TMP_SENTINEL',
        TEMP: 'PARENT_TEMP_SENTINEL',
      },
      stopTimeoutMs: 100,
    });
    const before = await readdir(syntheticLocalAppData);
    const writer = await issuer.openProbeProfile();
    const afterOpen = await readdir(syntheticLocalAppData);
    const newRoots = afterOpen.filter((entry) => !before.includes(entry));
    assert.equal(newRoots.length, 1);
    assert.match(newRoots[0], /^PurpleFlow-Probe-[a-f\d]{32}$/);
    const root = path.join(syntheticLocalAppData, newRoots[0]);
    injectedRoot = root;
    const rootIdentity = await nativeInspector.check(root, 'private');
    const alias = { ...writer };
    const baseMarkerPath = path.join(root, '.harness-profile-base-owner');
    const baseMarkerFile = await nativeInspector.readFile(baseMarkerPath);
    const baseMarkerText = Buffer.from(baseMarkerFile.bytes).toString('utf8');
    const childName = (await readdir(root)).find((entry) => entry !== '.harness-profile-base-owner')!;
    assert.match(childName, /^harness-probe-[A-Za-z0-9_-]+$/);
    const childPath = path.join(root, childName);
    const childIdentity = await nativeInspector.check(childPath, 'private');
    const profileMarkerPath = path.join(childPath, '.harness-profile-owner');
    const profileMarkerFile = await nativeInspector.readFile(profileMarkerPath);
    const profileMarkerText = Buffer.from(profileMarkerFile.bytes).toString('utf8');

    const manuallyDisposeOwnedBase = async (
      ownedFiles: Record<string, { identity: ProfileFileIdentity; bytes: Uint8Array }> = {},
      rootMarkerIdentity = baseMarkerFile.identity,
    ) => {
      assert.deepEqual(await nativeInspector.check(root, 'private'), rootIdentity);
      const entries = (await readdir(root)).sort();
      assert.deepEqual(entries, ['.harness-profile-base-owner', childName].sort());
      assert.deepEqual(await nativeInspector.check(childPath, 'private'), childIdentity);
      const baseChecked = await nativeInspector.readFile(baseMarkerPath, rootMarkerIdentity);
      assert.equal(Buffer.from(baseChecked.bytes).toString('utf8'), baseMarkerText);
      const profileEntries = (await readdir(childPath)).sort();
      assert.deepEqual(profileEntries, ['.harness-profile-owner', ...Object.keys(ownedFiles)].sort());
      const checkedMarker = await nativeInspector.readFile(profileMarkerPath, profileMarkerFile.identity);
      assert.deepEqual(Buffer.from(checkedMarker.bytes), Buffer.from(profileMarkerFile.bytes));
      assert.ok(profileMarkerText.includes('offline-codex-check'));
      for (const [name, expected] of Object.entries(ownedFiles)) {
        const checked = await nativeInspector.readFile(path.join(childPath, name), expected.identity);
        assert.deepEqual(Buffer.from(checked.bytes), Buffer.from(expected.bytes));
      }
      assert.deepEqual(await nativeInspector.check(childPath, 'private'), childIdentity);
      for (const [name, expected] of Object.entries(ownedFiles)) {
        await nativeInspector.deleteFile(path.join(childPath, name), expected.identity);
      }
      await nativeInspector.deleteFile(profileMarkerPath, profileMarkerFile.identity);
      await rmdir(childPath);
      assert.deepEqual(await nativeInspector.check(root, 'private'), rootIdentity);
      const baseBeforeDelete = await nativeInspector.readFile(baseMarkerPath, rootMarkerIdentity);
      assert.equal(Buffer.from(baseBeforeDelete.bytes).toString('utf8'), baseMarkerText);
      await nativeInspector.deleteFile(baseMarkerPath, rootMarkerIdentity);
      await rmdir(root);
    };

    if (mode === 'marker-restore') {
      const markerPath = path.join(root, '.harness-profile-base-owner');
      const marker = await readFile(markerPath, 'utf8');
      await unlink(markerPath);
      await assert.rejects(writer.bundled(), /PROFILE_MARKER_MISSING/);
      await writeFile(markerPath, marker, { flag: 'wx' });
      const restoredMarker = await nativeInspector.readFile(markerPath);
      const before = await readdir(root);
      await assert.rejects(alias.bundled(), /PROFILE_FAILED/);
      await assert.rejects(alias.writeNew('catalog.json', '{}'), /PROFILE_FAILED/);
      await assert.rejects(alias.startProbe('high'), /PROFILE_FAILED/);
      await assert.rejects(alias.dispose(), /PROFILE_FAILED/);
      assert.equal(calls.length, 0);
      assert.deepEqual(await readdir(root), before);
      assert.equal(marker, baseMarkerText);
      await manuallyDisposeOwnedBase({}, restoredMarker.identity);
      return;
    }

    if (mode === 'bundled-early-close') {
      await assert.rejects(writer.bundled(), /PROFILE_SPAWN_FAILED/);
      assert.equal(calls.length, 1, 'only synthetic bundled discovery ran');
      const before = await readdir(root);
      await assert.rejects(alias.bundled(), /PROFILE_FAILED/);
      await assert.rejects(alias.writeNew('catalog.json', '{}'), /PROFILE_FAILED/);
      await assert.rejects(alias.startProbe('high'), /PROFILE_FAILED/);
      await assert.rejects(alias.dispose(), /PROFILE_FAILED/);
      assert.deepEqual(await readdir(root), before);
      await manuallyDisposeOwnedBase();
      return;
    }

    if (mode === 'bundled-late-error-no-close') {
      const first = writer.bundled();
      await new Promise<void>((resolve) => setTimeout(resolve, 30));
      const queued = alias.writeNew('catalog.json', '{}');
      await assert.rejects(first, (error: Error & { stopUnverified?: boolean }) => {
        assert.equal(error.message, 'PROFILE_SPAWN_FAILED');
        assert.equal(error.stopUnverified, true);
        assert.equal(error.stack?.includes('SECRET_SYNTHETIC_LATE_CHILD_ERROR'), false);
        return true;
      });
      await assert.rejects(queued, /PROFILE_FAILED/);
      assert.equal(calls.length, 1, 'only synthetic bundled discovery ran');
      assert.equal(appServerChild, undefined);
      const before = await readdir(root);
      const beforeChild = await readdir(childPath);
      assert.deepEqual(before, ['.harness-profile-base-owner', childName].sort());
      assert.deepEqual(beforeChild, ['.harness-profile-owner']);
      await assert.rejects(writer.dispose(), /PROFILE_FAILED/);
      assert.deepEqual(await readdir(root), before);
      assert.deepEqual(await readdir(childPath), beforeChild);
      bundledChild?.closeWith(1);
      await manuallyDisposeOwnedBase();
      return;
    }

    if (mode === 'base-check-failure' || mode === 'post-base-check-failure' || mode === 'queued-alias') {
      const marker = await readFile(path.join(root, '.harness-profile-base-owner'), 'utf8');
      if (mode === 'base-check-failure') {
        injectBaseFailure = true;
        await assert.rejects(writer.bundled(), /PROFILE_BASE_NATIVE_CHECK_INJECTED/);
      } else if (mode === 'post-base-check-failure') {
        failRootCheckNumber = 2;
        await assert.rejects(writer.bundled(), /PROFILE_BASE_NATIVE_CHECK_INJECTED/);
      } else {
        pauseBaseCheck = true;
        const first = writer.bundled();
        await entered;
        const queued = alias.writeNew('catalog.json', '{}');
        releaseCheck();
        await assert.rejects(first, /PROFILE_BASE_NATIVE_CHECK_INJECTED/);
        await assert.rejects(queued, /PROFILE_BASE_NATIVE_CHECK_INJECTED|PROFILE_FAILED/);
      }
      const before = await readdir(root);
      await assert.rejects(alias.bundled(), /PROFILE_FAILED/);
      await assert.rejects(alias.writeNew('catalog.json', '{}'), /PROFILE_FAILED/);
      await assert.rejects(alias.startProbe('high'), /PROFILE_FAILED/);
      await assert.rejects(alias.dispose(), /PROFILE_FAILED/);
      assert.equal(calls.length, mode === 'post-base-check-failure' ? 1 : 0);
      assert.deepEqual(await readdir(root), before);
      assert.equal(marker, baseMarkerText);
      await manuallyDisposeOwnedBase();
      return;
    }

    if (mode === 'content-refusal-cleanup') {
      assert.match(await writer.bundled(), /gpt-6-luna/);
      await assert.rejects(writer.writeNew('catalog.json', '{"models":[]}'), /PROFILE_CATALOG_DENIED/);
      assert.equal(calls.length, 1, 'only synthetic bundled discovery ran');
      const beforeAliases = await readdir(root);
      await assert.rejects(alias.bundled(), /PROFILE_FAILED/);
      await assert.rejects(alias.writeNew('catalog.json', '{}'), /PROFILE_FAILED/);
      await assert.rejects(alias.startProbe('high'), /PROFILE_FAILED/);
      assert.deepEqual(await readdir(root), beforeAliases);
      assert.equal(calls.length, 1, 'failed aliases perform no more spawn');
      await writer.dispose();
      assert.deepEqual(await readdir(syntheticLocalAppData), before);
      return;
    }

    if (mode.startsWith('handoff-')) {
      assert.match(await writer.bundled(), /gpt-6-luna/);
      await writer.writeNew('catalog.json', syntheticCatalog);
      await writer.writeNew('config.toml', syntheticConfig);
      const catalogPath = path.join(childPath, 'catalog.json');
      const configPath = path.join(childPath, 'config.toml');
      const catalogFile = await nativeInspector.readFile(catalogPath);
      const configFile = await nativeInspector.readFile(configPath);
      assert.equal(Buffer.from(catalogFile.bytes).toString('utf8'), syntheticCatalog);
      assert.equal(Buffer.from(configFile.bytes).toString('utf8'), syntheticConfig);
      const ownedFiles = {
        'catalog.json': { identity: catalogFile.identity, bytes: catalogFile.bytes },
        'config.toml': { identity: configFile.identity, bytes: configFile.bytes },
      };
      const beforeRoot = await readdir(root);
      const beforeChild = await readdir(childPath);
      if (
        [
          'handoff-delayed-close',
          'handoff-kill-false',
          'handoff-kill-throws',
          'handoff-unverified',
          'handoff-postcheck-stop-error',
        ].includes(mode)
      )
        failRootCheckNumber = 2;

      if (mode === 'handoff-control') {
        const handed = await writer.startProbe('high');
        assert.equal(handed, appServerChild);
        assert.equal(appServerChild?.killCount, 0, 'successful handoff does not stop the child');
        assert.equal(calls.length, 2);
        appServerChild!.closeWith(0);
        await writer.dispose();
        assert.deepEqual(await readdir(syntheticLocalAppData), before);
        return;
      }

      if (
        mode === 'handoff-early-close' ||
        mode === 'handoff-error' ||
        mode === 'handoff-error-close-zero' ||
        mode === 'handoff-error-no-close' ||
        mode === 'handoff-nonzero-close' ||
        mode === 'handoff-zero-close' ||
        mode === 'handoff-error-inner-check' ||
        mode === 'handoff-error-outer-check' ||
        mode === 'handoff-postcheck-stop-error'
      ) {
        const expectedCode =
          mode === 'handoff-error' ||
          mode === 'handoff-error-close-zero' ||
          mode === 'handoff-error-no-close' ||
          mode === 'handoff-error-inner-check' ||
          mode === 'handoff-error-outer-check'
            ? 'PROFILE_SPAWN_FAILED'
            : mode === 'handoff-postcheck-stop-error'
              ? 'PROFILE_BASE_NATIVE_CHECK_INJECTED'
              : mode === 'handoff-zero-close'
                ? 'PROFILE_PROBE_ENDED'
                : 'PROFILE_PROBE_FAILED';
        const first = writer.startProbe('high');
        await appServerSpawned;
        const queued = alias.bundled();
        await assert.rejects(first, (error: Error & { stopUnverified?: boolean }) => {
          assert.equal(error.message, expectedCode);
          assert.equal(error.stack?.includes('SECRET_SYNTHETIC_CHILD_ERROR'), false);
          if (mode === 'handoff-error-no-close') assert.equal(error.stopUnverified, true);
          else assert.equal(error.stopUnverified, false);
          return true;
        });
        await assert.rejects(queued, /PROFILE_FAILED/);
        assert.ok(appServerChild);
        assert.equal(appServerChild.killCount, mode === 'handoff-error-no-close' || mode === 'handoff-postcheck-stop-error' ? 1 : 0);
        await assert.rejects(alias.bundled(), /PROFILE_FAILED/);
        await assert.rejects(writer.dispose(), /PROFILE_FAILED/);
        assert.deepEqual(await readdir(root), beforeRoot);
        assert.deepEqual(await readdir(childPath), beforeChild);
        await manuallyDisposeOwnedBase(ownedFiles);
        assert.deepEqual(await readdir(syntheticLocalAppData), before);
        return;
      }

      let firstSettled = false;
      let queuedSettled = false;
      const first = writer.startProbe('high').finally(() => (firstSettled = true));
      await appServerSpawned;
      await killObserved;
      assert.ok(appServerChild);
      const queued = alias.bundled().finally(() => (queuedSettled = true));
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(firstSettled, false, 'startProbe waits for a verified close');
      assert.equal(queuedSettled, false, 'the issuer queue remains held while close is pending');
      assert.deepEqual(await readdir(root), beforeRoot);
      assert.deepEqual(await readdir(childPath), beforeChild);

      if (mode === 'handoff-unverified') {
        await assert.rejects(first, (error: Error & { stopUnverified?: boolean }) => {
          assert.equal(error.message, 'PROFILE_BASE_NATIVE_CHECK_INJECTED');
          assert.equal(error.stopUnverified, true);
          return true;
        });
        await assert.rejects(queued, /PROFILE_FAILED/);
        assert.equal(appServerChild!.killCount, 1);
        assert.deepEqual(await readdir(root), beforeRoot);
        assert.deepEqual(await readdir(childPath), beforeChild);
        await assert.rejects(writer.dispose(), /PROFILE_FAILED/);
        appServerChild!.closeWith(1);
      } else {
        appServerChild!.closeWith(1);
        await assert.rejects(first, (error: Error & { stopUnverified?: boolean }) => {
          assert.equal(error.message, 'PROFILE_BASE_NATIVE_CHECK_INJECTED');
          assert.equal(error.stopUnverified, false);
          return true;
        });
        await assert.rejects(queued, /PROFILE_FAILED/);
        assert.equal(appServerChild!.killCount, 1);
        assert.deepEqual(await readdir(root), beforeRoot);
        assert.deepEqual(await readdir(childPath), beforeChild);
        await assert.rejects(writer.dispose(), /PROFILE_FAILED/);
      }
      await manuallyDisposeOwnedBase(ownedFiles);
      assert.deepEqual(await readdir(syntheticLocalAppData), before);
      return;
    }

    const rootIdentityPositive = rootIdentity;
    const bundled = await writer.bundled();
    assert.match(bundled, /gpt-6-luna/);
    const catalog = JSON.stringify({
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
    await writer.writeNew('catalog.json', catalog);
    assert.deepEqual(
      calls.map((call) => call.args[0]),
      ['debug'],
    );
    assert.equal(calls[0].exe, codexExe);
    assert.equal(calls[0].shell, false);
    assert.ok(calls[0].env.CODEX_HOME && calls[0].env.CODEX_HOME.startsWith(root));
    for (const sentinel of [
      'PARENT_HOME_SENTINEL',
      'PARENT_USERPROFILE_SENTINEL',
      'PARENT_CODEX_HOME_SENTINEL',
      'PARENT_TMP_SENTINEL',
      'PARENT_TEMP_SENTINEL',
    ]) {
      assert.ok(!JSON.stringify(calls[0].env).includes(sentinel));
    }
    assert.equal(JSON.stringify(Object.entries(process.env).sort(([a], [b]) => a.localeCompare(b))), parentEnv);

    if (mode === 'unknown-cleanup') {
      const unknownPath = path.join(root, 'unknown.txt');
      await writeFile(unknownPath, 'OWNED_FIXTURE_UNKNOWN_SENTINEL', { flag: 'wx' });
      const unknownFile = await nativeInspector.readFile(unknownPath);
      assert.equal(Buffer.from(unknownFile.bytes).toString('utf8'), 'OWNED_FIXTURE_UNKNOWN_SENTINEL');
      const beforeDispose = await readdir(root);
      await assert.rejects(writer.dispose(), /PROFILE_CLEANUP_UNKNOWN_FILES/);
      assert.deepEqual(await readdir(root), beforeDispose);
      assert.deepEqual(await nativeInspector.check(root, 'private'), rootIdentityPositive);
      const child = beforeDispose.find((entry) => entry.startsWith('harness-probe-'))!;
      const childPath = path.join(root, child);
      const catalogPath = path.join(childPath, 'catalog.json');
      const catalogFile = await nativeInspector.readFile(catalogPath);
      assert.equal(Buffer.from(catalogFile.bytes).toString('utf8'), catalog);
      await nativeInspector.deleteFile(unknownPath, unknownFile.identity);
      const beforeRetry = await readdir(root);
      await assert.rejects(writer.dispose(), /PROFILE_FAILED/);
      assert.deepEqual(await readdir(root), beforeRetry);
      assert.deepEqual(await nativeInspector.check(root, 'private'), rootIdentityPositive);
      const childIdentity = await nativeInspector.check(childPath, 'private');
      assert.deepEqual((await readdir(childPath)).sort(), ['.harness-profile-owner', 'catalog.json']);
      assert.deepEqual(await nativeInspector.check(childPath, 'private'), childIdentity);
      await manuallyDisposeOwnedBase({ 'catalog.json': { identity: catalogFile.identity, bytes: catalogFile.bytes } });
      return;
    }
    const parallelWriter = await issuer.openProbeProfile();
    const parallelWriter2 = await issuer.openProbeProfile();
    const otherRoots = (await readdir(syntheticLocalAppData)).filter((entry) => !before.includes(entry) && entry !== newRoots[0]);
    assert.equal(otherRoots.length, 2);
    const secondRoot = path.join(syntheticLocalAppData, otherRoots[0]);
    const thirdRoot = path.join(syntheticLocalAppData, otherRoots[1]);
    const secondIdentity = await nativeInspector.check(secondRoot, 'private');
    const thirdIdentity = await nativeInspector.check(thirdRoot, 'private');
    assert.notDeepEqual(secondIdentity, rootIdentity);
    assert.notDeepEqual(thirdIdentity, rootIdentity);
    assert.notDeepEqual(secondIdentity, thirdIdentity);
    const parallelOutputs = await Promise.all([parallelWriter.bundled(), parallelWriter2.bundled()]);
    assert.ok(parallelOutputs.every((output) => output.includes('gpt-6-luna')));
    assert.equal(calls.length, 3);
    await parallelWriter2.dispose();
    await parallelWriter.dispose();
    assert.deepEqual(await nativeInspector.check(root, 'private'), rootIdentityPositive);
    await writer.dispose();
    assert.deepEqual(await readdir(syntheticLocalAppData), before);
    assert.equal(JSON.stringify(Object.entries(process.env).sort(([a], [b]) => a.localeCompare(b))), parentEnv);
  } finally {
    if (codexCreated) {
      const current = await readFile(codexExe).catch(() => undefined);
      if (!current || !current.equals(codexBytes)) {
        process.stderr.write('CODEX_FIXTURE_CLEANUP_IDENTITY_CHANGED\n');
        process.exitCode = 1;
      } else {
        try {
          await unlink(codexExe);
        } catch {
          process.stderr.write('CODEX_FIXTURE_CLEANUP_FAILED\n');
          process.exitCode = 1;
        }
      }
    }
  }
}

if (import.meta.url === pathToFileURL(path.resolve(process.argv[1] ?? '')).href) {
  main().catch((error) => {
    process.stderr.write('PROFILE_AUTHORITY_FIXTURE_FAILED ' + (error instanceof Error ? error.message : 'unknown') + '\n');
    process.exitCode = 1;
  });
}
