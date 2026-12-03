import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { AdapterConnectionRecord, AdapterConnectionRight, AdapterMethod, AdapterSecretReference, Json } from '../model/adapters.js';
import { canonical } from './schema.js';
import { isAdapterSecretName } from './manifest.js';

export class AdapterConnectionStoreError extends Error {
  constructor(readonly code: 'CONNECTION_NOT_FOUND' | 'CONNECTION_EXISTS' | 'CONNECTION_CORRUPT' | 'CONNECTION_STALE') {
    super(code);
    this.name = 'AdapterConnectionStoreError';
  }
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const methods = new Set<AdapterMethod>(['preflight', 'execute', 'status']);
const modes = new Set(['forbidden', 'ask', 'automatic']);

function parseRight(value: unknown, connection: AdapterConnectionRecord): value is AdapterConnectionRight {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const right = value as Partial<AdapterConnectionRight>;
  return (
    right.connectionId === connection.connectionId &&
    right.revision === connection.revision &&
    right.destination === connection.destination &&
    typeof right.operation === 'string' &&
    typeof right.capability === 'string' &&
    modes.has(right.mode ?? '') &&
    (right.allowedInputs === undefined || (Array.isArray(right.allowedInputs) && right.allowedInputs.every((input) => isJson(input))))
  );
}
function isJson(value: unknown): value is Json {
  try {
    canonical(value as Json);
    return true;
  } catch {
    return false;
  }
}
function parseSecretRef(value: unknown): value is AdapterSecretReference {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const ref = value as Partial<AdapterSecretReference>;
  return (
    typeof ref.referenceId === 'string' &&
    ref.referenceId.length > 0 &&
    typeof ref.destination === 'string' &&
    Array.isArray(ref.methods) &&
    ref.methods.length > 0 &&
    ref.methods.every((method) => methods.has(method)) &&
    Number.isSafeInteger(ref.generation) &&
    (ref.generation ?? -1) >= 0
  );
}
function validateRecord(value: unknown, connectionId: string): AdapterConnectionRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new AdapterConnectionStoreError('CONNECTION_CORRUPT');
  const record = value as Partial<AdapterConnectionRecord>;
  if (
    record.version !== 1 ||
    record.connectionId !== connectionId ||
    !uuid.test(connectionId) ||
    typeof record.project !== 'string' ||
    !record.project ||
    typeof record.packageId !== 'string' ||
    typeof record.revision !== 'string' ||
    typeof record.digest !== 'string' ||
    typeof record.manifestHash !== 'string' ||
    typeof record.runtimeHash !== 'string' ||
    typeof record.gitSha !== 'string' ||
    typeof record.destination !== 'string' ||
    !record.destination ||
    typeof record.accountId !== 'string' ||
    typeof record.configHash !== 'string' ||
    typeof record.operationsHash !== 'string' ||
    !Number.isSafeInteger(record.epoch) ||
    (record.epoch ?? 0) < 1 ||
    !Number.isSafeInteger(record.policyEpoch) ||
    (record.policyEpoch ?? 0) < 0 ||
    !Number.isSafeInteger(record.trustEpoch) ||
    (record.trustEpoch ?? 0) < 0 ||
    typeof record.trusted !== 'boolean' ||
    typeof record.revoked !== 'boolean' ||
    !Array.isArray(record.rights) ||
    !record.rights.every((right) => parseRight(right, record as AdapterConnectionRecord)) ||
    !record.secretRefs ||
    typeof record.secretRefs !== 'object' ||
    Array.isArray(record.secretRefs) ||
    !Object.entries(record.secretRefs).every(([name, ref]) => isAdapterSecretName(name) && parseSecretRef(ref)) ||
    (record.repair !== undefined && !isJson(record.repair)) ||
    !isJson(record.config)
  )
    throw new AdapterConnectionStoreError('CONNECTION_CORRUPT');
  const scopeKeys = record.rights.map((right) => `${right.operation}\0${right.capability}`);
  if (new Set(scopeKeys).size !== scopeKeys.length) throw new AdapterConnectionStoreError('CONNECTION_CORRUPT');
  return value as AdapterConnectionRecord;
}

/** Local durable connection record; rights and RepairTrust transitions share the same atomic JSON file. */
export class AdapterConnectionStore {
  private readonly root: string;
  private readonly staging: string;
  constructor(profileDir: string) {
    this.root = path.resolve(profileDir, 'adapters', 'connections');
    this.staging = path.join(this.root, '.staging');
  }

  private file(id: string): string {
    if (!uuid.test(id)) throw new AdapterConnectionStoreError('CONNECTION_CORRUPT');
    return path.join(this.root, `${id}.json`);
  }

  private ensureRoot(): void {
    const profile = path.resolve(this.root, '..', '..');
    for (const dir of [profile, path.dirname(this.root), this.root, this.staging]) {
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { mode: 0o700 });
      const stat = fs.lstatSync(dir);
      if (
        !stat.isDirectory() ||
        stat.isSymbolicLink() ||
        path.resolve(fs.realpathSync(dir)).toLowerCase() !== path.resolve(dir).toLowerCase()
      )
        throw new AdapterConnectionStoreError('CONNECTION_CORRUPT');
    }
  }

  read(id: string): AdapterConnectionRecord {
    const file = this.file(id);
    try {
      const stat = fs.lstatSync(file, { bigint: true });
      if (!stat.isFile() || stat.nlink !== 1n || path.resolve(fs.realpathSync(file)).toLowerCase() !== path.resolve(file).toLowerCase())
        throw new AdapterConnectionStoreError('CONNECTION_CORRUPT');
      return validateRecord(JSON.parse(fs.readFileSync(file, 'utf8')), id);
    } catch (error) {
      if (error instanceof AdapterConnectionStoreError) throw error;
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new AdapterConnectionStoreError('CONNECTION_NOT_FOUND');
      throw new AdapterConnectionStoreError('CONNECTION_CORRUPT');
    }
  }

  list(): AdapterConnectionRecord[] {
    if (!fs.existsSync(this.root)) return [];
    const stat = fs.lstatSync(this.root);
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      path.resolve(fs.realpathSync(this.root)).toLowerCase() !== path.resolve(this.root).toLowerCase()
    )
      throw new AdapterConnectionStoreError('CONNECTION_CORRUPT');
    if (fs.existsSync(this.staging)) {
      const stagingStat = fs.lstatSync(this.staging);
      if (
        !stagingStat.isDirectory() ||
        stagingStat.isSymbolicLink() ||
        path.resolve(fs.realpathSync(this.staging)).toLowerCase() !== path.resolve(this.staging).toLowerCase()
      )
        throw new AdapterConnectionStoreError('CONNECTION_CORRUPT');
    }
    const files = fs.readdirSync(this.root).filter((file) => file !== '.staging');
    if (files.some((file) => !/^[0-9a-f-]{36}\.json$/i.test(file))) throw new AdapterConnectionStoreError('CONNECTION_CORRUPT');
    return files.map((file) => this.read(file.slice(0, -5)));
  }

  create(value: AdapterConnectionRecord): AdapterConnectionRecord {
    const record = validateRecord(value, value.connectionId);
    this.ensureRoot();
    const file = this.file(record.connectionId);
    if (fs.existsSync(file)) throw new AdapterConnectionStoreError('CONNECTION_EXISTS');
    this.writeRecord(file, JSON.stringify(record));
    return structuredClone(record);
  }

  replace(value: AdapterConnectionRecord, expectedEpoch: number): AdapterConnectionRecord {
    const previous = this.read(value.connectionId);
    if (previous.epoch !== expectedEpoch || value.epoch !== expectedEpoch + 1) throw new AdapterConnectionStoreError('CONNECTION_STALE');
    const record = validateRecord(value, value.connectionId);
    this.ensureRoot();
    this.writeRecord(this.file(record.connectionId), JSON.stringify(record));
    return structuredClone(record);
  }

  update(id: string, expectedEpoch: number, mutate: (record: AdapterConnectionRecord) => void): AdapterConnectionRecord {
    const current = this.read(id);
    if (current.epoch !== expectedEpoch) throw new AdapterConnectionStoreError('CONNECTION_STALE');
    const next = structuredClone(current);
    mutate(next);
    next.epoch = expectedEpoch + 1;
    return this.replace(next, expectedEpoch);
  }

  private writeRecord(target: string, contents: string): void {
    this.ensureRoot();
    const temporary = path.join(this.staging, `${randomUUID()}.tmp`);
    let owned = false;
    let fd: number | undefined;
    try {
      fd = fs.openSync(temporary, 'wx', 0o600);
      owned = true;
      fs.writeFileSync(fd, contents, 'utf8');
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      fs.renameSync(temporary, target);
      owned = false;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
      if (owned) {
        try {
          fs.unlinkSync(temporary);
        } catch {
          // Remove only this invocation's exclusively created staging file.
        }
      }
    }
  }
}
