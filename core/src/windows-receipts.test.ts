import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createLocalOwnerPort, ownerBinaryMatches } from './windows-receipts.js';

const profileId = 'c61c81c2-a731-48a3-890a-6f22ed3501cc';

test('receipt lookup requires exact profile, attempt and owner identifiers', (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-receipt-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const port = createLocalOwnerPort(dataDir, profileId, { exe: path.join(dataDir, 'owner.exe'), sha256: 'a'.repeat(64) });
  const { target } = port.prepare();
  const ref = target.ref;
  assert.equal(port.lookup(ref), 'unverified');
  const receipt = path.join(target.root, `${ref.attemptId}.json`);
  fs.writeFileSync(
    receipt,
    JSON.stringify({ version: 1, profileId, attemptId: ref.attemptId, ownerId: ref.ownerId, localStop: 'verified' }),
  );
  assert.equal(port.lookup(ref), 'verified');
  assert.equal(port.lookup({ ...ref, ownerId: randomUUID() }), 'unverified');
  assert.equal(port.lookup({ ...ref, profileId: randomUUID() }), 'unverified');
  fs.writeFileSync(path.join(target.root, '.unrelated-attempt.crash.tmp'), 'partial');
  assert.equal(port.lookup(ref), 'verified');
  fs.writeFileSync(path.join(target.root, `.${ref.attemptId}.crash.tmp`), 'partial');
  assert.equal(port.lookup(ref), 'unverified');
});

test('receipt lookup rejects truncated and extended receipts', (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-receipt-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const port = createLocalOwnerPort(dataDir, profileId, { exe: path.join(dataDir, 'owner.exe'), sha256: 'b'.repeat(64) });
  const { target } = port.prepare();
  const file = path.join(target.root, `${target.ref.attemptId}.json`);
  fs.writeFileSync(file, '{');
  assert.equal(port.lookup(target.ref), 'unverified');
  fs.writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      profileId,
      attemptId: target.ref.attemptId,
      ownerId: target.ref.ownerId,
      localStop: 'verified',
      secret: 'must-not-be-accepted',
    }),
  );
  assert.equal(port.lookup(target.ref), 'unverified');
});

test('receipt lookup rejects duplicate decoded keys and invalid UTF-8', (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-receipt-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const port = createLocalOwnerPort(dataDir, profileId, { exe: path.join(dataDir, 'owner.exe'), sha256: 'c'.repeat(64) });
  const { target } = port.prepare();
  const file = path.join(target.root, `${target.ref.attemptId}.json`);
  const valid = `{"version":1,"profileId":"${profileId}","attemptId":"${target.ref.attemptId}","ownerId":"${target.ref.ownerId}","localStop":"verified"}`;
  for (const duplicate of [
    valid.replace('"localStop":"verified"', '"localStop":"unverified","localStop":"verified"'),
    valid.replace('"localStop":"verified"', '"localStop":"verified","localStop":"unverified"'),
    valid.replace('"localStop":"verified"', '"localStop":"verified","localStop":"verified"'),
    valid.replace('"localStop":"verified"', '"localStop":"verified","local\\u0053top":"verified"'),
  ]) {
    fs.writeFileSync(file, duplicate);
    assert.equal(port.lookup(target.ref), 'unverified');
  }
  fs.writeFileSync(file, Buffer.from([0xff]));
  assert.equal(port.lookup(target.ref), 'unverified');
});

test('owner receipt root must be outside every Git ancestor before data creation', (t) => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-git-root-'));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  fs.writeFileSync(path.join(parent, '.git'), 'gitdir: synthetic-worktree');
  const dataDir = path.join(parent, 'profile', 'private');
  assert.throws(
    () => createLocalOwnerPort(dataDir, profileId, { exe: path.join(parent, 'owner.exe'), sha256: 'd'.repeat(64) }),
    /OWNER_UNAVAILABLE/,
  );
  assert.equal(fs.existsSync(path.join(dataDir, 'adapters')), false);
});

test('owner binary trust is bound to the exact regular-file bytes', (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-binary-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const exe = path.join(dataDir, 'ProcessOwner.exe');
  fs.writeFileSync(exe, 'synthetic owner binary');
  const binary = { exe, sha256: createHash('sha256').update(fs.readFileSync(exe)).digest('hex') };
  assert.equal(ownerBinaryMatches(binary), true);
  fs.writeFileSync(exe, 'tampered synthetic owner binary');
  assert.equal(ownerBinaryMatches(binary), false);
});
