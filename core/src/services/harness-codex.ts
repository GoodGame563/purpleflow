import type { HarnessStage, HarnessStageResult } from '../model/harness.js';
import type { SnapshotLease } from '../model/snapshot.js';
import type { AssignmentScope } from './harness-assignments.js';

/** Coordinator receipt. A DTO is never sufficient without verifyCompletion. */
export type AgentExecutionRecord = Readonly<{
  backend: 'core-issued-codex-v1';
  runId: string;
  executionId: string;
  cycle: number;
  profileId: string;
  attemptId: string;
  ownerId: string;
  /** PID of the native owner helper, never claimed to be the Codex executor PID. */
  ownerHelperPid?: number;
  executableSha256: string;
  leaseDigest: string;
  exitCode: number | null;
  stop: 'verified' | 'unverified';
  finishedAt: string;
}>;

export type HarnessCodexInput = Readonly<{
  runId: string;
  executionId: string;
  cycle: number;
  stage: Extract<HarnessStage, { kind: 'agent' }>;
  request: string;
  scope: AssignmentScope;
  leases: readonly SnapshotLease[];
  onEvent(event: NonNullable<HarnessStageResult['events']>[number]): void;
}>;

/** Core-only capability. Not a runner injection, renderer DTO, or IPC method. */
export interface HarnessCodex {
  execute(input: HarnessCodexInput): Promise<AgentExecutionRecord>;
  verifyCompletion(runId: string, executionId: string, record: AgentExecutionRecord, cycle: number): Promise<boolean>;
  stop(runId: string): Promise<void>;
}
