import type { InstructionStageChoice } from '../services/instructions.js';
import type { BackgroundClaim } from './background.js';
import type { BackgroundProgramExecution } from '../background/graph-port.js';
import type { AgentExecutionRecord } from '../services/harness-codex.js';
import type { Grants, Pins } from './snapshot.js';
import type { AdapterBinding, AdapterOperationRow } from './adapters.js';
import type { SiteRule } from './sites.js';
import type { JobSourceReadPins } from './job-search-qualification.js';
import type { HarnessObservation, HarnessToolObservation } from '../services/harness-observability.js';

/** Pinned public facts, independently resolved by the host before each adapter dispatch. */
export type HarnessAdapterBinding = AdapterBinding & {
  digest: string;
  configHash: string;
  accountId: string;
  destination: string;
  epoch: number;
};

export type HarnessRole = 'planner' | 'executor' | 'checks' | 'reviewer' | 'visual' | 'auditor';

export interface HarnessProfile {
  model: string;
  effort: string;
  instructions: string;
  skills: string[];
  tools: string[];
}

/** Explicit ordinary runtime; the strict profile remains a separate, inactive contract. */
export interface HarnessPurpleFlowRuntime {
  kind: 'purpleflow';
  model: string;
  effort: string;
  instructions: string;
  access: 'builtin-workspace-write' | 'builtin-read-only';
  windowsSandbox?: 'elevated';
}

export type HarnessStage = {
  id: string;
  title: string;
  role: HarnessRole;
  timeoutMs: number;
  instructionChoice?: Pick<InstructionStageChoice, 'enabled' | 'disabled' | 'extra'>;
} & (
  | {
      kind: 'program';
      command: string;
      args: string[];
      isolation: 'trusted-host' | 'project-only';
      pageImport?: PageImport;
      adapterCall?: HarnessAdapterBinding;
    }
  | {
      kind: 'agent';
      adapter: 'codex';
      profile: HarnessProfile;
      isolation: 'read-only' | 'project-only';
      runtime?: HarnessPurpleFlowRuntime;
    }
  | { kind: 'external'; profile: HarnessProfile }
);

export type PageImport = {
  version: 1;
  sourceId: string;
  accountId: string;
  streamId: string;
  /** Confirmed normalization policy in the same immutable graph snapshot. */
  job?: { ruleVersion: string; rules: readonly SiteRule[]; qualification?: JobSourceReadPins };
};

export interface HarnessLinear {
  version: 1;
  name: string;
  stages: HarnessStage[];
}

export type HarnessEdge = { from: string; to: string } & ({ on: 'pass' | 'fail'; maxReturns?: never } | { on: 'fail'; maxReturns: number });

export interface HarnessGraph {
  version: 2;
  name: string;
  stages: HarnessStage[];
  edges: HarnessEdge[];
}

export type HarnessWorkflow = HarnessLinear | HarnessGraph;

export interface HarnessEvidence {
  cycle: number;
  actor: string;
  model: string;
  effort: string;
  sha: string;
  verdict: 'pass' | 'fail';
  summary: string;
  artifacts: string[];
  executionId?: string;
  joint?: HarnessJointEvidence;
}

export interface HarnessStageResult {
  /** Observed measurements only; never stage or tool authority. Missing/partial history stays unknown. */
  observation?: HarnessObservation;
  /** Secret-free operation receipt; retained in the stage history. */
  adapterOperation?: AdapterOperationRow;
  adapterOperationKey?: string;
  /** Public state only; citations and instruction text stay in the private owner API. */
  instructionGate?: { state: 'waiting' | 'unavailable' | 'denied' | 'consumed'; question?: string; reason?: string };
  /** Private durable command proof. Public history removes this capability-bearing field. */
  backgroundProgram?: BackgroundProgramExecution;
  /** Read response only: measured page receipts, never execution authority. */
  backgroundSummary?: { pages: number; records: number; inserted: number };
  stageId: string;
  status: 'pending' | 'running' | 'waiting' | 'passed' | 'failed' | 'blocked' | 'skipped';
  executionId?: string;
  ownerPid?: number;
  agentExecution?: AgentExecutionRecord;
  /** Read response only: recalculated by Core; never authority for joint admission. */
  producerEligible?: boolean;
  jointCheck?: HarnessJointReceipt;
  /** Persisted coordinator authority, never a worker input or a launch receipt. */
  assignment?: {
    projectId: string;
    memberVersion: number;
    accessVersion: number;
    pins: Pins;
    grants: Grants;
  };
  launchState?: 'reserved' | 'issued';
  returned?: boolean;
  unknown?: boolean;
  startedAt?: string;
  finishedAt?: string;
  message?: string;
  sha?: string;
  tools: string[];
  artifacts: string[];
  evidence?: HarnessEvidence;
  durationMs?: number;
  exitCode?: number | null;
  stdout?: string;
  stderr?: string;
  events?: { at: string; stream: 'stdout' | 'stderr'; text: string; toolObservation?: HarnessToolObservation }[];
}

export interface HarnessRun {
  /** Persisted coordinator binding; never accepted from a renderer launch request. */
  background?: { claim: BackgroundClaim; snapshotDigest: string };
  id: string;
  projectPath: string;
  request: string;
  workflow: HarnessWorkflow;
  cycle: number;
  status: 'running' | 'waiting' | 'passed' | 'failed' | 'blocked' | 'interrupted';
  stop?: 'failed' | 'blocked' | 'interrupted';
  storageFault?: string;
  quarantineReason?: string;
  attempts: { cycle: number; instructionSnapshot?: string; stages: HarnessStageResult[] }[];
  createdAt: string;
  updatedAt: string;
  candidateSha?: string;
  baseSha?: string;
  ownerPid?: number;
  selection?: HarnessProducerSelection;
  joint?: HarnessJointState;
}

/** Content-addressed authority captured for one isolated stage (P4). */
export type IsolatedRef = Readonly<{ id: string; digest: string }>;
export type IsolatedPolicy = Readonly<{
  version: 1;
  executionId: string;
  epoch: string;
  model: string;
  effort: string;
  access: 'read-only' | 'project-only';
  roots: readonly Readonly<{ repoId: string; sha: string; access: 'read-only' | 'project-only' }>[];
  skills: readonly IsolatedRef[];
  tools: readonly IsolatedRef[];
  memory: readonly (IsolatedRef & Readonly<{ sourceId: string; grantId: string }>)[];
  instructions: readonly (IsolatedRef & Readonly<{ level: 'stage' | 'project' | 'global' }>)[];
}>;

export type HarnessProducerSelection = { producers: readonly { runId: string; executionId: string }[] };
export type HarnessJointEvidence = { checkExecutionId: string; pins: Pins | readonly { repoId: string; oid: string }[]; key?: string };
export type HarnessJointCandidate = {
  projectId: string;
  memberVersion: number;
  accessVersion: number;
  sourcePins: Pins;
  pins: Pins;
  key: string;
  primaryRepoId: string;
  producers: readonly { runId: string; executionId: string; cycle: number }[];
  checkExecutionId: string;
  cycle: number;
};
export type HarnessJointReceipt = { checkExecutionId: string; cycle: number; key: string; pins: Pins; exitCode: 0; finishedAt: string };
export type HarnessJointState =
  | { phase: 'preparing'; cycle: number; checkExecutionId: string }
  | (HarnessJointCandidate & { phase: 'prepared' | 'issued' | 'passed'; receipt?: HarnessJointReceipt });
