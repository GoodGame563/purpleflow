import type { JobSourceOperation, JobSourceRef } from './job-search-source-workspace.js';

export interface JobSourceDescriptorOperation {
  providerId: string;
  destination: string;
  operationId: string;
  jobOperation: JobSourceOperation;
  access: 'read' | 'write';
  capability: string;
  logicalSourceId: string;
  streamId: string;
  normalizerVersion: string;
  proofContractId: string;
}
export interface JobSourceDescriptor {
  contractVersion: 1;
  operations: readonly JobSourceDescriptorOperation[];
}
/** Proposed references in an immutable graph. They are never evidence by themselves.
 * The host must recompute current selection/descriptor/contour before grant and issue. */
export interface JobSourceReadPins {
  version: 1;
  projectId: string;
  source: JobSourceRef;
  optionId: string;
  descriptorHash: string;
  proofContractId: string;
  contour: 'control' | 'live';
}
/** Host-only correlation of the existing operation, native command and paired data receipt. */
export interface JobSourceReadEvidence {
  operationKey: string;
  runId: string;
  stageId: string;
  executionId: string;
  cycle: number;
  pageNo: number;
  passId: string;
  contentDigest: string;
  receiptDigest: string;
  checkedAt: string;
}
