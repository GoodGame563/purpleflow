import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { readOwnerBuildIdentity } from './owner-build';

test('build pin binds the compiled binary and both committed inputs; runtime resource changes cannot nominate a new expected hash', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-owner-build-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = (name: string, value: string) => {
    const p = path.join(root, name);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, value);
    return p;
  };
  const hash = (value: string) => createHash('sha256').update(value).digest('hex');
  assert.equal(readOwnerBuildIdentity(root), null);
  const source = file('core/native/windows/ProcessOwner.cs', 'fixture source');
  const script = file('scripts/build-windows-owner.mjs', 'fixture compiler command');
  const binary = file('app/native-bin/win32-x64/ProcessOwner.exe', 'fixture output');
  const manifest = file(
    'app/native-bin/win32-x64/build.json',
    JSON.stringify({
      schema: 1,
      exe: 'ProcessOwner.exe',
      sha256: hash('fixture output'),
      sourceSha256: hash('fixture source'),
      buildScriptSha256: hash('fixture compiler command'),
    }),
  );
  assert.equal(readOwnerBuildIdentity(root), hash('fixture output'));
  for (const [p, text] of [
    [source, 'fixture source'],
    [script, 'fixture compiler command'],
    [binary, 'fixture output'],
  ]) {
    fs.writeFileSync(p, 'tampered');
    assert.throws(() => readOwnerBuildIdentity(root), /do not match/);
    fs.writeFileSync(p, text);
  }
  fs.unlinkSync(binary);
  assert.throws(() => readOwnerBuildIdentity(root), /ENOENT/);
  fs.writeFileSync(manifest, JSON.stringify({ schema: 1, exe: '../foreign.exe', sha256: hash('fixture output') }));
  assert.throws(() => readOwnerBuildIdentity(root), /do not match/);
});
