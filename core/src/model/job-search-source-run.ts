import type { JobSourceRef } from './job-search-source-workspace.js';
/** Host-assigned identity in the existing authoritative profile RunFile, never StartRunInput/renderer fields. */
export interface JobSourceRunIdentity {
  version: 1;
  projectId: string;
  source: JobSourceRef;
  requestKey: string;
  requestHash: string;
  /** Existing physical membership/access snapshot at issuance, rechecked before queued or resumed effects. */
  authorityHash: string;
}
export interface JobSourceRunStart {
  id: string;
  identity: JobSourceRunIdentity;
}
