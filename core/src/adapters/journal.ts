import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { AdapterCall, AdapterContext, AdapterOperationRow, AdapterOperationState, AdapterEventKind } from '../model/adapters.js';
import { canonical } from './schema.js';
import type { StopRef } from '../windows-receipts.js';
import { parseAdapterControlProbe, type AdapterControlProbe } from './control-probe.js';
import { projectOwnerDiagnostic, type OwnerDiagnostic } from '../owner-diagnostic.js';

export type JournalErrorCode = 'SERVICE_UNAVAILABLE' | 'PROFILE_BUSY' | 'JOURNAL_CORRUPT' | 'OPERATION_NOT_FOUND';
export class AdapterJournalError extends Error {
  constructor(readonly code: JournalErrorCode) {
    super(code);
    this.name = 'AdapterJournalError';
  }
}

export interface AdapterAttempt {
  id?: string;
  method: 'preflight' | 'execute' | 'status';
  startedAt: string;
  /** Immutable once set. Older execute attempts without proof are treated as possible sends. */
  mayHaveSent?: boolean;
  /** Exact trusted prepared target for a graph-owned execute, fixed before transport begins. */
  ownedRef?: StopRef;
  /** Observed from the existing transport's own prepared WRITE, before final admission. Never package input. */
  nativeWriteRef?: StopRef;
  sendOrdinal?: number;
  endedAt?: string;
  code?: string;
  result?: string;
  localStop?: 'unverified';
  /** Private observation only; never authorizes a stop, absent result or replay. */
  ownerDiagnostic?: OwnerDiagnostic;
}
export interface AdapterJournalRecord {
  version: 1;
  row: AdapterOperationRow;
  inputHash: string;
  config: unknown;
  digest: string;
  policyEpoch: string[];
  consent?: { fingerprint: string; consumed: boolean; approved: boolean; purpose?: 'send' | 'retry'; sendOrdinal?: number };
  events: Array<{ id: string; canonical: string; at: string; externalId?: string; url?: string; kind: string }>;
  attempts: AdapterAttempt[];
  nextAt?: string;
  retryState?: {
    read: { count: number; nextAt?: string; lastCode?: string };
    status: { count: number; nextAt?: string; lastCode?: string };
  };
  access: 'read' | 'write';
  destination: string;
  capability: string;
  packageId: string;
  retry: { intervalMs: number; limit: number; status: boolean; idempotency: 'none' | 'key' };
  activeAttemptId?: string;
  /** Private host-qualified provider/account/vacancy hash; excludes project and material versions. */
  domainTargetKey?: string;
  /** Immutable host-only association. Never projected to the public operation row. */
  controlProbe?: AdapterControlProbe;
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const safeKey = (key: string) => uuid.test(key);
export function intentIndexKey(context: AdapterContext, intent: string): string {
  return JSON.stringify([context.project, context.source, context.principalId, intent]);
}
function parseRecord(value: unknown, key: string): AdapterJournalRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new AdapterJournalError('JOURNAL_CORRUPT');
  const v = value as Partial<AdapterJournalRecord>;
  const row = v.row;
  const recordKeys = new Set([
    'version',
    'row',
    'inputHash',
    'config',
    'digest',
    'policyEpoch',
    'consent',
    'events',
    'attempts',
    'nextAt',
    'retryState',
    'access',
    'destination',
    'capability',
    'packageId',
    'retry',
    'activeAttemptId',
    'domainTargetKey',
    'controlProbe',
  ]);
  const rowKeys = new Set(['key', 'seq', 'state', 'call', 'context', 'code', 'externalId', 'url', 'output', 'facts', 'artifactIds']);
  const callKeys = new Set(['connectionId', 'revision', 'operation', 'input', 'intent']);
  const contextKeys = new Set(['project', 'source', 'principalId', 'runId', 'stageId', 'executionId', 'attempt']);
  if (
    Object.keys(value).some((field) => !recordKeys.has(field)) ||
    v.version !== 1 ||
    !row ||
    typeof row !== 'object' ||
    Object.keys(row).some((field) => !rowKeys.has(field)) ||
    row.key !== key ||
    !Number.isSafeInteger(row.seq) ||
    row.seq < 1 ||
    !row.call ||
    typeof row.call !== 'object' ||
    Object.keys(row.call).some((field) => !callKeys.has(field)) ||
    typeof row.call.connectionId !== 'string' ||
    typeof row.call.revision !== 'string' ||
    typeof row.call.operation !== 'string' ||
    typeof row.call.intent !== 'string' ||
    !row.context ||
    typeof row.context !== 'object' ||
    Object.keys(row.context).some((field) => !contextKeys.has(field)) ||
    typeof row.context.project !== 'string' ||
    typeof row.context.principalId !== 'string' ||
    (row.code !== undefined && typeof row.code !== 'string') ||
    (row.externalId !== undefined && typeof row.externalId !== 'string') ||
    (row.url !== undefined && typeof row.url !== 'string') ||
    !['owner', 'agent', 'stage', 'schedule'].includes(row.context.source) ||
    !Array.isArray(row.artifactIds) ||
    row.artifactIds.some((id) => typeof id !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(id)) ||
    !Array.isArray(v.events) ||
    !Array.isArray(v.attempts) ||
    !Array.isArray(v.policyEpoch) ||
    v.policyEpoch.some((epoch) => typeof epoch !== 'string') ||
    (v.domainTargetKey !== undefined && (typeof v.domainTargetKey !== 'string' || !/^[a-f0-9]{64}$/.test(v.domainTargetKey))) ||
    !['read', 'write'].includes(v.access ?? '') ||
    typeof v.inputHash !== 'string' ||
    !/^[0-9a-f]{64}$/.test(v.inputHash) ||
    typeof v.digest !== 'string' ||
    typeof v.destination !== 'string' ||
    typeof v.capability !== 'string' ||
    typeof v.packageId !== 'string' ||
    !v.retry ||
    !Number.isSafeInteger(v.retry.intervalMs) ||
    v.retry.intervalMs < 0 ||
    !Number.isSafeInteger(v.retry.limit) ||
    v.retry.limit < 0 ||
    typeof v.retry.status !== 'boolean' ||
    !['none', 'key'].includes(v.retry.idempotency) ||
    !['queued', 'ask', 'blocked', 'denied', 'dispatching', 'pending', 'unknown', 'absent', 'succeeded', 'rejected', 'failed'].includes(
      row.state,
    ) ||
    (v.activeAttemptId !== undefined &&
      (typeof v.activeAttemptId !== 'string' || !v.attempts.some((attempt) => attempt.id === v.activeAttemptId)))
  )
    throw new AdapterJournalError('JOURNAL_CORRUPT');
  try {
    canonical(row.call.input as never);
    canonical(v.config as never);
    if (row.output !== undefined) canonical(row.output as never);
  } catch {
    throw new AdapterJournalError('JOURNAL_CORRUPT');
  }
  if (
    createHash('sha256')
      .update(canonical(row.call.input as never), 'utf8')
      .digest('hex') !== v.inputHash
  )
    throw new AdapterJournalError('JOURNAL_CORRUPT');
  if (
    v.consent !== undefined &&
    (!v.consent ||
      typeof v.consent.fingerprint !== 'string' ||
      typeof v.consent.consumed !== 'boolean' ||
      typeof v.consent.approved !== 'boolean' ||
      (v.consent.purpose !== undefined && !['send', 'retry'].includes(v.consent.purpose)) ||
      (v.consent.sendOrdinal !== undefined && (!Number.isSafeInteger(v.consent.sendOrdinal) || v.consent.sendOrdinal < 1)))
  )
    throw new AdapterJournalError('JOURNAL_CORRUPT');
  if (
    v.retryState !== undefined &&
    (!v.retryState ||
      !v.retryState.read ||
      !v.retryState.status ||
      !Number.isSafeInteger(v.retryState.read.count) ||
      v.retryState.read.count < 0 ||
      !Number.isSafeInteger(v.retryState.status.count) ||
      v.retryState.status.count < 0 ||
      (v.retryState.read.nextAt !== undefined && typeof v.retryState.read.nextAt !== 'string') ||
      (v.retryState.status.nextAt !== undefined && typeof v.retryState.status.nextAt !== 'string') ||
      (v.retryState.read.lastCode !== undefined && typeof v.retryState.read.lastCode !== 'string') ||
      (v.retryState.status.lastCode !== undefined && typeof v.retryState.status.lastCode !== 'string'))
  )
    throw new AdapterJournalError('JOURNAL_CORRUPT');
  if (
    v.attempts.some(
      (attempt) =>
        !attempt ||
        !['preflight', 'execute', 'status'].includes(attempt.method) ||
        typeof attempt.startedAt !== 'string' ||
        (attempt.mayHaveSent !== undefined && typeof attempt.mayHaveSent !== 'boolean') ||
        (attempt.ownerDiagnostic !== undefined && !projectOwnerDiagnostic(attempt.ownerDiagnostic)) ||
        (attempt.ownedRef !== undefined &&
          (attempt.method !== 'execute' ||
            !attempt.ownedRef ||
            typeof attempt.ownedRef !== 'object' ||
            Array.isArray(attempt.ownedRef) ||
            Object.keys(attempt.ownedRef).sort().join(',') !== 'attemptId,ownerId,profileId' ||
            Object.values(attempt.ownedRef).some((value) => typeof value !== 'string' || !uuid.test(value)))) ||
        (attempt.nativeWriteRef !== undefined &&
          (v.access !== 'write' ||
            attempt.method !== 'execute' ||
            typeof attempt.id !== 'string' ||
            !uuid.test(attempt.id) ||
            !attempt.nativeWriteRef ||
            typeof attempt.nativeWriteRef !== 'object' ||
            Array.isArray(attempt.nativeWriteRef) ||
            Object.keys(attempt.nativeWriteRef).sort().join(',') !== 'attemptId,ownerId,profileId' ||
            Object.values(attempt.nativeWriteRef).some((value) => typeof value !== 'string' || !uuid.test(value)))) ||
        (attempt.sendOrdinal !== undefined && (!Number.isSafeInteger(attempt.sendOrdinal) || attempt.sendOrdinal < 1)),
    )
  )
    throw new AdapterJournalError('JOURNAL_CORRUPT');
  const eventIds = new Set<string>();
  for (const event of v.events) {
    if (
      !event ||
      typeof event.id !== 'string' ||
      eventIds.has(event.id) ||
      typeof event.canonical !== 'string' ||
      typeof event.at !== 'string' ||
      typeof event.kind !== 'string' ||
      (event.externalId !== undefined && typeof event.externalId !== 'string')
    )
      throw new AdapterJournalError('JOURNAL_CORRUPT');
    eventIds.add(event.id);
  }
  if (v.controlProbe !== undefined) {
    try {
      parseAdapterControlProbe(v.controlProbe);
    } catch {
      throw new AdapterJournalError('JOURNAL_CORRUPT');
    }
    if (v.access !== 'write' || row.context.source !== 'owner' || !v.domainTargetKey) throw new AdapterJournalError('JOURNAL_CORRUPT');
  }
  return value as AdapterJournalRecord;
}

/** Durable profile journal. It fails closed on malformed records and on a second live writer. */
export class AdapterJournal {
  readonly root: string;
  private readonly operationsDir: string;
  private readonly stagingDir: string;
  private readonly lockFile: string;
  private readonly lockToken = randomUUID();
  private closed = false;

  constructor(profileDir: string, authorizedHost: boolean) {
    if (!authorizedHost) throw new AdapterJournalError('SERVICE_UNAVAILABLE');
    const profile = path.resolve(profileDir);
    this.root = path.join(profile, 'adapters');
    this.operationsDir = path.join(this.root, 'operations');
    this.stagingDir = path.join(this.root, 'staging');
    this.lockFile = path.join(this.root, 'writer.lock');
    this.ensureDirectory(profile);
    this.ensureDirectory(this.root);
    this.ensureDirectory(this.operationsDir);
    this.ensureDirectory(this.stagingDir);
    this.acquire();
    try {
      this.scan();
      this.recoverLocalAttempts();
    } catch (error) {
      this.close();
      throw error;
    }
  }

  private acquire(): void {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = fs.openSync(this.lockFile, 'wx', 0o600);
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token: this.lockToken }));
        fs.closeSync(fd);
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        let owner: { pid?: unknown };
        try {
          owner = JSON.parse(fs.readFileSync(this.lockFile, 'utf8')) as { pid?: unknown };
        } catch {
          throw new AdapterJournalError('PROFILE_BUSY');
        }
        if (!Number.isSafeInteger(owner.pid) || Number(owner.pid) <= 0) throw new AdapterJournalError('PROFILE_BUSY');
        try {
          process.kill(Number(owner.pid), 0);
          throw new AdapterJournalError('PROFILE_BUSY');
        } catch (probe) {
          if (probe instanceof AdapterJournalError) throw probe;
          if ((probe as NodeJS.ErrnoException).code !== 'ESRCH') throw new AdapterJournalError('PROFILE_BUSY');
          try {
            fs.unlinkSync(this.lockFile);
          } catch {
            throw new AdapterJournalError('PROFILE_BUSY');
          }
        }
      }
    }
    throw new AdapterJournalError('PROFILE_BUSY');
  }

  private ensureDirectory(dir: string): void {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { mode: 0o700 });
    const stat = fs.lstatSync(dir);
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      path.resolve(fs.realpathSync(dir)).toLowerCase() !== path.resolve(dir).toLowerCase()
    )
      throw new AdapterJournalError('SERVICE_UNAVAILABLE');
  }

  private recordPath(key: string): string {
    if (!safeKey(key)) throw new AdapterJournalError('OPERATION_NOT_FOUND');
    return path.join(this.operationsDir, `${key}.json`);
  }

  private scan(): Map<string, AdapterJournalRecord> {
    const records = new Map<string, AdapterJournalRecord>();
    const intents = new Set<string>();
    for (const file of fs.readdirSync(this.operationsDir)) {
      if (!/^[0-9a-f-]{36}\.json$/i.test(file)) throw new AdapterJournalError('JOURNAL_CORRUPT');
      const key = file.slice(0, -5);
      if (!safeKey(key)) throw new AdapterJournalError('JOURNAL_CORRUPT');
      let parsed: unknown;
      try {
        parsed = JSON.parse(fs.readFileSync(path.join(this.operationsDir, file), 'utf8'));
      } catch {
        throw new AdapterJournalError('JOURNAL_CORRUPT');
      }
      const record = parseRecord(parsed, key);
      const intent = intentIndexKey(record.row.context, record.row.call.intent);
      if (intents.has(intent)) throw new AdapterJournalError('JOURNAL_CORRUPT');
      intents.add(intent);
      records.set(key, record);
    }
    return records;
  }

  list(): AdapterJournalRecord[] {
    this.assertOpen();
    return [...this.scan().values()];
  }

  get(key: string): AdapterJournalRecord {
    this.assertOpen();
    const file = this.recordPath(key);
    try {
      return parseRecord(JSON.parse(fs.readFileSync(file, 'utf8')), key);
    } catch (error) {
      if (error instanceof AdapterJournalError) throw error;
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new AdapterJournalError('OPERATION_NOT_FOUND');
      throw new AdapterJournalError('JOURNAL_CORRUPT');
    }
  }

  create(record: Omit<AdapterJournalRecord, 'version'>): AdapterJournalRecord {
    this.assertOpen();
    const full: AdapterJournalRecord = { version: 1, ...record };
    const file = this.recordPath(full.row.key);
    const contents = JSON.stringify(full);
    const checked = parseRecord(JSON.parse(contents), full.row.key);
    // The ref must be observed only after an active unissued attempt was durably reserved.
    // Startup parsing intentionally still accepts correctly attached historical refs.
    if (checked.attempts.some((attempt) => attempt.nativeWriteRef !== undefined || attempt.ownerDiagnostic !== undefined))
      throw new AdapterJournalError('JOURNAL_CORRUPT');
    if (fs.existsSync(file)) throw new AdapterJournalError('JOURNAL_CORRUPT');
    const intent = intentIndexKey(full.row.context, full.row.call.intent);
    if ([...this.scan().values()].some((record) => intentIndexKey(record.row.context, record.row.call.intent) === intent))
      throw new AdapterJournalError('JOURNAL_CORRUPT');
    this.writeRecord(file, contents);
    return full;
  }

  save(record: AdapterJournalRecord): void {
    this.assertOpen();
    const previous = this.get(record.row.key);
    if (
      record.attempts
        .slice(previous.attempts.length)
        .some((attempt) => attempt.nativeWriteRef !== undefined || attempt.ownerDiagnostic !== undefined)
    )
      throw new AdapterJournalError('JOURNAL_CORRUPT');
    if (previous.domainTargetKey !== record.domainTargetKey) throw new AdapterJournalError('JOURNAL_CORRUPT');
    if (canonical((previous.controlProbe ?? null) as never) !== canonical((record.controlProbe ?? null) as never))
      throw new AdapterJournalError('JOURNAL_CORRUPT');
    for (let index = 0; index < previous.attempts.length; index++) {
      const old = previous.attempts[index],
        next = record.attempts[index];
      // Older attempts without a ref cannot be retroactively attributed to a prepared native target.
      if (
        !next ||
        ((old.ownedRef || next.ownedRef) && old.id !== next.id) ||
        ((old.nativeWriteRef || next.nativeWriteRef) && old.id !== next.id) ||
        canonical((old.ownedRef ?? null) as never) !== canonical((next.ownedRef ?? null) as never)
      )
        throw new AdapterJournalError('JOURNAL_CORRUPT');
      if (
        old.ownerDiagnostic !== undefined &&
        (old.id !== next.id ||
          old.method !== next.method ||
          old.startedAt !== next.startedAt ||
          old.endedAt !== next.endedAt ||
          old.code !== next.code ||
          old.result !== next.result ||
          canonical(old.ownerDiagnostic as never) !== canonical((next.ownerDiagnostic ?? null) as never))
      )
        throw new AdapterJournalError('JOURNAL_CORRUPT');
      if (old.ownerDiagnostic === undefined && next.ownerDiagnostic !== undefined) {
        const failureSettlement =
          typeof old.id === 'string' &&
          old.id.length > 0 &&
          previous.activeAttemptId === old.id &&
          record.activeAttemptId === undefined &&
          next.id === old.id &&
          next.method === old.method &&
          next.startedAt === old.startedAt &&
          old.endedAt === undefined &&
          old.code === undefined &&
          old.result === undefined &&
          typeof next.endedAt === 'string' &&
          next.endedAt.length > 0 &&
          typeof next.code === 'string' &&
          next.code.length > 0 &&
          next.result === undefined;
        if (!failureSettlement) throw new AdapterJournalError('JOURNAL_CORRUPT');
      }
      if (canonical((old.nativeWriteRef ?? null) as never) !== canonical((next.nativeWriteRef ?? null) as never)) {
        const preparing =
          previous.access === 'write' &&
          record.access === 'write' &&
          old.method === 'execute' &&
          next.method === 'execute' &&
          old.id &&
          old.id === next.id &&
          previous.activeAttemptId === old.id &&
          record.activeAttemptId === old.id &&
          old.mayHaveSent === false &&
          next.mayHaveSent === false &&
          old.startedAt === next.startedAt &&
          !old.endedAt &&
          !old.code &&
          !old.result &&
          !next.endedAt &&
          !next.code &&
          !next.result &&
          !old.nativeWriteRef &&
          !!next.nativeWriteRef;
        if (!preparing) throw new AdapterJournalError('JOURNAL_CORRUPT');
      }
    }
    const contents = JSON.stringify(record);
    parseRecord(JSON.parse(contents), record.row.key);
    this.writeRecord(this.recordPath(record.row.key), contents);
  }

  private assertOpen(): void {
    if (this.closed) throw new AdapterJournalError('SERVICE_UNAVAILABLE');
  }

  private writeRecord(target: string, contents: string): void {
    this.assertOpen();
    const temp = path.join(this.stagingDir, `${randomUUID()}.tmp`);
    let owned = false;
    let fd: number | undefined;
    try {
      fd = fs.openSync(temp, 'wx', 0o600);
      owned = true;
      fs.writeFileSync(fd, contents, 'utf8');
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      this.assertOpen();
      fs.renameSync(temp, target);
      owned = false;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
      if (owned) {
        try {
          fs.unlinkSync(temp);
        } catch {
          // Remove only this invocation's exclusively created staging file.
        }
      }
    }
  }

  private recoverLocalAttempts(): void {
    for (const record of this.scan().values()) {
      if (record.row.state === 'dispatching') {
        record.row.state = 'unknown';
        record.row.code = 'OUTCOME_UNKNOWN';
        const attempt = record.attempts.at(-1);
        if (attempt) attempt.localStop = 'unverified';
        this.save(record);
      }
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      const owner = JSON.parse(fs.readFileSync(this.lockFile, 'utf8')) as { pid?: unknown; token?: unknown };
      if (owner.pid === process.pid && owner.token === this.lockToken) fs.unlinkSync(this.lockFile);
    } catch {
      // The owner token is best-effort cleanup; corrupt state remains fail-closed on next open.
    }
  }
}

export function projectRow(record: AdapterJournalRecord): AdapterOperationRow {
  const row: AdapterOperationRow = {
    key: record.row.key,
    seq: record.row.seq,
    state: record.row.state as AdapterOperationState,
    call: record.row.call as AdapterCall,
    context: record.row.context as AdapterContext,
    artifactIds: [...record.row.artifactIds],
  };
  for (const key of ['code', 'externalId', 'url', 'output', 'facts'] as const) {
    const value = record.row[key];
    if (value !== undefined) (row as unknown as Record<string, unknown>)[key] = value;
  }
  const events: { id: string; kind: AdapterEventKind; at: string; externalId?: string }[] = record.events.flatMap((event) => {
    const kind = event.kind;
    if (kind !== 'sent' && kind !== 'accepted' && kind !== 'started') return [];
    return [{ id: event.id, kind, at: event.at, ...(event.externalId !== undefined ? { externalId: event.externalId } : {}) }];
  });
  Object.assign(row, { events });
  return row;
}
