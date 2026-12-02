export type Pins = Readonly<Record<string, string>>;
export type Grants = Readonly<Record<string, 'read' | 'write'>>;
export interface SnapshotLease {
  executionId: string;
  repoId: string;
  path: string;
  branch: string | null;
  base: string;
}
