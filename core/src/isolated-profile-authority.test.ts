import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { link, mkdtemp, readFile, readdir, rename, rmdir, stat, symlink, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { createWindowsProfileInspector, createWindowsProfileInspectorForTests } from './isolated/windows-profile-authority.js';

const execFileAsync = promisify(execFile);
const coreDir = path.resolve(import.meta.dirname, '..');
const csc = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
const authorityDir = path.join(coreDir, 'dist', 'native', 'profile-authority');

async function run(exe: string, args: string[] = []): Promise<string> {
  const { stdout } = await execFileAsync(exe, args, { windowsHide: true, shell: false, timeout: 10000 });
  return stdout.trimEnd();
}

async function compileFixture(out: string) {
  await execFileAsync(
    csc,
    [
      '/nologo',
      '/noconfig',
      '/target:exe',
      '/platform:x64',
      '/optimize+',
      '/out:' + out,
      path.join(coreDir, 'native', 'profile-authority', 'tests', 'Fixture.cs'),
    ],
    { cwd: coreDir, windowsHide: true, shell: false, timeout: 30000 },
  );
}
async function compileTestAuthority(out: string) {
  await execFileAsync(
    csc,
    [
      '/nologo',
      '/noconfig',
      '/target:exe',
      '/platform:x64',
      '/optimize+',
      '/define:PROFILE_AUTHORITY_TEST',
      '/out:' + out,
      path.join(coreDir, 'native', 'profile-authority', 'ProfileAuthority.cs'),
    ],
    { cwd: coreDir, windowsHide: true, shell: false, timeout: 30000 },
  );
}

async function verifyFixtureTree(paths: string[]) {
  const [base, positive, unsafeParent, unsafeChild, inheritParent, inheritChild, syntheticParent, sentinel] = paths;
  assert.deepEqual((await readdir(base)).sort(), ['inherit', 'positive', 'synthetic-local', 'unsafe']);
  assert.deepEqual(await readdir(positive), []);
  assert.deepEqual(await readdir(unsafeParent), ['child']);
  assert.deepEqual(await readdir(inheritParent), ['child']);
  assert.deepEqual(await readdir(syntheticParent), ['sentinel']);
  assert.equal(await readFile(path.join(sentinel, 'config.toml'), 'utf8'), 'SYNTHETIC_PARENT_CONFIG_SENTINEL');
  for (const dir of paths) assert.ok((await stat(dir)).isDirectory());
  let cleaned = false;
  return async () => {
    if (cleaned) return;
    for (const file of [positive, unsafeChild, inheritChild]) assert.ok((await stat(file)).isDirectory());
    await rmdir(positive);
    await rmdir(unsafeChild);
    await rmdir(unsafeParent);
    await rmdir(inheritChild);
    await rmdir(inheritParent);
    assert.equal(await readFile(path.join(sentinel, 'config.toml'), 'utf8'), 'SYNTHETIC_PARENT_CONFIG_SENTINEL');
    await unlink(path.join(sentinel, 'config.toml'));
    await rmdir(sentinel);
    await rmdir(syntheticParent);
    assert.deepEqual(await readdir(base), []);
    await rmdir(base);
    cleaned = true;
  };
}

test('native read-only inspector verifies KnownFolders and denies unsafe synthetic ACLs', async (t) => {
  assert.equal(process.platform, 'win32');
  assert.equal(process.arch, 'x64');
  const manifest = JSON.parse(await readFile(path.join(authorityDir, 'manifest.json'), 'utf8')) as { protocol: number; sha256: string };
  assert.equal(manifest.protocol, 2);
  const executable = path.join(authorityDir, 'ProfileAuthority.exe');
  assert.equal(
    createHash('sha256')
      .update(await readFile(executable))
      .digest('hex'),
    manifest.sha256,
  );
  const knownInspector = await createWindowsProfileInspector(manifest.sha256);
  const known = await knownInspector.known();
  assert.match(known.sid, /^S-1-/);
  assert.ok(path.win32.isAbsolute(known.profile));
  assert.ok(path.win32.isAbsolute(known.localAppData));

  const scratch = await mkdtemp(path.join(os.tmpdir(), 'harness-profile-fixture-build-'));
  const fixtureExe = path.join(scratch, 'Fixture.exe');
  const testAuthorityExe = path.join(scratch, 'ProfileAuthority.Test.exe');
  t.after(async () => {
    const entries: string[] = await readdir(scratch).catch(() => []);
    if (entries.length === 0) await rmdir(scratch);
    else {
      assert.deepEqual(
        entries.sort(),
        ['Fixture.exe', 'ProfileAuthority.Test.exe'].filter((name) => entries.includes(name)),
      );
      if (entries.includes('ProfileAuthority.Test.exe')) await unlink(testAuthorityExe);
      if (entries.includes('Fixture.exe')) await unlink(fixtureExe);
      await rmdir(scratch);
    }
  });
  await compileFixture(fixtureExe);
  await compileTestAuthority(testAuthorityExe);
  const fixtureOutput = await run(fixtureExe);
  const fields = fixtureOutput.split('\t');
  assert.equal(fields[0], 'OK1');
  assert.equal(fields.length, 9);
  const paths = fields.slice(1).map((field) => Buffer.from(field, 'base64').toString('utf8'));
  const [base, positive, _unsafeParent, unsafeChild, _inheritParent, inheritChild, syntheticParent] = paths;
  assert.ok(base.toLowerCase().startsWith(known.localAppData.toLowerCase() + path.win32.sep));
  const cleanup = await verifyFixtureTree(paths);
  t.after(cleanup);
  const syntheticInspector = await createWindowsProfileInspectorForTests(
    testAuthorityExe,
    createHash('sha256')
      .update(await readFile(testAuthorityExe))
      .digest('hex'),
    syntheticParent,
  );
  const syntheticKnown = await syntheticInspector.known();
  assert.equal(syntheticKnown.localAppData, syntheticParent);
  const parentIdentity = await syntheticInspector.check(syntheticParent, 'ancestor');
  await assert.rejects(syntheticInspector.check(syntheticParent, 'private'), /PRIVATE_GRANT_DENIED/);
  await t.test('native file handles reject links and identity replacement before read or delete', async (t) => {
    const token = randomBytes(8).toString('hex');
    const sourcePath = path.join(positive, 'profile-file-source-' + token + '.txt');
    const replacementPath = path.join(positive, 'profile-file-replacement-' + token + '.txt');
    const symlinkPath = path.join(positive, 'profile-file-symlink-' + token + '.txt');
    const hardlinkPath = path.join(positive, 'profile-file-hardlink-' + token + '.txt');
    const bytes = Buffer.from('SYNTHETIC_OWNED_FILE_CANARY_' + token, 'utf8');
    const identity = await syntheticInspector.createFile(sourcePath, bytes);
    try {
      const read = await syntheticInspector.readFile(sourcePath, identity);
      assert.deepEqual(read.identity, identity);
      assert.deepEqual(Buffer.from(read.bytes), bytes);
      await assert.rejects(
        syntheticInspector.deleteFile(sourcePath, { ...identity, fileId: '0000000000000000' }),
        /PROFILE_FILE_IDENTITY_CHANGED/,
      );
      assert.deepEqual(Buffer.from((await syntheticInspector.readFile(sourcePath, identity)).bytes), bytes);

      await link(sourcePath, hardlinkPath);
      await assert.rejects(syntheticInspector.readFile(hardlinkPath), /PROFILE_FILE_TYPE_DENIED/);
      await assert.rejects(syntheticInspector.deleteFile(sourcePath, identity), /PROFILE_FILE_TYPE_DENIED/);
      assert.deepEqual(Buffer.from(await readFile(sourcePath)), bytes);
      await unlink(hardlinkPath);

      let symlinkCreated = false;
      try {
        await symlink(sourcePath, symlinkPath, 'file');
        symlinkCreated = true;
      } catch {
        t.diagnostic('Windows file symlink creation unavailable; hardlink and native reparse checks ran.');
      }
      if (symlinkCreated) {
        await assert.rejects(syntheticInspector.readFile(symlinkPath), /PROFILE_FILE_TYPE_DENIED/);
        await assert.rejects(syntheticInspector.deleteFile(symlinkPath, identity), /PROFILE_FILE_TYPE_DENIED/);
        assert.deepEqual(Buffer.from(await readFile(sourcePath)), bytes);
        await unlink(symlinkPath);
      }
      await syntheticInspector.deleteFile(sourcePath, identity);
      assert.ok(!(await readdir(positive)).includes(path.basename(sourcePath)));

      const replaced = await syntheticInspector.createFile(sourcePath, bytes);
      const replacement = await syntheticInspector.createFile(replacementPath, bytes);
      assert.notEqual(replacement.fileId, replaced.fileId);
      await unlink(sourcePath);
      await rename(replacementPath, sourcePath);
      await assert.rejects(syntheticInspector.readFile(sourcePath, replaced), /PROFILE_FILE_IDENTITY_CHANGED/);
      assert.deepEqual(Buffer.from(await readFile(sourcePath)), bytes);
      await unlink(sourcePath);
    } finally {
      const entries = await readdir(positive);
      for (const candidate of [symlinkPath, hardlinkPath, replacementPath]) {
        if (entries.includes(path.basename(candidate))) await unlink(candidate);
      }
      const remaining = await readdir(positive);
      if (remaining.includes(path.basename(sourcePath))) {
        const content = await readFile(sourcePath);
        assert.deepEqual(content, bytes);
        await unlink(sourcePath);
      }
    }
  });
  const hashDacl = async () => {
    const response = await run(fixtureExe, ['HASH1', Buffer.from(syntheticParent, 'utf8').toString('base64')]);
    const [ok, kind, value] = response.split('\t');
    assert.equal(ok, 'OK1');
    assert.equal(kind, 'HASH');
    assert.match(value, /^[a-f\d]{64}$/);
    return value;
  };
  const parentDaclBefore = await hashDacl();
  const sentinelContentBefore = await readFile(path.join(paths[7], 'config.toml'), 'utf8');
  const sentinelBefore = await readdir(syntheticParent);
  const nonce = randomBytes(16).toString('hex');
  const created = await syntheticInspector.createProbeRoot(nonce, parentIdentity);
  assert.equal(created.canonicalPath.toLowerCase(), path.win32.join(syntheticParent, 'PurpleFlow-Probe-' + nonce).toLowerCase());
  assert.equal(created.sid, syntheticKnown.sid);
  assert.deepEqual(await syntheticInspector.check(created.canonicalPath, 'private'), created);
  await assert.rejects(syntheticInspector.createProbeRoot(nonce, parentIdentity), /PROFILE_INSPECTOR_REJECTED/);
  await assert.rejects(
    syntheticInspector.createProbeRoot(randomBytes(16).toString('hex'), { ...parentIdentity, fileId: '0000000000000000' }),
    /PARENT_IDENTITY_CHANGED/,
  );
  await assert.rejects(syntheticInspector.createProbeRoot('not-a-nonce', parentIdentity), /PROFILE_NONCE_INVALID/);
  assert.deepEqual(await readdir(syntheticParent), [...sentinelBefore, 'PurpleFlow-Probe-' + nonce].sort());
  assert.equal(await hashDacl(), parentDaclBefore);
  assert.equal(await readFile(path.join(paths[7], 'config.toml'), 'utf8'), sentinelContentBefore);
  assert.deepEqual(await readdir(created.canonicalPath), []);
  assert.deepEqual(await syntheticInspector.check(syntheticParent, 'ancestor'), parentIdentity);
  await rmdir(created.canonicalPath);
  assert.equal(await hashDacl(), parentDaclBefore);
  assert.equal(await readFile(path.join(paths[7], 'config.toml'), 'utf8'), sentinelContentBefore);
  const baseIdentity = await knownInspector.check(base, 'private').catch((error: Error) => {
    throw new Error('fixture base rejected: ' + error.message);
  });
  assert.deepEqual(await knownInspector.check(base, 'private'), baseIdentity);
  const positiveIdentity = await knownInspector.check(positive, 'private').catch((error: Error) => {
    throw new Error('positive fixture rejected: ' + error.message);
  });
  assert.equal(positiveIdentity.sid, known.sid);
  await assert.rejects(knownInspector.check(unsafeChild, 'private'), /PROFILE_INSPECTOR_REJECTED/);
  await assert.rejects(knownInspector.check(inheritChild, 'private'), /PROFILE_INSPECTOR_REJECTED/);
  assert.deepEqual(await knownInspector.check(base, 'private'), baseIdentity);
  const childScript = path.join(coreDir, 'scripts', 'check-profile-authority-fixture.ts');
  const tsxCli = path.join(coreDir, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const fakeCodexPath = path.join(positive, 'synthetic-codex.exe');
  for (const mode of [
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
  ]) {
    await execFileAsync(process.execPath, [tsxCli, childScript, testAuthorityExe, syntheticParent, fakeCodexPath, mode], {
      cwd: coreDir,
      windowsHide: true,
      shell: false,
      timeout: 30000,
      env: { SystemRoot: process.env.SystemRoot },
    });
    assert.deepEqual(await readdir(syntheticParent), ['sentinel']);
    assert.equal(await hashDacl(), parentDaclBefore);
    assert.equal(await readFile(path.join(paths[7], 'config.toml'), 'utf8'), sentinelContentBefore);
  }
  await cleanup();
});
