import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { AdapterMethod } from '@purpleflow/core';
import type { AdapterSecretScope } from '../../../core/src/model/adapter-secrets.js';

export interface AdapterSecretCrypto {
  isEncryptionAvailable(): boolean;
  encryptString(value: string): Buffer;
  decryptString(value: Buffer): string;
  getSelectedStorageBackend?(): string;
}
export class AdapterSecretError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'AdapterSecretError';
  }
}
const fail = (code: string): never => {
  throw new AdapterSecretError(code);
};
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const methods = ['preflight', 'execute', 'status'];
function normalized(value: unknown): AdapterSecretScope {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail('ADAPTER_SECRET_SCOPE');
  const scope = value as AdapterSecretScope;
  if (
    Object.keys(scope).sort().join(',') !==
    'accountId,connectionId,destination,generation,methods,name,profileId,projectId,referenceId,revision'
  )
    return fail('ADAPTER_SECRET_SCOPE');
  for (const key of ['profileId', 'projectId', 'connectionId', 'revision', 'accountId', 'destination', 'name', 'referenceId'] as const) {
    if (typeof scope[key] !== 'string' || !scope[key] || scope[key].length > 512 || scope[key].includes('\0'))
      return fail('ADAPTER_SECRET_SCOPE');
  }
  if (
    !uuid.test(scope.referenceId) ||
    !Number.isSafeInteger(scope.generation) ||
    scope.generation < 1 ||
    !Array.isArray(scope.methods) ||
    !scope.methods.length ||
    new Set(scope.methods).size !== scope.methods.length ||
    scope.methods.some((method) => !methods.includes(method))
  )
    return fail('ADAPTER_SECRET_SCOPE');
  return {
    profileId: scope.profileId,
    projectId: scope.projectId,
    connectionId: scope.connectionId,
    revision: scope.revision,
    accountId: scope.accountId,
    destination: scope.destination,
    name: scope.name,
    methods: [...scope.methods].sort(),
    referenceId: scope.referenceId,
    generation: scope.generation,
  };
}

/** Small main-only immutable ciphertext store. Core owns the active secretRefs pointer and its CAS epoch. */
export class AdapterSecretBindings {
  private readonly root: string;
  constructor(
    private readonly profileDir: string,
    private readonly profileId: string,
    private readonly crypto: AdapterSecretCrypto,
  ) {
    this.root = path.resolve(profileDir, 'adapter-secret-bindings');
  }
  private protectedBackend() {
    try {
      if (!this.crypto.isEncryptionAvailable() || this.crypto.getSelectedStorageBackend?.() === 'basic_text')
        fail('ADAPTER_SECRET_ENCRYPTION_UNAVAILABLE');
    } catch {
      return fail('ADAPTER_SECRET_ENCRYPTION_UNAVAILABLE');
    }
  }
  private directory() {
    for (const directory of [path.resolve(this.profileDir), this.root]) {
      if (!fs.existsSync(directory)) fs.mkdirSync(directory, { mode: 0o700 });
      const stat = fs.lstatSync(directory);
      if (
        !stat.isDirectory() ||
        stat.isSymbolicLink() ||
        path.resolve(fs.realpathSync.native(directory)).toLowerCase() !== directory.toLowerCase()
      )
        fail('ADAPTER_SECRET_STORAGE');
    }
  }
  private file(id: string) {
    if (!uuid.test(id)) return fail('ADAPTER_SECRET_SCOPE');
    return path.join(this.root, `${id}.json`);
  }
  private storage<T>(run: () => T): T {
    try {
      return run();
    } catch (error) {
      if (error instanceof AdapterSecretError) throw error;
      return fail('ADAPTER_SECRET_STORAGE');
    }
  }
  save(valueScope: AdapterSecretScope, value: string): void {
    return this.storage(() => this.saveValue(valueScope, value));
  }
  private saveValue(valueScope: AdapterSecretScope, value: string): void {
    this.protectedBackend();
    const scope = normalized(valueScope);
    if (scope.profileId !== this.profileId || typeof value !== 'string' || !value || Buffer.byteLength(value) > 65536)
      fail('ADAPTER_SECRET_SCOPE');
    this.directory();
    const destination = this.file(scope.referenceId);
    if (fs.existsSync(destination)) fail('ADAPTER_SECRET_IMMUTABLE');
    let cipher: Buffer;
    try {
      cipher = this.crypto.encryptString(JSON.stringify({ version: 1, scope, value }));
    } catch {
      return fail('ADAPTER_SECRET_ENCRYPTION_UNAVAILABLE');
    }
    if (!cipher!.length) fail('ADAPTER_SECRET_ENCRYPTION_UNAVAILABLE');
    const temporary = path.join(this.root, `.${randomUUID()}.tmp`);
    let owned = false;
    try {
      const fd = fs.openSync(temporary, 'wx', 0o600);
      owned = true;
      try {
        fs.writeFileSync(fd, JSON.stringify({ version: 1, ciphertext: cipher!.toString('base64') }));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      if (fs.existsSync(destination)) fail('ADAPTER_SECRET_IMMUTABLE');
      fs.renameSync(temporary, destination);
      owned = false;
    } finally {
      if (owned) fs.unlinkSync(temporary);
    }
  }
  resolve(valueScope: AdapterSecretScope, method: AdapterMethod): string {
    return this.storage(() => this.resolveValue(valueScope, method));
  }
  private resolveValue(valueScope: AdapterSecretScope, method: AdapterMethod): string {
    this.protectedBackend();
    const scope = normalized(valueScope);
    if (scope.profileId !== this.profileId || !scope.methods.includes(method)) return fail('ADAPTER_SECRET_SCOPE');
    this.directory();
    try {
      const file = this.file(scope.referenceId);
      const stat = fs.lstatSync(file);
      if (
        !stat.isFile() ||
        stat.isSymbolicLink() ||
        stat.nlink !== 1 ||
        stat.size > 1024 * 1024 ||
        path.resolve(fs.realpathSync.native(file)).toLowerCase() !== file.toLowerCase()
      )
        return fail('ADAPTER_SECRET_STORAGE');
      const envelope = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (
        !envelope ||
        Object.keys(envelope).sort().join(',') !== 'ciphertext,version' ||
        envelope.version !== 1 ||
        typeof envelope.ciphertext !== 'string' ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(envelope.ciphertext)
      )
        return fail('ADAPTER_SECRET_CORRUPT');
      const payload = JSON.parse(this.crypto.decryptString(Buffer.from(envelope.ciphertext, 'base64')));
      if (
        !payload ||
        Object.keys(payload).sort().join(',') !== 'scope,value,version' ||
        payload.version !== 1 ||
        typeof payload.value !== 'string' ||
        !payload.value ||
        JSON.stringify(normalized(payload.scope)) !== JSON.stringify(scope)
      )
        return fail('ADAPTER_SECRET_SCOPE');
      return payload.value;
    } catch (error) {
      if (error instanceof AdapterSecretError) throw error;
      return fail('ADAPTER_SECRET_CORRUPT');
    }
  }
  remove(id: string): void {
    return this.storage(() => this.removeValue(id));
  }
  private removeValue(id: string): void {
    this.directory();
    const file = this.file(id);
    if (!fs.existsSync(file)) return;
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) return fail('ADAPTER_SECRET_STORAGE');
    fs.unlinkSync(file);
  }
}
