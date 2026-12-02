import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, readdir, unlink, writeFile } from 'node:fs/promises';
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

function parseArgs(): [string, string, string, 'positive' | 'unknown-cleanup'] {
  const [, , inspectorExe, syntheticLocalAppData, codexExe, mode] = process.argv;
  if (!inspectorExe || !syntheticLocalAppData || !codexExe || (mode !== 'positive' && mode !== 'unknown-cleanup')) {
    throw new Error('FIXTURE_ARGUMENTS_INVALID');
  }
  return [inspectorExe, syntheticLocalAppData, codexExe, mode];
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
    const inspector = await createWindowsProfileInspectorForTests(inspectorExe, inspectorSha, syntheticLocalAppData);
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
    const rootIdentity = await inspector.check(root, 'private');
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
      assert.deepEqual(await inspector.check(root, 'private'), rootIdentity);
      const child = beforeDispose.find((entry) => entry.startsWith('harness-probe-'))!;
      const childPath = path.join(root, child);
      const profileMarker = path.join(childPath, '.harness-profile-owner');
      assert.ok(await readFile(profileMarker, 'utf8'));
      await unlink(unknownPath);
    }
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
