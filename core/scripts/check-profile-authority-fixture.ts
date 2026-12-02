import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, readdir, rmdir, unlink, writeFile } from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createCoreProfileIssuerForTests, type CoreProfileBootstrap } from '../src/isolated/profile-authority.js';
import { createWindowsProfileInspectorForTests } from '../src/isolated/windows-profile-authority.js';
import type { ProfileSpawn } from '../src/isolated/profile-writer.js';

class FixtureChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  pid = 150;
  kill() {
    queueMicrotask(() => this.emit('close', 1, null));
    return true;
  }
}

type Mode =
  | 'positive'
  | 'unknown-cleanup'
  | 'marker-restore'
  | 'base-check-failure'
  | 'post-base-check-failure'
  | 'queued-alias'
  | 'content-refusal-cleanup';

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
    const spawnFake: ProfileSpawn = (exe, args, options) => {
      const child = new FixtureChild();
      calls.push({ exe, args: [...args], env: { ...options.env }, shell: options.shell === true });
      if (args[0] !== 'debug' || args[1] !== 'models' || args[2] !== '--bundled') throw new Error('FIXTURE_CODEX_SPAWN_DENIED');
      queueMicrotask(() => {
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
        child.emit('close', 0, null);
      });
      return child as never;
    };
    const parentEnv = JSON.stringify(Object.entries(process.env).sort(([a], [b]) => a.localeCompare(b)));
    const nativeInspector = await createWindowsProfileInspectorForTests(inspectorExe, inspectorSha, syntheticLocalAppData);
    let injectedRoot = '';
    let injectBaseFailure = false;
    let failRootCheckNumber = 0;
    let rootCheckCount = 0;
    let pauseBaseCheck = false;
    let checkEntered!: () => void;
    let releaseCheck!: () => void;
    const entered = new Promise<void>((resolve) => (checkEntered = resolve));
    const barrier = new Promise<void>((resolve) => (releaseCheck = resolve));
    const inspector = {
      known: () => nativeInspector.known(),
      createProbeRoot: (nonce: string, parent: Awaited<ReturnType<typeof nativeInspector.check>>) =>
        nativeInspector.createProbeRoot(nonce, parent),
      async check(target: string, mode: 'private' | 'ancestor') {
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
        return nativeInspector.check(target, mode);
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
    const baseMarkerText = await readFile(baseMarkerPath, 'utf8');

    const manuallyDisposeEmptyBase = async () => {
      assert.deepEqual(await nativeInspector.check(root, 'private'), rootIdentity);
      const entries = (await readdir(root)).sort();
      assert.equal(entries.length, 2);
      assert.ok(entries.includes('.harness-profile-base-owner'));
      assert.equal(await readFile(baseMarkerPath, 'utf8'), baseMarkerText);
      const childName = entries.find((entry) => entry !== '.harness-profile-base-owner')!;
      assert.match(childName, /^harness-probe-[A-Za-z0-9_-]+$/);
      const childPath = path.join(root, childName);
      const childIdentity = await nativeInspector.check(childPath, 'private');
      assert.deepEqual(await readdir(childPath), ['.harness-profile-owner']);
      const profileMarker = path.join(childPath, '.harness-profile-owner');
      const profileMarkerText = await readFile(profileMarker, 'utf8');
      assert.ok(profileMarkerText.includes('offline-codex-check'));
      assert.deepEqual(await nativeInspector.check(childPath, 'private'), childIdentity);
      await unlink(profileMarker);
      await rmdir(childPath);
      assert.deepEqual(await nativeInspector.check(root, 'private'), rootIdentity);
      await unlink(baseMarkerPath);
      await rmdir(root);
    };

    if (mode === 'marker-restore') {
      const markerPath = path.join(root, '.harness-profile-base-owner');
      const marker = await readFile(markerPath, 'utf8');
      await unlink(markerPath);
      await assert.rejects(writer.bundled(), /PROFILE_MARKER_MISSING/);
      await writeFile(markerPath, marker, { flag: 'wx' });
      const before = await readdir(root);
      await assert.rejects(alias.bundled(), /PROFILE_FAILED/);
      await assert.rejects(alias.writeNew('catalog.json', '{}'), /PROFILE_FAILED/);
      await assert.rejects(alias.startProbe('high'), /PROFILE_FAILED/);
      await assert.rejects(alias.dispose(), /PROFILE_FAILED/);
      assert.equal(calls.length, 0);
      assert.deepEqual(await readdir(root), before);
      assert.equal(marker, baseMarkerText);
      await manuallyDisposeEmptyBase();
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
      await manuallyDisposeEmptyBase();
      return;
    }

    if (mode === 'content-refusal-cleanup') {
      assert.match(await writer.bundled(), /gpt-6-luna/);
      await assert.rejects(writer.writeNew('catalog.json', '{"models":[]}'), /PROFILE_FAIL_STOP/);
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
      const beforeDispose = await readdir(root);
      await assert.rejects(writer.dispose(), /PROFILE_CLEANUP_UNKNOWN_FILES/);
      assert.deepEqual(await readdir(root), beforeDispose);
      assert.deepEqual(await nativeInspector.check(root, 'private'), rootIdentityPositive);
      const child = beforeDispose.find((entry) => entry.startsWith('harness-probe-'))!;
      const childPath = path.join(root, child);
      const profileMarker = path.join(childPath, '.harness-profile-owner');
      const profileMarkerText = await readFile(profileMarker, 'utf8');
      const catalogPath = path.join(childPath, 'catalog.json');
      assert.equal(await readFile(catalogPath, 'utf8'), catalog);
      await unlink(unknownPath);
      const beforeRetry = await readdir(root);
      await assert.rejects(writer.dispose(), /PROFILE_FAILED/);
      assert.deepEqual(await readdir(root), beforeRetry);
      assert.deepEqual(await nativeInspector.check(root, 'private'), rootIdentityPositive);
      const childIdentity = await nativeInspector.check(childPath, 'private');
      assert.deepEqual((await readdir(childPath)).sort(), ['.harness-profile-owner', 'catalog.json']);
      assert.equal(await readFile(profileMarker, 'utf8'), profileMarkerText);
      assert.deepEqual(await nativeInspector.check(childPath, 'private'), childIdentity);
      await unlink(catalogPath);
      await unlink(profileMarker);
      await rmdir(childPath);
      assert.deepEqual(await nativeInspector.check(root, 'private'), rootIdentityPositive);
      assert.equal(await readFile(baseMarkerPath, 'utf8'), baseMarkerText);
      await unlink(baseMarkerPath);
      await rmdir(root);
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
      if (!current || !current.equals(codexBytes)) throw new Error('CODEX_FIXTURE_IDENTITY_CHANGED');
      await unlink(codexExe);
    }
  }
}

if (import.meta.url === pathToFileURL(path.resolve(process.argv[1] ?? '')).href) {
  main().catch((error) => {
    process.stderr.write('PROFILE_AUTHORITY_FIXTURE_FAILED ' + (error instanceof Error ? error.message : 'unknown') + '\n');
    process.exitCode = 1;
  });
}
