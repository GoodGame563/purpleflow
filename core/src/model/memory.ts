export interface MemoryRef {
  source: string;
  kind: 'entry' | 'message';
  id: string;
  version: number;
  hash: string;
}

export type MemoryGrant = { mode: 'deny' | 'saved' | 'transcript' } | { mode: 'selected'; refs: MemoryRef[] };

export interface MemoryItem {
  ref: MemoryRef;
  text: string;
  /** Audit lineage; this does not itself grant read access. */
  origin: MemoryRef[];
  /** Every reference here must remain readable for this item to be disclosed. */
  requires: MemoryRef[];
}

export interface MemoryLease {
  token: string;
}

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
  close(): void;
}

export interface MemoryTranscriptMessage {
  id: string;
  text: string;
  /** Trusted kernel annotations; unknown or absent provenance must block transcript export. */
  origin: MemoryRef[];
  requires: MemoryRef[];
}

export interface MemoryEntry extends MemoryItem {
  attempt: string;
  ordinal: number;
}

export type Ref = MemoryRef;
export type Grant = MemoryGrant;
export type Item = MemoryItem;
export type Lease = MemoryLease;
