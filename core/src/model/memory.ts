export interface MemoryRef {
  source: string;
  kind: 'entry' | 'message';
  id: string;
  version: number;
  hash: string;
}

/** Opaque identity for one version of a result returned by a trusted external adapter. */
export interface ExternalRef {
  kind: 'external';
  source: string;
  account: string;
  resource: string;
  version: string;
  hash: string;
}

export type MemoryDependency = MemoryRef | ExternalRef;

export interface ExternalAccessContext {
  reader: string;
  attempt: string;
}

export interface ExternalPolicy {
  /** Opaque policy/account generation, stable for one authorization state. */
  revision(context: ExternalAccessContext): string;
  /** Synchronous and current. Missing/throwing policy decisions fail closed. */
  allowed(context: ExternalAccessContext, ref: ExternalRef, purpose: 'read' | 'publish', recipient?: string): boolean;
}

export type MemoryGrant = { mode: 'deny' | 'saved' | 'transcript' } | { mode: 'selected'; refs: MemoryRef[] };

export interface MemoryItem {
  ref: MemoryRef;
  text: string;
  /** Audit lineage; this does not itself grant read access. */
  origin: MemoryDependency[];
  /** Every reference here must remain readable for this item to be disclosed. */
  requires: MemoryDependency[];
}

export interface MemoryLease {
  token: string;
}

/** Kernel-selected sources and exact versions visible to one short-lived session. */
export interface ReadWindow {
  ownSaved: boolean;
  connected: string[];
  exact: MemoryRef[];
}

export interface MemoryLabels {
  origin: MemoryDependency[];
  requires: MemoryDependency[];
}

export type Labels = MemoryLabels;

export interface MemoryPage {
  items: MemoryItem[];
  next?: string;
}

export interface MemoryRegistry {
  readonly revision: number;
  setGrant(rev: number, reader: string, source: string, grant: MemoryGrant | null): number;
  select(lease: MemoryLease, query: string, cursor?: string): MemoryPage;
  appendOwn(lease: MemoryLease, ordinal: number, text: string, provenance?: { requires?: MemoryRef[] }): MemoryRef;
  propose(lease: MemoryLease, target: MemoryRef, text: string): string;
  decideProposal(lease: MemoryLease, id: string, accept: boolean): void;
  /** Record an external result before the trusted adapter discloses its text. */
  recordRead(lease: MemoryLease, ref: ExternalRef, requires?: MemoryDependency[]): void;
  close(): void;
}

export interface MemoryTranscriptMessage {
  id: string;
  text: string;
  /** Trusted kernel annotations; unknown or absent provenance must block transcript export. */
  origin: MemoryDependency[];
  requires: MemoryDependency[];
}

export interface MemoryEntry extends MemoryItem {
  attempt: string;
  ordinal: number;
}

export type Ref = MemoryRef;
export type Grant = MemoryGrant;
export type Item = MemoryItem;
export type Lease = MemoryLease;
export type Dependency = MemoryDependency;
