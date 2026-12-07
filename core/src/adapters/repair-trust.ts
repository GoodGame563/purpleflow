import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import type { AdapterConnectionRecord, AdapterConnectionRight, AdapterContext, AdapterSecretReference, Json } from '../model/adapters.js';
import { AdapterConnectionStore, AdapterConnectionStoreError } from './connections.js';
import { canonical } from './schema.js';

export interface RepairPin {
  revision: string;
  digest: string;
  manifestHash: string;
  runtimeHash: string;
  gitSha: string;
}
export interface RepairBounds {
  project: string;
  automationId: string;
  packageId: string;
  connectionId: string;
  destination: string;
  accountId: string;
  configHash: string;
  operationsHash: string;
  secretsHash: string;
  epochHash: string;
  verifierPolicyHash: string;
}
export interface RepairMandate {
  id: string;
  seq: number;
  root: RepairPin;
  head: RepairPin;
  bounds: RepairBounds;
}
export interface RepairRef {
  mandateId: string;
  seq: number;
  incidentId: string;
  cycle: number;
  base: RepairPin;
  candidate: RepairPin;
  evidenceId: string;
}
export interface RepairReceipt {
  id: string;
  ref: RepairRef;
  state: 'probing' | 'active' | 'rolled-back' | 'blocked';
  probeId?: string;
  probeResult?: 'passed' | 'failed';
}
export interface RepairProbeTarget {
  receiptId: string;
  probeId: string;
  connectionId: string;
  candidate: RepairPin;
  connectionEpoch: number;
  trustEpoch: number;
  rights: AdapterConnectionRight[];
  secretRefs: Record<string, AdapterSecretReference>;
}
export interface RepairProbeResult {
  receiptId: string;
  probeId: string;
  digest: string;
  connectionEpoch: number;
  result: 'passed' | 'failed';
}
export interface RepairVerifier {
  verify(mandate: RepairMandate, ref: RepairRef): Promise<void>;
  probe(receipt: RepairReceipt, target: RepairProbeTarget): Promise<RepairProbeResult>;
}
export interface RepairTrust {
  current(mandateId: string): Promise<RepairMandate | null>;
  grant(owner: AdapterContext, previewId: string): Promise<RepairMandate>;
  revoke(owner: AdapterContext, mandateId: string, seq: number): Promise<void>;
  activate(ref: RepairRef): Promise<RepairReceipt>;
  lookup(incidentId: string, cycle: number): Promise<RepairReceipt | null>;
  finish(receiptId: string, probeId: string): Promise<RepairReceipt>;
}

interface RepairState {
  version: 1;
  connectionId: string;
  mandate: RepairMandate | null;
  revoked: boolean;
  receipts: RepairReceipt[];
  pendingReceiptId?: string;
  baseBinding?: RepairBindingSnapshot;
}
interface RepairBindingSnapshot {
  project: string;
  packageId: string;
  revision: string;
  digest: string;
  manifestHash: string;
  runtimeHash: string;
  gitSha: string;
  destination: string;
  accountId: string;
  config: Json;
  configHash: string;
  operationsHash: string;
  policyEpoch: number;
  trustEpoch: number;
  trusted: boolean;
  revoked: boolean;
  rights: AdapterConnectionRight[];
  secretRefs: Record<string, AdapterSecretReference>;
}
export interface RepairTrustPorts {
  /** Authority check implemented only by the desktop owner's P8w host port. */
  authorizedOwner(ctx: AdapterContext): boolean;
  /** Converts a one-time host preview into a complete, immutable boundary. */
  resolvePreview(previewId: string, owner: AdapterContext): Promise<RepairMandate>;
  currentEpoch(bounds: RepairBounds): Promise<string>;
  /**
   * Synchronous final authority check under exclusive ownership of all epoch sources and the connection writer.
   * The host must hold one shared lock for project, vault, and connection writes through this callback and the
   * subsequent synchronous connection CAS publication. It must return null if that guarantee cannot be kept.
   */
  commitAuthority?: RepairCommitAuthority;
  verifier?: RepairVerifier;
}
export interface RepairCommitAuthority {
  epochNow(bounds: Readonly<RepairBounds>): string | null;
}

export class RepairTrustError extends Error {
  constructor(
    readonly code: 'REPAIR_UNAVAILABLE' | 'REPAIR_ACCESS' | 'REPAIR_STALE' | 'REPAIR_UNPROVEN' | 'REPAIR_CONFLICT' | 'REPAIR_NOT_FOUND',
  ) {
    super(code);
    this.name = 'RepairTrustError';
  }
}

interface RepairProfileIdentity {
  key: string;
  realPath: string;
}
interface RepairCommitSection {
  invalidated: boolean;
}
const activeRepairCommitSections = new Map<string, RepairCommitSection>();

function readRepairProfileIdentity(profilePath: string): RepairProfileIdentity {
  try {
    const resolved = path.resolve(profilePath);
    const realPath = path.resolve(fs.realpathSync.native(resolved));
    const stat = fs.statSync(realPath, { bigint: true });
    if (!stat.isDirectory() || stat.dev === 0n || stat.ino === 0n) throw new Error('unsupported profile identity');
    return { key: `${stat.dev}:${stat.ino}`, realPath };
  } catch {
    throw new RepairTrustError('REPAIR_UNPROVEN');
  }
}

function rejectReentrantRepairMutation(key: string): void {
  const active = activeRepairCommitSections.get(key);
  if (!active) return;
  active.invalidated = true;
  throw new RepairTrustError('REPAIR_UNPROVEN');
}

function invalidateRepairCommitSection(key: string): void {
  const active = activeRepairCommitSections.get(key);
  if (active) active.invalidated = true;
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const digest = (value: unknown) =>
  createHash('sha256')
    .update(canonical(value as Json), 'utf8')
    .digest('hex');
const same = (a: unknown, b: unknown) => digest(a) === digest(b);
const positiveRepairCycle = (cycle: number) => Number.isSafeInteger(cycle) && cycle >= 1;
function isJsonValue(value: unknown): boolean {
  try {
    canonical(value as Json);
    return true;
  } catch {
    return false;
  }
}

function safeState(value: unknown, connectionId: string): RepairState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new RepairTrustError('REPAIR_UNPROVEN');
  const state = value as Partial<RepairState>;
  const pinOk = (pin: unknown): pin is RepairPin => {
    if (!pin || typeof pin !== 'object' || Array.isArray(pin)) return false;
    const item = pin as Partial<RepairPin>;
    return (
      Object.keys(pin).every((key) => ['revision', 'digest', 'manifestHash', 'runtimeHash', 'gitSha'].includes(key)) &&
      ['revision', 'digest', 'manifestHash', 'runtimeHash', 'gitSha'].every((key) => typeof item[key as keyof RepairPin] === 'string')
    );
  };
  const boundsOk = (bounds: unknown): bounds is RepairBounds => {
    if (!bounds || typeof bounds !== 'object' || Array.isArray(bounds)) return false;
    const item = bounds as Partial<RepairBounds>;
    return (
      Object.keys(bounds).every((key) =>
        [
          'project',
          'automationId',
          'packageId',
          'connectionId',
          'destination',
          'accountId',
          'configHash',
          'operationsHash',
          'secretsHash',
          'epochHash',
          'verifierPolicyHash',
        ].includes(key),
      ) &&
      [
        'project',
        'automationId',
        'packageId',
        'connectionId',
        'destination',
        'accountId',
        'configHash',
        'operationsHash',
        'secretsHash',
        'epochHash',
        'verifierPolicyHash',
      ].every((key) => typeof item[key as keyof RepairBounds] === 'string') &&
      item.connectionId === connectionId
    );
  };
  const mandateOk = (mandate: unknown): mandate is RepairMandate => {
    if (!mandate || typeof mandate !== 'object' || Array.isArray(mandate)) return false;
    const item = mandate as Partial<RepairMandate>;
    return (
      Object.keys(mandate).every((key) => ['id', 'seq', 'root', 'head', 'bounds'].includes(key)) &&
      typeof item.id === 'string' &&
      Number.isSafeInteger(item.seq) &&
      (item.seq ?? 0) > 0 &&
      pinOk(item.root) &&
      pinOk(item.head) &&
      boundsOk(item.bounds)
    );
  };
  if (
    Object.keys(value).some(
      (key) => !['version', 'connectionId', 'mandate', 'revoked', 'receipts', 'pendingReceiptId', 'baseBinding'].includes(key),
    ) ||
    state.version !== 1 ||
    state.connectionId !== connectionId ||
    typeof state.revoked !== 'boolean' ||
    !Array.isArray(state.receipts) ||
    !(state.mandate === null || mandateOk(state.mandate)) ||
    (state.pendingReceiptId !== undefined && typeof state.pendingReceiptId !== 'string') ||
    (state.baseBinding !== undefined && !isJsonValue(state.baseBinding))
  )
    throw new RepairTrustError('REPAIR_UNPROVEN');
  const receiptIds = new Set<string>();
  const incidentCycles = new Set<string>();
  for (const receipt of state.receipts) {
    if (
      !receipt ||
      typeof receipt.id !== 'string' ||
      receiptIds.has(receipt.id) ||
      !receipt.ref ||
      typeof receipt.ref.mandateId !== 'string' ||
      typeof receipt.ref.incidentId !== 'string' ||
      typeof receipt.ref.evidenceId !== 'string' ||
      !positiveRepairCycle(receipt.ref.cycle) ||
      !['probing', 'active', 'rolled-back', 'blocked'].includes(receipt.state) ||
      !pinOk(receipt.ref.base) ||
      !pinOk(receipt.ref.candidate)
    )
      throw new RepairTrustError('REPAIR_UNPROVEN');
    receiptIds.add(receipt.id);
    const key = `${receipt.ref.incidentId}\0${receipt.ref.cycle}`;
    if (incidentCycles.has(key)) throw new RepairTrustError('REPAIR_UNPROVEN');
    incidentCycles.add(key);
  }
  if (
    state.pendingReceiptId !== undefined &&
    (!state.mandate ||
      !state.baseBinding ||
      !state.receipts.some(
        (receipt) => receipt.id === state.pendingReceiptId && receipt.state === 'probing' && receipt.ref.mandateId === state.mandate!.id,
      ))
  )
    throw new RepairTrustError('REPAIR_UNPROVEN');
  if (state.pendingReceiptId === undefined && state.receipts.some((receipt) => receipt.state === 'probing'))
    throw new RepairTrustError('REPAIR_UNPROVEN');
  return value as RepairState;
}

/** P8w repair port. Without a trusted verifier and owner authority the port stays closed. */
export class FileRepairTrust implements RepairTrust {
  private readonly connections: AdapterConnectionStore;
  private readonly profilePath: string;
  private boundProfileIdentity?: RepairProfileIdentity;

  constructor(
    profileDir: string,
    private readonly ports: RepairTrustPorts,
  ) {
    this.profilePath = path.resolve(profileDir);
    this.connections = new AdapterConnectionStore(profileDir);
  }

  private profileIdentity(): RepairProfileIdentity {
    const current = readRepairProfileIdentity(this.profilePath);
    if (this.boundProfileIdentity) {
      if (current.key !== this.boundProfileIdentity.key || current.realPath !== this.boundProfileIdentity.realPath)
        throw new RepairTrustError('REPAIR_UNPROVEN');
      return this.boundProfileIdentity;
    }
    this.boundProfileIdentity = current;
    return current;
  }

  private read(connectionId: string): RepairState | null {
    try {
      const connection = this.connections.read(connectionId);
      if (connection.repair === undefined) return null;
      return safeState(connection.repair, connectionId);
    } catch (error) {
      if (error instanceof AdapterConnectionStoreError && error.code === 'CONNECTION_NOT_FOUND') return null;
      if (error instanceof RepairTrustError) throw error;
      throw new RepairTrustError('REPAIR_UNPROVEN');
    }
  }

  private write(
    connectionId: string,
    state: RepairState,
    expectedEpoch: number,
    updateConnection?: (record: AdapterConnectionRecord) => void,
  ): void {
    try {
      this.connections.update(connectionId, expectedEpoch, (record) => {
        updateConnection?.(record);
        record.repair = structuredClone(state) as unknown as Json;
      });
    } catch (error) {
      if (error instanceof AdapterConnectionStoreError && error.code === 'CONNECTION_STALE') throw new RepairTrustError('REPAIR_STALE');
      throw new RepairTrustError('REPAIR_UNPROVEN');
    }
  }

  private assertMutationEntry(): void {
    rejectReentrantRepairMutation(this.profileIdentity().key);
  }

  private getCommitAuthority(): { authority: object; epochNow: RepairCommitAuthority['epochNow'] } {
    try {
      const authority: unknown = this.ports.commitAuthority;
      if (!authority || typeof authority !== 'object') throw new Error('missing authority');
      const epochNow: unknown = (authority as { epochNow?: unknown }).epochNow;
      if (typeof epochNow !== 'function') throw new Error('missing epoch reader');
      return { authority, epochNow: epochNow as RepairCommitAuthority['epochNow'] };
    } catch {
      throw new RepairTrustError('REPAIR_UNPROVEN');
    }
  }

  private commitWrite(
    connectionId: string,
    bounds: RepairBounds,
    expectedEpoch: number,
    expectedState: RepairState | null,
    nextState: RepairState,
    validate: (connection: AdapterConnectionRecord, state: RepairState | null) => void,
    updateConnection?: (record: AdapterConnectionRecord) => void,
  ): void {
    const identity = this.profileIdentity();
    rejectReentrantRepairMutation(identity.key);
    const section: RepairCommitSection = { invalidated: false };
    activeRepairCommitSections.set(identity.key, section);
    try {
      if (this.profileIdentity().key !== identity.key) throw new RepairTrustError('REPAIR_UNPROVEN');
      const { authority, epochNow } = this.getCommitAuthority();
      let actualEpoch: unknown;
      try {
        actualEpoch = epochNow.call(authority, Object.freeze(structuredClone(bounds)));
      } catch {
        throw new RepairTrustError('REPAIR_UNPROVEN');
      }
      if (activeRepairCommitSections.get(identity.key) !== section || section.invalidated) throw new RepairTrustError('REPAIR_UNPROVEN');
      if (typeof actualEpoch !== 'string' || actualEpoch.length === 0) throw new RepairTrustError('REPAIR_UNPROVEN');
      if (actualEpoch !== bounds.epochHash) throw new RepairTrustError('REPAIR_STALE');

      const connection = this.connections.read(connectionId);
      const currentState = connection.repair === undefined ? null : safeState(connection.repair, connectionId);
      if (connection.epoch !== expectedEpoch || !same(currentState, expectedState)) throw new RepairTrustError('REPAIR_STALE');
      validate(connection, currentState);
      if (activeRepairCommitSections.get(identity.key) !== section || section.invalidated || this.profileIdentity().key !== identity.key)
        throw new RepairTrustError('REPAIR_UNPROVEN');
      this.write(connectionId, nextState, expectedEpoch, updateConnection);
    } finally {
      if (activeRepairCommitSections.get(identity.key) === section) activeRepairCommitSections.delete(identity.key);
    }
  }

  private snapshot(connection: AdapterConnectionRecord): RepairBindingSnapshot {
    return {
      project: connection.project,
      packageId: connection.packageId,
      revision: connection.revision,
      digest: connection.digest,
      manifestHash: connection.manifestHash,
      runtimeHash: connection.runtimeHash,
      gitSha: connection.gitSha,
      destination: connection.destination,
      accountId: connection.accountId,
      config: structuredClone(connection.config),
      configHash: connection.configHash,
      operationsHash: connection.operationsHash,
      policyEpoch: connection.policyEpoch,
      trustEpoch: connection.trustEpoch,
      trusted: connection.trusted,
      revoked: connection.revoked,
      rights: structuredClone(connection.rights),
      secretRefs: structuredClone(connection.secretRefs),
    };
  }

  private restore(connection: AdapterConnectionRecord, base: RepairBindingSnapshot): void {
    connection.project = base.project;
    connection.packageId = base.packageId;
    connection.revision = base.revision;
    connection.digest = base.digest;
    connection.manifestHash = base.manifestHash;
    connection.runtimeHash = base.runtimeHash;
    connection.gitSha = base.gitSha;
    connection.destination = base.destination;
    connection.accountId = base.accountId;
    connection.config = structuredClone(base.config);
    connection.configHash = base.configHash;
    connection.operationsHash = base.operationsHash;
    connection.policyEpoch = base.policyEpoch;
    connection.trustEpoch = base.trustEpoch;
    connection.trusted = base.trusted;
    connection.revoked = base.revoked;
    connection.rights = structuredClone(base.rights);
    connection.secretRefs = structuredClone(base.secretRefs);
  }

  private assertBounds(connection: AdapterConnectionRecord, mandate: RepairMandate, probing?: RepairReceipt): void {
    const bounds = mandate.bounds;
    const pin = probing?.state === 'probing' ? probing.ref.candidate : mandate.head;
    if (
      connection.connectionId !== bounds.connectionId ||
      connection.project !== bounds.project ||
      connection.packageId !== bounds.packageId ||
      connection.destination !== bounds.destination ||
      connection.accountId !== bounds.accountId ||
      connection.configHash !== bounds.configHash ||
      connection.operationsHash !== bounds.operationsHash ||
      digest(connection.secretRefs) !== bounds.secretsHash ||
      connection.revision !== pin.revision ||
      connection.digest !== pin.digest ||
      connection.manifestHash !== pin.manifestHash ||
      connection.runtimeHash !== pin.runtimeHash ||
      connection.gitSha !== pin.gitSha ||
      connection.rights.some((right) => right.revision !== pin.revision) ||
      !connection.trusted ||
      connection.revoked
    )
      throw new RepairTrustError('REPAIR_UNPROVEN');
  }

  async current(mandateId: string): Promise<RepairMandate | null> {
    const connectionIds = this.scanConnectionIds();
    for (const id of connectionIds) {
      const state = this.read(id);
      if (state?.mandate?.id !== mandateId || state.revoked) continue;
      const connection = this.connections.read(id);
      if ((await this.ports.currentEpoch(state.mandate.bounds)) !== state.mandate.bounds.epochHash) return null;
      const pending = state.pendingReceiptId ? state.receipts.find((receipt) => receipt.id === state.pendingReceiptId) : undefined;
      this.assertBounds(connection, state.mandate, pending);
      const current = this.read(id);
      if (current?.mandate?.id !== mandateId || current.revoked || !same(current.mandate, state.mandate)) return null;
      return structuredClone(current.mandate);
    }
    return null;
  }

  private scanConnectionIds(): string[] {
    try {
      return this.connections.list().map((connection) => connection.connectionId);
    } catch {
      throw new RepairTrustError('REPAIR_UNPROVEN');
    }
  }

  async grant(owner: AdapterContext, previewId: string): Promise<RepairMandate> {
    this.assertMutationEntry();
    if (!this.ports.authorizedOwner(owner)) throw new RepairTrustError('REPAIR_ACCESS');
    this.getCommitAuthority();
    if (!this.ports.verifier || !previewId) throw new RepairTrustError('REPAIR_UNAVAILABLE');
    const mandate = await this.ports.resolvePreview(previewId, owner);
    if (
      !mandate ||
      !uuid.test(mandate.bounds.connectionId) ||
      mandate.bounds.project !== owner.project ||
      !Number.isSafeInteger(mandate.seq) ||
      mandate.seq < 1 ||
      !same(mandate.root, mandate.head)
    )
      throw new RepairTrustError('REPAIR_UNPROVEN');
    const initialConnection = this.connections.read(mandate.bounds.connectionId);
    this.assertBounds(initialConnection, mandate);
    const existing = this.read(mandate.bounds.connectionId);
    if (existing?.mandate && !existing.revoked) {
      if (same(existing.mandate, mandate)) return structuredClone(existing.mandate);
      throw new RepairTrustError('REPAIR_CONFLICT');
    }
    if (existing?.mandate?.id === mandate.id) throw new RepairTrustError('REPAIR_CONFLICT');
    if ((await this.ports.currentEpoch(mandate.bounds)) !== mandate.bounds.epochHash) throw new RepairTrustError('REPAIR_STALE');
    const freshConnection = this.connections.read(mandate.bounds.connectionId);
    if (freshConnection.epoch !== initialConnection.epoch) throw new RepairTrustError('REPAIR_STALE');
    const latest = this.read(mandate.bounds.connectionId);
    if (latest?.mandate && !latest.revoked) {
      if (same(latest.mandate, mandate)) return structuredClone(latest.mandate);
      throw new RepairTrustError('REPAIR_CONFLICT');
    }
    const state: RepairState = {
      version: 1,
      connectionId: mandate.bounds.connectionId,
      mandate: structuredClone(mandate),
      revoked: false,
      receipts: latest?.receipts ?? existing?.receipts ?? [],
    };
    this.commitWrite(mandate.bounds.connectionId, mandate.bounds, freshConnection.epoch, latest, state, (connection, currentState) => {
      this.assertBounds(connection, mandate);
      if (currentState?.mandate && !currentState.revoked) throw new RepairTrustError('REPAIR_CONFLICT');
    });
    return structuredClone(mandate);
  }

  async revoke(owner: AdapterContext, mandateId: string, seq: number): Promise<void> {
    invalidateRepairCommitSection(this.profileIdentity().key);
    if (!this.ports.authorizedOwner(owner)) throw new RepairTrustError('REPAIR_ACCESS');
    const id = this.scanConnectionIds().find((connectionId) => this.read(connectionId)?.mandate?.id === mandateId);
    if (!id) throw new RepairTrustError('REPAIR_NOT_FOUND');
    const state = this.read(id)!;
    const connection = this.connections.read(id);
    if (!state.mandate || state.mandate.seq !== seq || state.mandate.bounds.project !== owner.project)
      throw new RepairTrustError('REPAIR_STALE');
    state.revoked = true;
    state.mandate.seq++;
    if (state.pendingReceiptId) {
      const receipt = state.receipts.find((item) => item.id === state.pendingReceiptId);
      if (receipt) receipt.state = 'blocked';
      delete state.pendingReceiptId;
    }
    this.write(id, state, connection.epoch, (current) => {
      current.revoked = true;
      current.trusted = false;
      current.trustEpoch++;
    });
  }

  async activate(submitted: RepairRef): Promise<RepairReceipt> {
    this.assertMutationEntry();
    const ref = structuredClone(submitted);
    this.getCommitAuthority();
    if (!this.ports.verifier) throw new RepairTrustError('REPAIR_UNAVAILABLE');
    const id = this.scanConnectionIds().find((connectionId) => this.read(connectionId)?.mandate?.id === ref.mandateId);
    if (!id) throw new RepairTrustError('REPAIR_NOT_FOUND');
    const initial = this.read(id)!;
    const initialConnection = this.connections.read(id);
    const mandate = initial.mandate;
    if (!mandate || initial.revoked) throw new RepairTrustError('REPAIR_STALE');
    const duplicate = initial.receipts.find((receipt) => receipt.ref.incidentId === ref.incidentId && receipt.ref.cycle === ref.cycle);
    if (duplicate) {
      if (same(duplicate.ref, ref)) return structuredClone(duplicate);
      throw new RepairTrustError('REPAIR_CONFLICT');
    }
    if (initial.pendingReceiptId || ref.seq !== mandate.seq || !same(ref.base, mandate.head) || !positiveRepairCycle(ref.cycle))
      throw new RepairTrustError('REPAIR_STALE');
    this.assertBounds(initialConnection, mandate);
    await this.ports.verifier.verify(structuredClone(mandate), structuredClone(ref));
    if ((await this.ports.currentEpoch(mandate.bounds)) !== mandate.bounds.epochHash) throw new RepairTrustError('REPAIR_STALE');
    const latest = this.read(id)!;
    const latestConnection = this.connections.read(id);
    if (
      !latest.mandate ||
      latest.revoked ||
      latest.pendingReceiptId ||
      latest.mandate.seq !== ref.seq ||
      !same(latest.mandate, mandate) ||
      !same(latest.mandate.head, ref.base) ||
      latestConnection.epoch !== initialConnection.epoch
    )
      throw new RepairTrustError('REPAIR_STALE');
    const expectedState = structuredClone(latest);
    const nextState = structuredClone(latest);
    const receipt: RepairReceipt = { id: randomUUID(), ref: structuredClone(ref), state: 'probing' };
    nextState.receipts.push(receipt);
    nextState.pendingReceiptId = receipt.id;
    nextState.baseBinding = this.snapshot(latestConnection);
    this.commitWrite(
      id,
      mandate.bounds,
      latestConnection.epoch,
      expectedState,
      nextState,
      (connection, currentState) => {
        if (
          !currentState?.mandate ||
          currentState.revoked ||
          currentState.pendingReceiptId ||
          currentState.mandate.seq !== ref.seq ||
          !same(currentState.mandate, mandate) ||
          !same(currentState.mandate.head, ref.base)
        )
          throw new RepairTrustError('REPAIR_STALE');
        this.assertBounds(connection, currentState.mandate);
      },
      (candidate) => {
        candidate.revision = ref.candidate.revision;
        candidate.digest = ref.candidate.digest;
        candidate.manifestHash = ref.candidate.manifestHash;
        candidate.runtimeHash = ref.candidate.runtimeHash;
        candidate.gitSha = ref.candidate.gitSha;
        candidate.rights = candidate.rights.map((right) => ({ ...right, revision: ref.candidate.revision }));
      },
    );
    return structuredClone(receipt);
  }

  async lookup(incidentId: string, cycle: number): Promise<RepairReceipt | null> {
    for (const id of this.scanConnectionIds()) {
      const receipt = this.read(id)?.receipts.find((item) => item.ref.incidentId === incidentId && item.ref.cycle === cycle);
      if (receipt) return structuredClone(receipt);
    }
    return null;
  }

  private blockProbe(id: string, receiptId: string): RepairReceipt {
    for (let attempt = 0; attempt < 4; attempt++) {
      const state = this.read(id);
      const connection = this.connections.read(id);
      const receipt = state?.receipts.find((item) => item.id === receiptId);
      if (!state || !receipt) throw new RepairTrustError('REPAIR_NOT_FOUND');
      if (receipt.state !== 'probing') return structuredClone(receipt);
      receipt.state = 'blocked';
      if (state.pendingReceiptId === receiptId) delete state.pendingReceiptId;
      if (state.mandate) state.mandate.seq++;
      const ref = receipt.ref;
      const stillCandidate =
        connection.revision === ref.candidate.revision &&
        connection.digest === ref.candidate.digest &&
        connection.manifestHash === ref.candidate.manifestHash &&
        connection.runtimeHash === ref.candidate.runtimeHash &&
        connection.gitSha === ref.candidate.gitSha;
      try {
        this.write(
          id,
          state,
          connection.epoch,
          stillCandidate
            ? (current) => {
                current.trusted = false;
                current.trustEpoch++;
                current.policyEpoch++;
              }
            : undefined,
        );
        return structuredClone(receipt);
      } catch (error) {
        if (error instanceof RepairTrustError && error.code === 'REPAIR_STALE') continue;
        throw error;
      }
    }
    throw new RepairTrustError('REPAIR_CONFLICT');
  }

  async finish(receiptId: string, probeId: string): Promise<RepairReceipt> {
    this.assertMutationEntry();
    const id = this.scanConnectionIds().find((connectionId) =>
      this.read(connectionId)?.receipts.some((receipt) => receipt.id === receiptId),
    );
    if (!id) throw new RepairTrustError('REPAIR_NOT_FOUND');
    const initial = this.read(id)!;
    const initialConnection = this.connections.read(id);
    const receipt = initial.receipts.find((item) => item.id === receiptId)!;
    if (receipt.state === 'active' || receipt.state === 'rolled-back' || receipt.state === 'blocked') return structuredClone(receipt);
    try {
      this.getCommitAuthority();
    } catch (error) {
      this.blockProbe(id, receiptId);
      throw error;
    }
    if (!this.ports.verifier) {
      this.blockProbe(id, receiptId);
      throw new RepairTrustError('REPAIR_UNAVAILABLE');
    }
    if (!initial.mandate || initial.revoked || receipt.state !== 'probing' || initial.pendingReceiptId !== receiptId)
      throw new RepairTrustError('REPAIR_STALE');
    this.assertBounds(initialConnection, initial.mandate, receipt);
    const epoch = initial.mandate.bounds.epochHash;
    const target: RepairProbeTarget = {
      receiptId,
      probeId,
      connectionId: id,
      candidate: structuredClone(receipt.ref.candidate),
      connectionEpoch: initialConnection.epoch,
      trustEpoch: initialConnection.trustEpoch,
      rights: structuredClone(initialConnection.rights),
      secretRefs: structuredClone(initialConnection.secretRefs),
    };
    let result: RepairProbeResult;
    try {
      result = await this.ports.verifier.probe(structuredClone(receipt), target);
    } catch {
      this.blockProbe(id, receiptId);
      throw new RepairTrustError('REPAIR_UNPROVEN');
    }
    let latest = this.read(id)!;
    let latestConnection = this.connections.read(id);
    let currentReceipt = latest.receipts.find((item) => item.id === receiptId);
    if (
      !currentReceipt ||
      currentReceipt.state !== 'probing' ||
      latest.pendingReceiptId !== receiptId ||
      latestConnection.epoch !== target.connectionEpoch ||
      latestConnection.trustEpoch !== target.trustEpoch ||
      !latest.mandate ||
      latest.revoked
    ) {
      this.blockProbe(id, receiptId);
      throw new RepairTrustError('REPAIR_STALE');
    }
    this.assertBounds(latestConnection, latest.mandate, currentReceipt);
    if (
      result.receiptId !== receiptId ||
      result.probeId !== probeId ||
      result.digest !== target.candidate.digest ||
      result.connectionEpoch !== target.connectionEpoch ||
      !['passed', 'failed'].includes(result.result)
    ) {
      this.blockProbe(id, receiptId);
      throw new RepairTrustError('REPAIR_UNPROVEN');
    }
    if ((await this.ports.currentEpoch(latest.mandate.bounds)) !== epoch) {
      this.blockProbe(id, receiptId);
      throw new RepairTrustError('REPAIR_STALE');
    }
    latest = this.read(id)!;
    latestConnection = this.connections.read(id);
    currentReceipt = latest.receipts.find((item) => item.id === receiptId);
    if (
      !currentReceipt ||
      currentReceipt.state !== 'probing' ||
      latest.pendingReceiptId !== receiptId ||
      latestConnection.epoch !== target.connectionEpoch ||
      latestConnection.trustEpoch !== target.trustEpoch ||
      !latest.mandate ||
      latest.revoked
    ) {
      this.blockProbe(id, receiptId);
      throw new RepairTrustError('REPAIR_STALE');
    }
    this.assertBounds(latestConnection, latest.mandate, currentReceipt);
    if (result.result === 'failed' && !latest.baseBinding) throw new RepairTrustError('REPAIR_UNPROVEN');
    const expectedState = structuredClone(latest);
    const nextState = structuredClone(latest);
    const nextReceipt = nextState.receipts.find((item) => item.id === receiptId)!;
    nextReceipt.probeId = probeId;
    nextReceipt.probeResult = result.result;
    nextReceipt.state = result.result === 'passed' ? 'active' : 'rolled-back';
    if (result.result === 'passed') nextState.mandate!.head = structuredClone(nextReceipt.ref.candidate);
    nextState.mandate!.seq++;
    delete nextState.pendingReceiptId;
    try {
      this.commitWrite(
        id,
        latest.mandate.bounds,
        latestConnection.epoch,
        expectedState,
        nextState,
        (connection, currentState) => {
          const current = currentState?.receipts.find((item) => item.id === receiptId);
          if (
            !currentState?.mandate ||
            currentState.revoked ||
            currentState.pendingReceiptId !== receiptId ||
            !current ||
            current.state !== 'probing' ||
            currentState.mandate.seq !== latest.mandate!.seq
          )
            throw new RepairTrustError('REPAIR_STALE');
          this.assertBounds(connection, currentState.mandate, current);
        },
        result.result === 'failed' ? (connection) => this.restore(connection, latest.baseBinding!) : undefined,
      );
    } catch (error) {
      this.blockProbe(id, receiptId);
      if (error instanceof RepairTrustError && error.code === 'REPAIR_STALE') throw new RepairTrustError('REPAIR_STALE');
      throw error;
    }
    return structuredClone(nextReceipt);
  }
}

/** Closed production default until the trusted graph verifier and owner path are integrated. */
export function unavailableRepairTrust(): RepairTrust {
  const unavailable = async (): Promise<never> => {
    throw new RepairTrustError('REPAIR_UNAVAILABLE');
  };
  return {
    current: async () => null,
    grant: unavailable,
    revoke: unavailable,
    activate: unavailable,
    lookup: async () => null,
    finish: unavailable,
  };
}
