export type Pins = Readonly<Record<string, string>>;
export type Grants = Readonly<Record<string, 'read' | 'write'>>;
export interface SnapshotLease {
  executionId: string;
  repoId: string;
  path: string;
  branch: string | null;
  base: string;
}

/** Local filesystem identity captured before a lease path is exposed to a stage. */
export interface SnapshotLeaseIdentity {
  path: string;
  dev: string;
  ino: string;
}
