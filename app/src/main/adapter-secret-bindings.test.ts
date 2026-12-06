import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AdapterSecretBindings, type AdapterSecretCrypto } from './adapter-secret-bindings';
import type { AdapterSecretScope } from '../../../core/src/model/adapter-secrets.js';

function fixture(t: test.TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-secret-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const key = randomBytes(32);
  const provider: AdapterSecretCrypto = {
    isEncryptionAvailable: () => true,
    encryptString(value) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const content = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), content]);
    },
    decryptString(value) {
      const decipher = createDecipheriv('aes-256-gcm', key, value.subarray(0, 12));
      decipher.setAuthTag(value.subarray(12, 28));
      return Buffer.concat([decipher.update(value.subarray(28)), decipher.final()]).toString('utf8');
    },
  };
  const scope: AdapterSecretScope = {
    profileId: randomUUID(),
    projectId: randomUUID(),
    connectionId: randomUUID(),
    revision: randomUUID(),
    accountId: 'fixture-owner',
    destination: 'fixture-local',
    name: 'token',
    methods: ['execute'],
    referenceId: randomUUID(),
    generation: 1,
  };
  return {
    dir,
    provider,
    scope,
    open: (crypto = provider) => new AdapterSecretBindings(dir, scope.profileId, crypto),
    file: (id: string) => path.join(dir, 'adapter-secret-bindings', `${id}.json`),
  };
}

test('immutable encrypted bindings survive restart, expose no plaintext and can be removed after pointer replacement', (t) => {
  const f = fixture(t);
  const marker = randomBytes(24).toString('base64');
  f.open().save(f.scope, marker);
  assert.equal(fs.readFileSync(f.file(f.scope.referenceId), 'utf8').includes(marker), false);
  assert.equal(f.open().resolve(f.scope, 'execute') === marker, true);
  assert.throws(() => f.open().save(f.scope, marker), /ADAPTER_SECRET_IMMUTABLE/);
  const next = { ...f.scope, referenceId: randomUUID(), generation: 2 };
  const replacement = randomBytes(24).toString('base64');
  f.open().save(next, replacement);
  assert.equal(f.open().resolve(next, 'execute') === replacement, true);
  f.open().remove(f.scope.referenceId);
  assert.throws(() => f.open().resolve(f.scope, 'execute'), /ADAPTER_SECRET_CORRUPT/);
  assert.equal(f.open().resolve(next, 'execute') === replacement, true);
});

test('foreign scope, method, generation and swapped encrypted blobs are rejected without disclosing values', (t) => {
  const f = fixture(t);
  f.open().save(f.scope, randomBytes(24).toString('base64'));
  for (const patch of [
    { accountId: 'other' },
    { projectId: randomUUID() },
    { connectionId: randomUUID() },
    { destination: 'other' },
    { revision: randomUUID() },
    { generation: 2 },
    { name: 'other' },
    { profileId: randomUUID() },
  ]) {
    assert.throws(() => f.open().resolve({ ...f.scope, ...patch }, 'execute'), /ADAPTER_SECRET_SCOPE/);
  }
  assert.throws(() => f.open().resolve(f.scope, 'preflight'), /ADAPTER_SECRET_SCOPE/);
  const other = { ...f.scope, referenceId: randomUUID(), accountId: 'second' };
  f.open().save(other, randomBytes(24).toString('base64'));
  fs.copyFileSync(f.file(other.referenceId), f.file(f.scope.referenceId));
  assert.throws(() => f.open().resolve(f.scope, 'execute'), /ADAPTER_SECRET_SCOPE/);
});

test('unavailable or plaintext crypto backends and damaged ciphertext return only safe diagnostic codes', (t) => {
  const f = fixture(t);
  const marker = randomBytes(24).toString('base64');
  assert.throws(
    () => f.open({ ...f.provider, isEncryptionAvailable: () => false }).save(f.scope, marker),
    /ADAPTER_SECRET_ENCRYPTION_UNAVAILABLE/,
  );
  assert.throws(
    () => f.open({ ...f.provider, getSelectedStorageBackend: () => 'basic_text' }).save(f.scope, marker),
    /ADAPTER_SECRET_ENCRYPTION_UNAVAILABLE/,
  );
  assert.equal(fs.existsSync(f.file(f.scope.referenceId)), false);
  f.open().save(f.scope, marker);
  assert.throws(
    () =>
      f
        .open({
          ...f.provider,
          decryptString: () => {
            throw new Error(marker);
          },
        })
        .resolve(f.scope, 'execute'),
    (error: unknown) => error instanceof Error && error.message === 'ADAPTER_SECRET_CORRUPT',
  );
  fs.writeFileSync(f.file(f.scope.referenceId), '{invalid');
  assert.throws(() => f.open().resolve(f.scope, 'execute'), /ADAPTER_SECRET_CORRUPT/);
});
