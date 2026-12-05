import type { HarnessStage, HarnessStageResult } from '../model/harness.js';
import type { SnapshotLease } from '../model/snapshot.js';
import type { AssignmentScope } from './harness-assignments.js';
import type { CodexTerminalObservation } from '../agents/codex.js';
import type { TokenUsage } from '../model/run.js';

/** Coordinator receipt. A DTO is never sufficient without verifyCompletion. */
export type IsolatedAgentExecutionRecord = Readonly<{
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

export type PurpleFlowAgentExecutionRecord = Readonly<{
  backend: 'purpleflow-codex-v1';
  runId: string;
  executionId: string;
  cycle: number;
  primaryRepoId: string;
  leaseDigest: string;
  /** Hash of the invocation file (possibly a cmd shim), not an asserted native executable. */
  invocationFileSha256: string;
  sessionId: string;
  response: string;
  usage: TokenUsage;
  terminal: CodexTerminalObservation;
  exitCode: 0;
  finishedAt: string;
  oid: string;
  leasePath: string;
  branch: string | null;
  commitActor: 'agent' | 'coordinator' | 'unchanged';
  readBoundary: 'unconfirmed';
}>;
export type AgentExecutionRecord = IsolatedAgentExecutionRecord | PurpleFlowAgentExecutionRecord;

export type HarnessCodexInput = Readonly<{
  runId: string;
  executionId: string;
  cycle: number;
  projectPath: string;
  stage: Extract<HarnessStage, { kind: 'agent' }>;
  request: string;
  /** Core-captured projection, never taken from renderer authority. */
  instructionText?: string;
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
