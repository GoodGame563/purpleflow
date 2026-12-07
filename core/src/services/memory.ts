import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  MemoryEntry,
  MemoryDependency,
  ExternalRef,
  ExternalAccessContext,
  ExternalPolicy,
  MemoryGrant,
  MemoryItem,
  MemoryLease,
  MemoryLabels,
  MemoryPage,
  MemoryRef,
  MemoryRegistry,
  ReadWindow,
  MemoryTranscriptMessage,
} from '../model/memory.js';
import { acquireMemoryWriterLock, type MemoryWriterLock } from './memoryLock.js';

export type {
  ExternalAccessContext,
  ExternalPolicy,
  ExternalRef,
  MemoryDependency,
  MemoryEntry,
  MemoryGrant,
  MemoryItem,
  MemoryLease,
  MemoryPage,
  MemoryRef,
  MemoryRegistry,
} from '../model/memory.js';
export type { MemoryRef as Ref } from '../model/memory.js';

export interface MemoryRuntime extends MemoryRegistry {
  /** Issuer-only API; the trusted caller binds the reader and attempt before handing out a lease. */
  openLease(reader: string, attempt: string): MemoryLease;
  openScoped(reader: string, attempt: string, window: ReadWindow, parent?: MemoryLease): MemoryLease;
  readExact(lease: MemoryLease, refs: MemoryRef[]): MemoryItem[];
  currentLabels(lease: MemoryLease): MemoryLabels;
  recordDerivedRead(lease: MemoryLease, labels: MemoryLabels): void;
  retire(lease: MemoryLease): void;
}

interface Proposal {
  id: string;
  author: string;
  authorAttempt?: string;
  target: MemoryRef;
  text: string;
  origin: MemoryDependency[];
  requires: MemoryDependency[];
  status: 'pending' | 'accepted' | 'rejected' | 'stale';
}

interface State {
  schema: 1;
  rev: number;
  grants: Array<{ reader: string; source: string; grant: MemoryGrant }>;
  entries: MemoryEntry[];
  proposals: Proposal[];
}

interface LeaseState {
  reader: string;
  attempt: string;
  window?: ReadWindow;
  parentToken?: string;
  /** Items directly returned to the caller; nested dependencies are not exposed refs. */
  exposed: Map<string, MemoryItem>;
  /** Immutable-by-convention snapshots for direct items and their required closure. */
  provenance: Map<string, MemoryItem>;
  /** External resources actually disclosed by a trusted adapter. */
  externalExposed: Map<string, ExternalRef>;
  /** Immutable external dependency snapshots, including nested closure. */
  externalProvenance: Map<string, ExternalRef>;
  /** Required dependencies returned with each actually disclosed external object. */
  externalRequirements: Map<string, MemoryDependency[]>;
  derivedLabels: MemoryLabels;
  issuedLabels: Map<string, MemoryLabels>;
}

export interface MemoryRegistryOptions {
  dataDir: string;
  /** Called only after a transcript grant for this exact reader/source pair is validated. */
  readTranscript?: (source: string, ids?: readonly string[]) => MemoryTranscriptMessage[];
  /** Trusted adapter policy for the current connection/account state. Omission denies all external data. */
  externalPolicy?: ExternalPolicy;
  pageSize?: number;
}

const FORMAT = 1;
const PAGE_SIZE = 50;
const MAX_TEXT = 100_000;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const HASH = /^[a-f0-9]{64}$/;
const writers = new Set<string>();

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const digest = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const refKey = (ref: MemoryRef) => JSON.stringify(['memory', ref.source, ref.kind, ref.id, ref.version, ref.hash]);
const externalKey = (ref: ExternalRef) => JSON.stringify(['external', ref.source, ref.account, ref.resource, ref.version, ref.hash]);
const dependencyKey = (ref: MemoryDependency) => (ref.kind === 'external' ? externalKey(ref) : refKey(ref));
const grantKey = (reader: string, source: string) => JSON.stringify([reader, source]);
const same = (left: MemoryRef, right: MemoryRef) => refKey(left) === refKey(right);
const sameRefSet = (left: MemoryDependency[], right: MemoryDependency[]) => {
  const leftKeys = new Set(left.map(dependencyKey));
  const rightKeys = new Set(right.map(dependencyKey));
  return leftKeys.size === rightKeys.size && [...leftKeys].every((key) => rightKeys.has(key));
};
const sameItemSnapshot = (left: MemoryItem, right: MemoryItem) =>
  same(left.ref, right.ref) &&
  left.text === right.text &&
  sameRefSet(left.origin, right.origin) &&
  sameRefSet(left.requires, right.requires);

function validId(value: unknown): value is string {
  return typeof value === 'string' && ID.test(value);
}

function validateRef(value: unknown): asserts value is MemoryRef {
  if (!value || typeof value !== 'object') throw new Error('Invalid memory ref');
  const ref = value as Record<string, unknown>;
  if (!validId(ref.source) || !validId(ref.id) || !['entry', 'message'].includes(String(ref.kind))) throw new Error('Invalid memory ref');
  if (!Number.isSafeInteger(ref.version) || Number(ref.version) < 1 || typeof ref.hash !== 'string' || !HASH.test(ref.hash)) {
    throw new Error('Invalid memory ref');
  }
  const allowed = new Set(['source', 'kind', 'id', 'version', 'hash']);
  if (Object.keys(ref).some((key) => !allowed.has(key))) throw new Error('Invalid memory ref fields');
}

function validateExternalRef(value: unknown): asserts value is ExternalRef {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid external ref');
  const ref = value as Record<string, unknown>;
  if (
    ref.kind !== 'external' ||
    !validId(ref.source) ||
    !validId(ref.account) ||
    !validId(ref.resource) ||
    typeof ref.version !== 'string' ||
    !ref.version.length ||
    ref.version.length > 256 ||
    typeof ref.hash !== 'string' ||
    !HASH.test(ref.hash)
  ) {
    throw new Error('Invalid external ref');
  }
  const allowed = new Set(['kind', 'source', 'account', 'resource', 'version', 'hash']);
  if (Object.keys(ref).some((key) => !allowed.has(key))) throw new Error('Invalid external ref fields');
}

function validateDependency(value: unknown): asserts value is MemoryDependency {
  if (value && typeof value === 'object' && (value as Record<string, unknown>).kind === 'external') {
    validateExternalRef(value);
  } else {
    validateRef(value);
  }
}

function validateGrant(value: unknown, source: string): asserts value is MemoryGrant {
  if (!value || typeof value !== 'object') throw new Error('Invalid memory grant');
  const grant = value as Record<string, unknown>;
  if (grant.mode === 'deny' || grant.mode === 'saved' || grant.mode === 'transcript') {
    if (Object.keys(grant).length !== 1) throw new Error('Invalid memory grant fields');
    return;
  }
  if (grant.mode !== 'selected' || !Array.isArray(grant.refs) || Object.keys(grant).length !== 2) throw new Error('Invalid memory grant');
  const keys = new Set<string>();
  for (const ref of grant.refs) {
    validateRef(ref);
    if (ref.source !== source || ref.kind !== 'entry') throw new Error('Selected grant must contain entries from its source');
    const key = refKey(ref);
    if (keys.has(key)) throw new Error('Duplicate selected memory ref');
    keys.add(key);
  }
  if (grant.refs.length > 10_000) throw new Error('Too many selected refs');
}

/** This is an object-kind filter only. Call it after validating the reader/source pair. */
export function matches(grant: MemoryGrant | undefined, ref: MemoryRef): boolean {
  if (grant?.mode === 'transcript') return ref.kind === 'message';
  if (ref.kind !== 'entry') return false;
  return grant?.mode === 'saved' || (grant?.mode === 'selected' && grant.refs.some((candidate) => same(candidate, ref)));
}

function validateState(value: unknown): asserts value is State {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid memory registry schema');
  const state = value as Record<string, unknown>;
  if (state.schema !== FORMAT || !Number.isSafeInteger(state.rev) || Number(state.rev) < 0)
    throw new Error('Invalid memory registry schema');
  if (!Array.isArray(state.grants) || !Array.isArray(state.entries) || !Array.isArray(state.proposals))
    throw new Error('Invalid memory registry schema');
  if (Object.keys(state).some((key) => !['schema', 'rev', 'grants', 'entries', 'proposals'].includes(key)))
    throw new Error('Unknown memory registry fields');
  const grantPairs = new Set<string>();
  for (const raw of state.grants) {
    if (!raw || typeof raw !== 'object') throw new Error('Invalid persisted grant');
    const row = raw as Record<string, unknown>;
    if (Object.keys(row).some((key) => !['reader', 'source', 'grant'].includes(key))) throw new Error('Unknown persisted grant fields');
    if (!validId(row.reader) || !validId(row.source) || row.reader === row.source) throw new Error('Invalid persisted grant pair');
    validateGrant(row.grant, row.source);
    const key = grantKey(row.reader, row.source);
    if (grantPairs.has(key)) throw new Error('Duplicate persisted grant');
    grantPairs.add(key);
  }
  const refs = new Set<string>();
  const ordinals = new Set<string>();
  const versions = new Set<string>();
  for (const raw of state.entries) {
    if (!raw || typeof raw !== 'object') throw new Error('Invalid persisted entry');
    const entry = raw as MemoryEntry;
    if (Object.keys(entry).some((key) => !['ref', 'text', 'origin', 'requires', 'attempt', 'ordinal'].includes(key)))
      throw new Error('Unknown persisted entry fields');
    validateRef(entry.ref);
    if (
      entry.ref.kind !== 'entry' ||
      typeof entry.text !== 'string' ||
      entry.text.length > MAX_TEXT ||
      digest(entry.text) !== entry.ref.hash
    ) {
      throw new Error('Invalid or changed persisted entry');
    }
    if (!validId(entry.attempt) || !Number.isSafeInteger(entry.ordinal) || entry.ordinal < 0)
      throw new Error('Invalid persisted entry identity');
    if (!Array.isArray(entry.origin) || !Array.isArray(entry.requires)) throw new Error('Invalid persisted provenance');
    for (const ref of [...entry.origin, ...entry.requires]) validateDependency(ref);
    const key = refKey(entry.ref);
    if (refs.has(key)) throw new Error('Duplicate persisted memory ref');
    refs.add(key);
    const versionKey = JSON.stringify([entry.ref.source, entry.ref.id, entry.ref.version]);
    if (versions.has(versionKey)) throw new Error('Duplicate memory entry version');
    versions.add(versionKey);
    const ordinalKey = `${entry.ref.source}\0${entry.attempt}\0${entry.ordinal}`;
    if (ordinals.has(ordinalKey)) throw new Error('Duplicate lesson ordinal');
    ordinals.add(ordinalKey);
  }
  const versionChains = new Map<string, number[]>();
  for (const raw of state.entries as MemoryEntry[]) {
    const key = JSON.stringify([raw.ref.source, raw.ref.id]);
    const chain = versionChains.get(key) ?? [];
    chain.push(raw.ref.version);
    versionChains.set(key, chain);
  }
  for (const chain of versionChains.values()) {
    chain.sort((a, b) => a - b);
    if (chain.some((version, index) => version !== index + 1)) throw new Error('Invalid memory entry version sequence');
  }
  const proposalIds = new Set<string>();
  for (const raw of state.proposals) {
    if (!raw || typeof raw !== 'object') throw new Error('Invalid persisted proposal');
    const proposal = raw as Proposal;
    if (
      Object.keys(proposal).some(
        (key) => !['id', 'author', 'authorAttempt', 'target', 'text', 'origin', 'requires', 'status'].includes(key),
      )
    )
      throw new Error('Unknown persisted proposal fields');
    if (!validId(proposal.id) || !validId(proposal.author) || typeof proposal.text !== 'string' || proposal.text.length > MAX_TEXT) {
      throw new Error('Invalid persisted proposal');
    }
    validateRef(proposal.target);
    if (proposal.authorAttempt !== undefined && !validId(proposal.authorAttempt))
      throw new Error('Invalid persisted proposal author attempt');
    if (proposal.target.kind !== 'entry' || !['pending', 'accepted', 'rejected', 'stale'].includes(proposal.status))
      throw new Error('Invalid persisted proposal');
    if (!Array.isArray(proposal.origin) || !Array.isArray(proposal.requires)) throw new Error('Invalid persisted proposal provenance');
    for (const ref of [...proposal.origin, ...proposal.requires]) validateDependency(ref);
    if (proposalIds.has(proposal.id)) throw new Error('Duplicate persisted proposal');
    proposalIds.add(proposal.id);
  }
}

function writeDurable(file: string, data: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, data, 'utf8');
    fs.fsyncSync(fd);
  } catch (error) {
    fs.closeSync(fd);
    fs.rmSync(temp, { force: true });
    throw error;
  }
  fs.closeSync(fd);
  try {
    fs.renameSync(temp, file);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
}

export function createMemoryRegistry(options: MemoryRegistryOptions): MemoryRuntime {
  if (!options.dataDir || !path.isAbsolute(options.dataDir)) throw new Error('Memory dataDir must be an absolute path');
  const dir = path.join(options.dataDir, 'memory');
  fs.mkdirSync(dir, { recursive: true });
  const lockFile = path.join(dir, 'owner.sqlite');
  const writerKey = path.resolve(lockFile).toLowerCase();
  if (writers.has(writerKey)) throw new Error('Memory registry already has an active writer');
  const writerLock: MemoryWriterLock = acquireMemoryWriterLock(lockFile);
  writers.add(writerKey);
  const dataFile = path.join(dir, 'v1.json');
  const initializedFile = path.join(dir, '.initialized');
  let state: State;
  try {
    const hasData = fs.existsSync(dataFile);
    const initialized = fs.existsSync(initializedFile);
    if (!hasData && initialized) throw new Error('Initialized memory registry snapshot is missing');
    if (hasData && !initialized) throw new Error('Memory registry initialization marker is missing');
    if (hasData) {
      try {
        const marker: unknown = JSON.parse(fs.readFileSync(initializedFile, 'utf8'));
        if (!marker || typeof marker !== 'object' || Array.isArray(marker)) throw new Error();
        const record = marker as Record<string, unknown>;
        if (record.schema !== FORMAT || record.initialized !== true || Object.keys(record).length !== 2) throw new Error();
      } catch (error) {
        throw new Error('Memory registry initialization marker is corrupt', { cause: error });
      }
      try {
        const parsed: unknown = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
        validateState(parsed);
        state = parsed;
      } catch (error) {
        throw new Error(`Memory registry is corrupt; execution is blocked: ${(error as Error).message}`, { cause: error });
      }
    } else {
      state = { schema: FORMAT, rev: 0, grants: [], entries: [], proposals: [] };
      validateState(state);
      writeDurable(initializedFile, JSON.stringify({ schema: FORMAT, initialized: true }));
      writeDurable(dataFile, JSON.stringify(state, null, 2) + '\n');
    }
  } catch (error) {
    try {
      writerLock.close();
    } finally {
      writers.delete(writerKey);
    }
    throw error;
  }

  let closed = false;
  const leases = new Map<string, LeaseState>();
  const activeLeaseOperations = new Set<string>();
  const latest = (source: string, id: string) =>
    [...state.entries]
      .filter((entry) => entry.ref.source === source && entry.ref.id === id)
      .sort((a, b) => b.ref.version - a.ref.version)[0];
  const entryFor = (ref: MemoryRef) => state.entries.find((entry) => same(entry.ref, ref));
  const grantFor = (reader: string, source: string): MemoryGrant | undefined => {
    if (reader === source) return { mode: 'saved' };
    return state.grants.find((row) => row.reader === reader && row.source === source)?.grant;
  };
  const externalAllowed = (context: ExternalAccessContext, ref: ExternalRef, purpose: 'read' | 'publish', recipient?: string): boolean => {
    if (!options.externalPolicy) return false;
    try {
      return options.externalPolicy.allowed(clone(context), clone(ref), purpose, recipient) === true;
    } catch {
      return false;
    }
  };
  const externalRevision = (context: ExternalAccessContext): string | undefined => {
    if (!options.externalPolicy) return undefined;
    try {
      const revision = options.externalPolicy.revision(clone(context));
      if (typeof revision !== 'string' || !revision || revision.length > 256) return undefined;
      return revision;
    } catch {
      return undefined;
    }
  };
  const assertExternalRevision = (context: ExternalAccessContext, expected: string | undefined): void => {
    if (!options.externalPolicy) {
      if (expected !== undefined) throw new Error('External policy became unavailable');
      return;
    }
    const current = externalRevision(context);
    if (expected === undefined || current !== expected) throw new Error('External policy became stale');
  };
  const currentEntriesFor = (reader: string, source: string): MemoryEntry[] => {
    const grant = grantFor(reader, source);
    if (!grant || grant.mode === 'deny' || grant.mode === 'transcript') return [];
    const available = state.entries.filter((entry) => entry.ref.source === source && matches(grant, entry.ref));
    if (grant.mode === 'selected') return available;
    const current = new Map<string, MemoryEntry>();
    for (const entry of available) {
      const previous = current.get(entry.ref.id);
      if (!previous || previous.ref.version < entry.ref.version) current.set(entry.ref.id, entry);
    }
    return [...current.values()];
  };
  const transcriptFor = (
    reader: string,
    source: string,
    cache?: Map<string, MemoryItem[]>,
    allowOwnerHistory = false,
    selectedMessageIds?: readonly string[],
  ): MemoryItem[] => {
    const grant = grantFor(reader, source);
    if ((!allowOwnerHistory && reader === source) || (reader !== source && grant?.mode !== 'transcript') || !options.readTranscript)
      return [];
    if (selectedMessageIds && selectedMessageIds.length > 10_000) throw new Error('Invalid exact transcript selection');
    const selectedIds = selectedMessageIds ? new Set(selectedMessageIds) : undefined;
    if (selectedIds && selectedIds.size !== selectedMessageIds!.length) throw new Error('Duplicate exact transcript message ID');
    if (selectedIds) for (const id of selectedIds) if (!validId(id)) throw new Error('Invalid exact transcript message ID');
    const fullCacheKey = `${source}\0full`;
    const selectedCacheKey = selectedIds ? `${source}\0set\0${digest(JSON.stringify([...selectedIds].sort()))}` : fullCacheKey;
    const cached =
      cache?.get(selectedCacheKey) ??
      (selectedIds
        ? (() => {
            const perId = [...selectedIds].map((id) => cache?.get(`${source}\0id\0${id}`));
            return perId.every((items): items is MemoryItem[] => items !== undefined) ? perId.flat() : undefined;
          })()
        : undefined);
    if (cached) return cached;
    const messageIds = new Set<string>();
    const rawMessages = options.readTranscript(source, selectedMessageIds ? [...selectedIds!] : undefined);
    if (!Array.isArray(rawMessages)) throw new Error('Invalid transcript result');
    const items: MemoryItem[] = [];
    for (const rawMessage of rawMessages) {
      // For exact reads, discard unrelated records before cloning or touching their text/provenance.
      if (selectedIds && (!rawMessage || typeof rawMessage !== 'object' || !selectedIds.has(rawMessage.id))) continue;
      const message = clone(rawMessage);
      if (!validId(message.id) || typeof message.text !== 'string') throw new Error('Invalid transcript message');
      if (messageIds.has(message.id)) throw new Error('Duplicate transcript message ID');
      messageIds.add(message.id);
      if (!Array.isArray(message.origin) || !Array.isArray(message.requires)) {
        throw new Error('Transcript provenance is missing; strict transcript access is blocked');
      }
      for (const dependency of [...message.origin, ...message.requires]) validateDependency(dependency);
      items.push({
        ref: { source, kind: 'message' as const, id: message.id, version: 1, hash: digest(message.text) },
        text: message.text,
        origin: message.origin,
        requires: message.requires,
      });
    }
    cache?.set(selectedCacheKey, items);
    for (const item of items) cache?.set(`${source}\0id\0${item.ref.id}`, [item]);
    return items;
  };
  const resolveReadable = (
    reader: string,
    attempt: string,
    ref: MemoryRef,
    pathSeen = new Set<string>(),
    transcriptCache?: Map<string, MemoryItem[]>,
  ): MemoryItem | undefined => {
    const key = refKey(ref);
    if (pathSeen.has(key) || pathSeen.size >= 256) return undefined;
    pathSeen.add(key);
    const grant = grantFor(reader, ref.source);
    if (!grant || grant.mode === 'deny' || !matches(grant, ref)) return undefined;
    let item: MemoryItem | undefined;
    if (ref.kind === 'entry') {
      const found = entryFor(ref);
      if (!found) return undefined;
      if (grant.mode === 'saved' && latest(ref.source, ref.id)?.ref.version !== ref.version && reader !== ref.source) return undefined;
      item = found;
    } else {
      item = transcriptFor(reader, ref.source, transcriptCache, false, [ref.id]).find((candidate) => same(candidate.ref, ref));
    }
    if (!item) return undefined;
    for (const required of item.requires) {
      if (!resolveDependencyReadable({ reader, attempt }, required, new Set(pathSeen), transcriptCache)) return undefined;
    }
    return item;
  };
  const resolveDependencyReadable = (
    context: ExternalAccessContext,
    dependency: MemoryDependency,
    pathSeen = new Set<string>(),
    transcriptCache?: Map<string, MemoryItem[]>,
  ): MemoryDependency | MemoryItem | undefined => {
    if (dependency.kind === 'external') {
      const key = externalKey(dependency);
      if (pathSeen.has(key) || pathSeen.size >= 256 || !externalAllowed(context, dependency, 'read')) return undefined;
      return clone(dependency);
    }
    return resolveReadable(context.reader, context.attempt, dependency, pathSeen, transcriptCache);
  };
  const closureHasExternal = (
    reader: string,
    ref: MemoryRef,
    seen = new Set<string>(),
    transcriptCache?: Map<string, MemoryItem[]>,
  ): boolean => {
    const key = refKey(ref);
    if (seen.has(key) || seen.size >= 256) return false;
    seen.add(key);
    const item =
      ref.kind === 'entry'
        ? entryFor(ref)
        : transcriptFor(reader, ref.source, transcriptCache, false, ref.kind === 'message' ? [ref.id] : undefined).find((candidate) =>
            same(candidate.ref, ref),
          );
    return !!item?.requires.some(
      (dependency) => dependency.kind === 'external' || closureHasExternal(reader, dependency, new Set(seen), transcriptCache),
    );
  };
  const leaseFor = (lease: MemoryLease): LeaseState => {
    if (closed) throw new Error('Memory registry is closed');
    const found = lease && typeof lease.token === 'string' ? leases.get(lease.token) : undefined;
    if (!found) throw new Error('Invalid or stale memory lease');
    return found;
  };
  const leaseByToken = (token: string): LeaseState => {
    const found = leases.get(token);
    if (!found || closed) throw new Error('Invalid or stale memory lease');
    return found;
  };
  const explicitlyDenied = (reader: string, source: string): boolean => reader !== source && grantFor(reader, source)?.mode === 'deny';
  const windowAllows = (session: LeaseState, ref: MemoryRef): boolean => {
    if (!session.window) return true;
    return (
      session.window.exact.some((candidate) => same(candidate, ref)) ||
      (session.window.ownSaved && session.reader === ref.source && ref.kind === 'entry') ||
      session.window.connected.includes(ref.source)
    );
  };
  const resolveScoped = (
    session: LeaseState,
    ref: MemoryRef,
    direct = true,
    seen = new Set<string>(),
    transcriptCache = new Map<string, MemoryItem[]>(),
  ): MemoryItem | undefined => {
    const key = refKey(ref);
    if (seen.has(key) || seen.size >= 256 || (direct && !windowAllows(session, ref))) return undefined;
    const nextSeen = new Set(seen);
    nextSeen.add(key);
    let item: MemoryItem | undefined;
    if (session.parentToken) {
      if (explicitlyDenied(session.reader, ref.source)) return undefined;
      item = resolveScoped(leaseByToken(session.parentToken), ref, direct, seen, transcriptCache);
    } else if (session.window && ref.kind === 'message' && ref.source === session.reader) {
      item = transcriptFor(session.reader, ref.source, transcriptCache, true, [ref.id]).find((candidate) => same(candidate.ref, ref));
    } else {
      item = resolveReadable(session.reader, session.attempt, ref, new Set(), transcriptCache);
    }
    if (!item) return undefined;
    for (const required of item.requires) {
      if (required.kind === 'external') {
        // External privileges cannot be delegated through a memory lease.
        if (session.parentToken || !resolveDependencyReadable({ reader: session.reader, attempt: session.attempt }, required))
          return undefined;
        continue;
      }
      if (!resolveScoped(session, required, false, nextSeen, transcriptCache)) return undefined;
    }
    return item;
  };
  const candidatesForLease = (session: LeaseState, transcriptCache = new Map<string, MemoryItem[]>()): MemoryItem[] => {
    const candidates: MemoryItem[] = [];
    if (!session.window) {
      const sources = new Set(state.entries.map((entry) => entry.ref.source));
      for (const row of state.grants) if (row.reader === session.reader) sources.add(row.source);
      for (const source of sources) {
        const grant = grantFor(session.reader, source);
        if (!grant || grant.mode === 'deny') continue;
        if (grant.mode === 'transcript') candidates.push(...transcriptFor(session.reader, source, transcriptCache));
        else candidates.push(...currentEntriesFor(session.reader, source));
      }
    } else {
      if (session.window.ownSaved) candidates.push(...currentEntriesFor(session.reader, session.reader));
      for (const source of session.window.connected) {
        const grant = grantFor(session.reader, source);
        if (!grant || grant.mode === 'deny') continue;
        if (grant?.mode === 'transcript') candidates.push(...transcriptFor(session.reader, source, transcriptCache));
        else if (grant) candidates.push(...currentEntriesFor(session.reader, source));
      }
      for (const ref of session.window.exact) {
        const item = resolveScoped(session, ref, true, new Set(), transcriptCache);
        if (item) candidates.push(item);
      }
    }
    return [...new Map(candidates.map((item) => [refKey(item.ref), item])).values()];
  };
  const prepareExposure = (session: LeaseState, selected: MemoryItem[], transcriptCache = new Map<string, MemoryItem[]>()) => {
    const pendingSnapshots = new Map<string, MemoryItem>();
    const pendingExternalSnapshots = new Map<string, ExternalRef>();
    const recordClosure = (item: MemoryItem, pathSeen = new Set<string>()): void => {
      const key = refKey(item.ref);
      if (pathSeen.has(key)) throw new Error('STALE_PROVENANCE: cyclic disclosure closure');
      pathSeen.add(key);
      const prior = session.provenance.get(key) ?? pendingSnapshots.get(key);
      if (prior && !sameItemSnapshot(prior, item)) throw new Error('STALE_PROVENANCE: metadata changed for an exact ref');
      const snapshot = prior ?? clone(item);
      pendingSnapshots.set(key, snapshot);
      for (const required of snapshot.requires) {
        if (required.kind === 'external') {
          if (session.parentToken || !externalAllowed({ reader: session.reader, attempt: session.attempt }, required, 'read')) {
            throw new Error('STALE_PROVENANCE: required external disclosure is not readable');
          }
          pendingExternalSnapshots.set(externalKey(required), clone(required));
          continue;
        }
        const dependency = resolveScoped(session, required, false);
        if (!dependency) throw new Error('STALE_PROVENANCE: required disclosure is no longer readable');
        recordClosure(dependency, pathSeen);
      }
      pathSeen.delete(key);
    };
    for (const item of selected) {
      const current = resolveScoped(session, item.ref, true, new Set(), transcriptCache);
      if (!current) throw new Error('Memory selection access changed during callback');
      if (!sameItemSnapshot(item, current)) throw new Error('STALE_PROVENANCE: metadata changed during scoped selection');
      recordClosure(current);
    }
    return { pendingSnapshots, pendingExternalSnapshots, transcriptCache };
  };
  const commitExposure = (
    session: LeaseState,
    selected: MemoryItem[],
    pendingSnapshots: Map<string, MemoryItem>,
    pendingExternalSnapshots: Map<string, ExternalRef>,
  ) => {
    for (const [key, item] of pendingSnapshots) session.provenance.set(key, clone(item));
    for (const [key, ref] of pendingExternalSnapshots) session.externalProvenance.set(key, clone(ref));
    for (const item of selected) {
      const key = refKey(item.ref);
      if (!session.exposed.has(key)) session.exposed.set(key, clone(session.provenance.get(key)!));
    }
  };
  const beginLeaseOperation = (lease: MemoryLease) => {
    const session = leaseFor(lease);
    const token = lease.token;
    // Callbacks are synchronous; rejecting reentry keeps each provenance snapshot stable until commit.
    if (activeLeaseOperations.has(token)) throw new Error('Memory lease reentry denied');
    activeLeaseOperations.add(token);
    return {
      session,
      release: () => activeLeaseOperations.delete(token),
    };
  };
  const assertCurrentOperation = (lease: MemoryLease, session: LeaseState, expectedRev: number): void => {
    if (state.rev !== expectedRev) throw new Error('Memory operation became stale during callback');
    if (leaseFor(lease) !== session) throw new Error('Memory operation lease became stale during callback');
    let current = session;
    const seen = new Set<string>();
    while (current.parentToken) {
      if (seen.has(current.parentToken)) throw new Error('Memory delegation chain is invalid');
      seen.add(current.parentToken);
      current = leaseByToken(current.parentToken);
    }
  };
  const transact = (expectedRev: number, mutate: (next: State) => void): number => {
    if (closed) throw new Error('Memory registry is closed');
    if (expectedRev !== state.rev) throw new Error(`Memory revision conflict: expected ${state.rev}, received ${expectedRev}`);
    const next = clone(state);
    mutate(next);
    next.rev = state.rev + 1;
    validateState(next);
    writeDurable(dataFile, JSON.stringify(next, null, 2) + '\n');
    state = next;
    return next.rev;
  };
  const collectProvenance = (lease: LeaseState, explicit: MemoryRef[] = []) => {
    for (const ref of explicit) {
      validateRef(ref);
      if (!lease.exposed.has(refKey(ref))) throw new Error('Provenance ref was not disclosed to this lease');
    }
    const items = [...lease.exposed.values()];
    const origin = new Map<string, MemoryDependency>();
    const requires = new Map<string, MemoryDependency>();
    const addLineage = (ref: MemoryRef, visited = new Set<string>()) => {
      const key = refKey(ref);
      if (visited.has(key)) return;
      visited.add(key);
      origin.set(key, ref);
      const item = lease.provenance.get(key) ?? (ref.kind === 'entry' ? entryFor(ref) : undefined);
      if (item) {
        for (const inherited of item.origin) origin.set(dependencyKey(inherited), inherited);
        for (const required of item.requires) {
          requires.set(dependencyKey(required), required);
          if (required.kind === 'external') addExternalLineage(required, visited);
          else addLineage(required, visited);
        }
      }
    };
    const addExternalLineage = (ref: ExternalRef, visited = new Set<string>()) => {
      const key = externalKey(ref);
      if (visited.has(key)) return;
      visited.add(key);
      origin.set(key, ref);
      requires.set(key, ref);
      for (const required of lease.externalRequirements.get(key) ?? []) {
        requires.set(dependencyKey(required), required);
        if (required.kind === 'external') addExternalLineage(required, visited);
        else addLineage(required, visited);
      }
    };
    for (const item of items) {
      const ref = item.ref;
      requires.set(refKey(ref), ref);
      addLineage(ref);
    }
    for (const ref of lease.externalExposed.values()) addExternalLineage(ref);
    for (const ref of explicit) requires.set(refKey(ref), ref);
    for (const dependency of lease.derivedLabels.origin) origin.set(dependencyKey(dependency), dependency);
    for (const dependency of lease.derivedLabels.requires) requires.set(dependencyKey(dependency), dependency);
    return { origin: [...origin.values()], requires: [...requires.values()] };
  };
  const emptyLabels = (): MemoryLabels => ({ origin: [], requires: [] });
  const labelsKey = (labels: MemoryLabels) =>
    JSON.stringify({
      origin: [...new Set(labels.origin.map(dependencyKey))].sort(),
      requires: [...new Set(labels.requires.map(dependencyKey))].sort(),
    });

  return {
    get revision() {
      return state.rev;
    },
    openLease(reader, attempt) {
      if (closed) throw new Error('Memory registry is closed');
      if (!validId(reader) || !validId(attempt)) throw new Error('Invalid lease identity');
      const token = randomBytes(32).toString('base64url');
      leases.set(token, {
        reader,
        attempt,
        exposed: new Map(),
        provenance: new Map(),
        externalExposed: new Map(),
        externalProvenance: new Map(),
        externalRequirements: new Map(),
        derivedLabels: emptyLabels(),
        issuedLabels: new Map(),
      });
      return Object.freeze({ token });
    },
    openScoped(reader, attempt, window, parent) {
      if (closed) throw new Error('Memory registry is closed');
      if (!validId(reader) || !validId(attempt) || !window || typeof window !== 'object') throw new Error('Invalid scoped lease');
      if (typeof window.ownSaved !== 'boolean' || !Array.isArray(window.connected) || !Array.isArray(window.exact))
        throw new Error('Invalid scoped memory window');
      if (window.connected.length > 10_000 || window.exact.length > 10_000) throw new Error('Scoped memory window is too large');
      const copiedWindow: ReadWindow = {
        ownSaved: window.ownSaved,
        connected: [
          ...new Set(
            window.connected.map((source) => {
              if (!validId(source)) throw new Error('Invalid connected memory source');
              return source;
            }),
          ),
        ],
        exact: window.exact.map((ref) => {
          validateRef(ref);
          return clone(ref);
        }),
      };
      if (new Set(copiedWindow.exact.map(refKey)).size !== copiedWindow.exact.length) throw new Error('Duplicate exact memory ref');
      let parentSession: LeaseState | undefined;
      let release = () => {};
      let parentRevision = state.rev;
      if (parent) {
        if (copiedWindow.ownSaved || copiedWindow.connected.length) throw new Error('Child memory windows may contain exact refs only');
        const operation = beginLeaseOperation(parent);
        parentSession = operation.session;
        release = operation.release;
        parentRevision = state.rev;
        try {
          const childSession: LeaseState = {
            reader,
            attempt,
            window: copiedWindow,
            parentToken: parent.token,
            exposed: new Map(),
            provenance: new Map(),
            externalExposed: new Map(),
            externalProvenance: new Map(),
            externalRequirements: new Map(),
            derivedLabels: emptyLabels(),
            issuedLabels: new Map(),
          };
          const transcriptCache = new Map<string, MemoryItem[]>();
          for (const ref of copiedWindow.exact) {
            if (
              explicitlyDenied(reader, ref.source) ||
              !resolveScoped(parentSession, ref, true, new Set(), transcriptCache) ||
              !resolveScoped(childSession, ref, true, new Set(), transcriptCache)
            ) {
              throw new Error('Child memory ref is outside the parent access window');
            }
          }
          assertCurrentOperation(parent, parentSession, parentRevision);
        } catch (error) {
          release();
          throw error;
        }
      }
      try {
        if (state.rev !== parentRevision) throw new Error('Scoped memory window became stale');
        const token = randomBytes(32).toString('base64url');
        leases.set(token, {
          reader,
          attempt,
          window: copiedWindow,
          ...(parent ? { parentToken: parent.token } : {}),
          exposed: new Map(),
          provenance: new Map(),
          externalExposed: new Map(),
          externalProvenance: new Map(),
          externalRequirements: new Map(),
          derivedLabels: emptyLabels(),
          issuedLabels: new Map(),
        });
        return Object.freeze({ token });
      } finally {
        release();
      }
    },
    setGrant(rev, reader, source, grant) {
      if (!validId(reader) || !validId(source) || reader === source) throw new Error('Invalid reader/source pair');
      if (grant !== null) validateGrant(grant, source);
      const committed = transact(rev, (next) => {
        next.grants = next.grants.filter((row) => row.reader !== reader || row.source !== source);
        if (grant !== null) next.grants.push({ reader, source, grant: clone(grant) });
      });
      for (const [token, lease] of leases) if (lease.reader === reader) leases.delete(token);
      return committed;
    },
    select(lease, query, cursor): MemoryPage {
      const { session, release } = beginLeaseOperation(lease);
      try {
        const selectionRevision = state.rev;
        const externalContext = { reader: session.reader, attempt: session.attempt };
        const policyRevision = externalRevision(externalContext);
        if (typeof query !== 'string' || query.length > 2_000) throw new Error('Invalid memory query');
        let offset = 0;
        if (cursor) {
          try {
            const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
              rev: number;
              query: string;
              lease: string;
              offset: number;
            };
            if (
              parsed.rev !== state.rev ||
              parsed.query !== digest(query) ||
              parsed.lease !== digest(lease.token) ||
              !Number.isSafeInteger(parsed.offset) ||
              parsed.offset < 0
            ) {
              throw new Error();
            }
            offset = parsed.offset;
          } catch {
            throw new Error('Invalid or stale memory cursor');
          }
        }
        const transcriptCache = new Map<string, MemoryItem[]>();
        const transcriptOrder = new Map<string, number>();
        const candidates = candidatesForLease(session, transcriptCache).filter(
          (item) => !!resolveScoped(session, item.ref, true, new Set(), transcriptCache),
        );
        for (const source of new Set(candidates.filter((item) => item.ref.kind === 'message').map((item) => item.ref.source))) {
          for (const [index, item] of transcriptFor(session.reader, source, transcriptCache).entries()) {
            transcriptOrder.set(refKey(item.ref), index);
          }
        }
        const normalizedQuery = query.trim().toLocaleLowerCase();
        const filtered = candidates
          .filter((item) => !normalizedQuery || item.text.toLocaleLowerCase().includes(normalizedQuery))
          .sort((a, b) => {
            const sourceOrder = a.ref.source.localeCompare(b.ref.source);
            if (sourceOrder) return sourceOrder;
            const kindOrder = a.ref.kind.localeCompare(b.ref.kind);
            if (kindOrder) return kindOrder;
            if (a.ref.kind === 'message' && b.ref.kind === 'message') {
              return (transcriptOrder.get(refKey(a.ref)) ?? 0) - (transcriptOrder.get(refKey(b.ref)) ?? 0);
            }
            return a.ref.id.localeCompare(b.ref.id);
          });
        const pageSize = Math.max(1, Math.min(options.pageSize ?? PAGE_SIZE, PAGE_SIZE));
        const selected = filtered.slice(offset, offset + pageSize);
        const { pendingSnapshots, pendingExternalSnapshots } = prepareExposure(session, selected, transcriptCache);
        const nextOffset = offset + selected.length;
        const next =
          nextOffset < filtered.length
            ? Buffer.from(
                JSON.stringify({ rev: state.rev, query: digest(query), lease: digest(lease.token), offset: nextOffset }),
              ).toString('base64url')
            : undefined;
        if (state.rev !== selectionRevision) throw new Error('Memory selection became stale during callback');
        if (leaseFor(lease) !== session) throw new Error('Memory lease became stale during callback');
        assertExternalRevision(externalContext, policyRevision);
        assertCurrentOperation(lease, session, selectionRevision);
        commitExposure(session, selected, pendingSnapshots, pendingExternalSnapshots);
        return { items: clone(selected), ...(next ? { next } : {}) };
      } finally {
        release();
      }
    },
    readExact(lease, refs) {
      const { session, release } = beginLeaseOperation(lease);
      try {
        const operationRevision = state.rev;
        const externalContext = { reader: session.reader, attempt: session.attempt };
        if (!Array.isArray(refs) || refs.length > 10_000) throw new Error('Invalid exact memory selection');
        const selectedRefs = clone(refs);
        selectedRefs.forEach((ref) => {
          validateRef(ref);
        });
        if (new Set(selectedRefs.map(refKey)).size !== selectedRefs.length) throw new Error('Duplicate exact memory ref');
        const policyRevision = externalRevision(externalContext);
        const transcriptCache = new Map<string, MemoryItem[]>();
        const selected = selectedRefs.map((ref) => resolveScoped(session, ref, true, new Set(), transcriptCache));
        if (selected.some((item) => !item)) throw new Error('Exact memory selection is unavailable');
        const items = selected as MemoryItem[];
        const { pendingSnapshots, pendingExternalSnapshots } = prepareExposure(session, items, transcriptCache);
        assertExternalRevision(externalContext, policyRevision);
        assertCurrentOperation(lease, session, operationRevision);
        commitExposure(session, items, pendingSnapshots, pendingExternalSnapshots);
        return clone(items);
      } finally {
        release();
      }
    },
    currentLabels(lease) {
      const { session, release } = beginLeaseOperation(lease);
      try {
        const operationRevision = state.rev;
        const context = { reader: session.reader, attempt: session.attempt };
        const policyRevision = externalRevision(context);
        for (const item of session.exposed.values()) {
          if (!resolveScoped(session, item.ref, true)) throw new Error('Memory source access is no longer valid');
        }
        const labels = collectProvenance(session);
        for (const dependency of labels.requires) {
          if (dependency.kind === 'external') {
            if (session.parentToken || !externalAllowed(context, dependency, 'read')) {
              throw new Error('Memory provenance access is no longer valid');
            }
          } else if (!resolveScoped(session, dependency, false)) {
            throw new Error('Memory provenance access is no longer valid');
          }
        }
        assertExternalRevision(context, policyRevision);
        assertCurrentOperation(lease, session, operationRevision);
        const snapshot = clone(labels);
        session.issuedLabels.set(labelsKey(snapshot), clone(snapshot));
        return clone(snapshot);
      } finally {
        release();
      }
    },
    recordDerivedRead(lease, labels) {
      const { session, release } = beginLeaseOperation(lease);
      try {
        const operationRevision = state.rev;
        const context = { reader: session.reader, attempt: session.attempt };
        const copied = clone(labels);
        if (!copied || !Array.isArray(copied.origin) || !Array.isArray(copied.requires)) throw new Error('Invalid memory labels');
        const normalized: MemoryLabels = {
          origin: copied.origin.map((dependency) => {
            validateDependency(dependency);
            return dependency;
          }),
          requires: copied.requires.map((dependency) => {
            validateDependency(dependency);
            return dependency;
          }),
        };
        const trusted = session.issuedLabels.get(labelsKey(normalized));
        if (!trusted) throw new Error('Memory labels were not issued by this lease');
        const policyRevision = externalRevision(context);
        for (const dependency of trusted.requires) {
          if (dependency.kind === 'external') {
            if (session.parentToken || !externalAllowed(context, dependency, 'read')) {
              throw new Error('Memory provenance access is no longer valid');
            }
          } else if (!resolveScoped(session, dependency, false)) {
            throw new Error('Memory provenance access is no longer valid');
          }
        }
        assertExternalRevision(context, policyRevision);
        assertCurrentOperation(lease, session, operationRevision);
        session.derivedLabels = {
          origin: uniqueRefs([...session.derivedLabels.origin, ...trusted.origin]),
          requires: uniqueRefs([...session.derivedLabels.requires, ...trusted.requires]),
        };
      } finally {
        release();
      }
    },
    retire(lease) {
      const token = lease && typeof lease.token === 'string' ? lease.token : '';
      if (!token || !leases.has(token)) return;
      const remove = new Set([token]);
      let changed = true;
      while (changed) {
        changed = false;
        for (const [candidate, session] of leases) {
          if (session.parentToken && remove.has(session.parentToken) && !remove.has(candidate)) {
            remove.add(candidate);
            changed = true;
          }
        }
      }
      for (const candidate of remove) leases.delete(candidate);
    },
    appendOwn(lease, ordinal, text, provenance) {
      const { session, release } = beginLeaseOperation(lease);
      try {
        const operationRevision = state.rev;
        const externalContext = { reader: session.reader, attempt: session.attempt };
        if (!Number.isSafeInteger(ordinal) || ordinal < 0 || typeof text !== 'string' || !text.trim() || text.length > MAX_TEXT)
          throw new Error('Invalid lesson');
        const textSnapshot = text;
        const explicitRequires = provenance?.requires?.map((dependency) => {
          validateRef(dependency);
          return clone(dependency);
        });
        const existing = state.entries.find(
          (entry) => entry.ref.source === session.reader && entry.attempt === session.attempt && entry.ordinal === ordinal,
        );
        if (existing) {
          if (existing.text !== textSnapshot) throw new Error('Lesson ordinal already has different content');
          return clone(existing.ref);
        }
        const policyRevision = externalRevision(externalContext);
        const lineage = collectProvenance(session, explicitRequires);
        for (const item of session.exposed.values()) {
          if (!resolveScoped(session, item.ref, true)) {
            throw new Error('Memory source access is no longer valid');
          }
        }
        for (const ref of lineage.requires) {
          const readable =
            ref.kind === 'external'
              ? !session.parentToken && externalAllowed(externalContext, ref, 'read')
              : !!resolveScoped(session, ref, false);
          if (!readable) {
            throw new Error('Memory provenance access is no longer valid');
          }
        }
        assertExternalRevision(externalContext, policyRevision);
        assertCurrentOperation(lease, session, operationRevision);
        const id = `lesson:${session.attempt}:${ordinal}`;
        if (!validId(id)) throw new Error('Attempt id is too long for a lesson ref');
        const ref: MemoryRef = { source: session.reader, kind: 'entry', id, version: 1, hash: digest(textSnapshot) };
        transact(operationRevision, (next) => {
          next.entries.push({
            ref,
            text: textSnapshot,
            origin: lineage.origin,
            requires: lineage.requires.filter((required) => required.kind === 'external' || required.source !== session.reader),
            attempt: session.attempt,
            ordinal,
          });
        });
        return clone(ref);
      } finally {
        release();
      }
    },
    propose(lease, target, text) {
      const { session, release } = beginLeaseOperation(lease);
      try {
        if (session.window) throw new Error('Proposals are unavailable from scoped memory leases');
        const operationRevision = state.rev;
        const externalContext = { reader: session.reader, attempt: session.attempt };
        validateRef(target);
        const targetSnapshot = clone(target);
        const recipient = targetSnapshot.source;
        if (targetSnapshot.kind !== 'entry' || recipient === session.reader) throw new Error('Proposal must target another source');
        if (typeof text !== 'string' || !text.trim() || text.length > MAX_TEXT) throw new Error('Invalid proposed text');
        const textSnapshot = text;
        const policyRevision = externalRevision(externalContext);
        const transcriptCache = new Map<string, MemoryItem[]>();
        if (
          !session.exposed.has(refKey(targetSnapshot)) ||
          !resolveReadable(session.reader, session.attempt, targetSnapshot, new Set(), transcriptCache)
        )
          throw new Error('Proposal target is not currently readable');
        const lineage = collectProvenance(session, [targetSnapshot]);
        if (!resolveReadable(session.reader, session.attempt, targetSnapshot, new Set(), transcriptCache))
          throw new Error('Proposal target access is no longer valid');
        for (const ref of lineage.requires) {
          if (!resolveDependencyReadable({ reader: session.reader, attempt: session.attempt }, ref, new Set(), transcriptCache)) {
            throw new Error('Proposal author access is no longer valid');
          }
          if (ref.kind === 'external' && !externalAllowed(externalContext, ref, 'publish', recipient)) {
            throw new Error('External data is not allowed to be published to this source');
          }
        }
        assertExternalRevision(externalContext, policyRevision);
        assertCurrentOperation(lease, session, operationRevision);
        const id = randomBytes(18).toString('hex');
        transact(operationRevision, (next) => {
          next.proposals.push({
            id,
            author: session.reader,
            authorAttempt: session.attempt,
            target: targetSnapshot,
            text: textSnapshot,
            origin: lineage.origin,
            requires: lineage.requires,
            status: 'pending',
          });
        });
        return id;
      } finally {
        release();
      }
    },
    decideProposal(lease, id, accept) {
      const { session, release } = beginLeaseOperation(lease);
      try {
        if (session.window) throw new Error('Proposal decisions are unavailable from scoped memory leases');
        const operationRevision = state.rev;
        if (!validId(id) || typeof accept !== 'boolean') throw new Error('Invalid proposal decision');
        const proposal = state.proposals.find((candidate) => candidate.id === id);
        if (!proposal || proposal.status !== 'pending') throw new Error('Proposal is not pending');
        if (session.reader !== proposal.target.source) throw new Error('Only the target source owner may decide a proposal');
        const current = latest(proposal.target.source, proposal.target.id);
        if (!current || !same(current.ref, proposal.target)) {
          transact(state.rev, (next) => {
            const candidate = next.proposals.find((row) => row.id === id)!;
            candidate.status = 'stale';
          });
          throw new Error('Proposal target version is stale');
        }
        if (accept) {
          const authorTranscriptCache = new Map<string, MemoryItem[]>();
          if (
            !proposal.authorAttempt &&
            proposal.requires.some(
              (ref) => ref.kind === 'external' || closureHasExternal(proposal.author, ref, new Set(), authorTranscriptCache),
            )
          ) {
            throw new Error('Proposal author context is unavailable for external provenance');
          }
          const authorContext = { reader: proposal.author, attempt: proposal.authorAttempt ?? session.attempt };
          const authorPolicyRevision = externalRevision(authorContext);
          const ownerContext = { reader: session.reader, attempt: session.attempt };
          const ownerPolicyRevision = externalRevision(ownerContext);
          const transcriptCache = new Map<string, MemoryItem[]>();
          for (const ref of current.requires) {
            if (!resolveDependencyReadable(ownerContext, ref, new Set(), transcriptCache)) {
              throw new Error('Proposal target dependency is no longer readable by its owner');
            }
          }
          for (const ref of proposal.requires) {
            if (
              !resolveDependencyReadable(
                { reader: proposal.author, attempt: proposal.authorAttempt ?? session.attempt },
                ref,
                new Set(),
                transcriptCache,
              )
            ) {
              throw new Error('Proposal author access is no longer valid');
            }
            if (
              ref.kind === 'external' &&
              !externalAllowed({ reader: proposal.author, attempt: proposal.authorAttempt! }, ref, 'publish', proposal.target.source)
            )
              throw new Error('External data is no longer allowed to be published to this source');
          }
          const targetAfterCallback = latest(proposal.target.source, proposal.target.id);
          if (!targetAfterCallback || !same(targetAfterCallback.ref, proposal.target)) {
            throw new Error('Proposal target version changed during callback');
          }
          for (const ref of proposal.requires) {
            if (
              !resolveDependencyReadable(
                { reader: proposal.author, attempt: proposal.authorAttempt ?? session.attempt },
                ref,
                new Set(),
                transcriptCache,
              )
            ) {
              throw new Error('Proposal author access changed during callback');
            }
            if (
              ref.kind === 'external' &&
              !externalAllowed({ reader: proposal.author, attempt: proposal.authorAttempt! }, ref, 'publish', proposal.target.source)
            )
              throw new Error('External publish policy changed during callback');
          }
          assertExternalRevision(authorContext, authorPolicyRevision);
          assertExternalRevision(ownerContext, ownerPolicyRevision);
        }
        assertCurrentOperation(lease, session, operationRevision);
        transact(operationRevision, (next) => {
          const candidate = next.proposals.find((row) => row.id === id)!;
          if (candidate.status !== 'pending' || !same(candidate.target, proposal.target)) {
            throw new Error('Proposal changed before decision commit');
          }
          const targetVersions = next.entries.filter(
            (entry) => entry.ref.source === proposal.target.source && entry.ref.id === proposal.target.id,
          );
          const targetCurrent = targetVersions.sort((a, b) => b.ref.version - a.ref.version)[0];
          if (!targetCurrent || !same(targetCurrent.ref, proposal.target)) throw new Error('Proposal target version changed before commit');
          candidate.status = accept ? 'accepted' : 'rejected';
          if (accept) {
            const ref: MemoryRef = { ...current.ref, version: current.ref.version + 1, hash: digest(proposal.text) };
            next.entries.push({
              ref,
              text: proposal.text,
              origin: uniqueRefs([...current.origin, ...proposal.origin, current.ref]),
              requires: uniqueRefs([
                ...current.requires.filter((required) => required.kind === 'external' || required.source !== session.reader),
                ...proposal.requires.filter((required) => required.kind === 'external' || required.source !== session.reader),
              ]),
              attempt: session.attempt,
              ordinal:
                next.entries
                  .filter((entry) => entry.ref.source === session.reader && entry.attempt === session.attempt)
                  .reduce((max, entry) => Math.max(max, entry.ordinal), -1) + 1,
            });
          }
        });
      } finally {
        release();
      }
    },
    recordRead(lease, ref, requires = []) {
      const { session, release } = beginLeaseOperation(lease);
      try {
        if (session.window) throw new Error('External reads are unavailable from scoped memory leases');
        const operationRevision = state.rev;
        const externalContext = { reader: session.reader, attempt: session.attempt };
        validateExternalRef(ref);
        if (!Array.isArray(requires) || requires.length > 10_000) throw new Error('Invalid external provenance');
        const externalRef = clone(ref);
        const declared = requires.map((dependency) => {
          validateDependency(dependency);
          return clone(dependency);
        });
        const context = { reader: session.reader, attempt: session.attempt };
        const policyRevision = externalRevision(externalContext);
        if (!externalAllowed(context, externalRef, 'read')) throw new Error('External source access is denied');

        const pendingItems = new Map<string, MemoryItem>();
        const pendingExternal = new Map<string, ExternalRef>();
        const transcriptCache = new Map<string, MemoryItem[]>();
        const visit = (dependency: MemoryDependency, seen: Set<string>): void => {
          const key = dependencyKey(dependency);
          if (seen.has(key) || seen.size >= 256) throw new Error('Invalid or cyclic external provenance closure');
          if (!resolveDependencyReadable(context, dependency, new Set(), transcriptCache)) {
            throw new Error('External provenance dependency is not currently readable');
          }
          if (dependency.kind === 'external') {
            pendingExternal.set(externalKey(dependency), clone(dependency));
            return;
          }
          const item =
            dependency.kind === 'entry'
              ? entryFor(dependency)
              : transcriptFor(session.reader, dependency.source, transcriptCache, false, [dependency.id]).find((candidate) =>
                  same(candidate.ref, dependency),
                );
          if (!item) throw new Error('External provenance dependency is unavailable');
          const itemKey = refKey(dependency);
          const prior = session.provenance.get(itemKey) ?? pendingItems.get(itemKey);
          if (prior && !sameItemSnapshot(prior, item)) throw new Error('STALE_PROVENANCE: metadata changed for an exact ref');
          const snapshot = prior ?? clone(item);
          pendingItems.set(itemKey, snapshot);
          const nextSeen = new Set(seen);
          nextSeen.add(key);
          for (const required of snapshot.requires) visit(required, nextSeen);
        };
        for (const dependency of declared) visit(dependency, new Set([externalKey(externalRef)]));

        const extKey = externalKey(externalRef);
        const priorRequirements = session.externalRequirements.get(extKey);
        if (priorRequirements && !sameRefSet(priorRequirements, declared)) {
          throw new Error('STALE_PROVENANCE: metadata changed for an exact external ref');
        }
        assertExternalRevision(externalContext, policyRevision);
        assertCurrentOperation(lease, session, operationRevision);
        // All policy and dependency callbacks have completed. The following in-memory commit is synchronous.
        session.externalProvenance.set(extKey, clone(externalRef));
        session.externalExposed.set(extKey, clone(externalRef));
        session.externalRequirements.set(extKey, clone(priorRequirements ?? declared));
        for (const [key, item] of pendingItems) session.provenance.set(key, clone(item));
        for (const [key, dependency] of pendingExternal) session.externalProvenance.set(key, clone(dependency));
        for (const dependency of declared) {
          if (dependency.kind === 'external') session.externalProvenance.set(externalKey(dependency), clone(dependency));
        }
      } finally {
        release();
      }
    },
    close() {
      if (closed) return;
      closed = true;
      leases.clear();
      try {
        writerLock.close();
      } finally {
        writers.delete(writerKey);
      }
    },
  };
}

function uniqueRefs(refs: MemoryDependency[]): MemoryDependency[] {
  const result = new Map<string, MemoryDependency>();
  for (const ref of refs) result.set(dependencyKey(ref), ref);
  return [...result.values()];
}
