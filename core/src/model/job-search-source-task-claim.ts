import type { JobSourceRef, JobSourceTaskRef } from './job-search-source-workspace.js';

export type JobSourceTaskKey = Readonly<{ source: JobSourceRef; requestKey: string }>;
export type JobSourceTaskClaimRequest = JobSourceTaskKey & Readonly<{ assignedRunId: string; requestHash: string }>;
export type JobSourceTaskClaimRead =
  | Readonly<{ state: 'unassigned'; requestHash: string }>
  | Readonly<{ state: 'assigned'; task: JobSourceTaskRef; requestHash: string }>
  | Readonly<{ state: 'unknown' | 'unavailable'; reason: string }>;
export type JobSourceTaskClaimResult =
  | Readonly<{ state: 'claimed' | 'held'; task: JobSourceTaskRef; requestHash: string }>
  | Readonly<{ state: 'unknown' | 'unavailable'; reason: string }>;
