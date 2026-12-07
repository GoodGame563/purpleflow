import type { HarnessGraph } from './harness.js';
import type { LocalOwnerPort, StopRef } from '../windows-receipts.js';

/** Persistent background scheduling and import journal contracts. */
export type BackgroundClaim = {
  scheduleId: string;
  revision: number;
  runId: string;
  slot: number;
  generation: string;
};

export type BackgroundPage = {
  records: { id: string; version: string; value: unknown }[];
  nextCursor: string | null;
  done: boolean;
};

export type BackgroundImportCheckpoint = { passId: string; cursor: string | null };

export type WirePage = {
  records: { id: string; version: string; value: unknown }[];
  nextCursor: string | null;
  done: boolean;
};

/** Durable data receipt only; it does not prove that the local command stopped. */
export type PageCommitReceipt = {
  executionId: string;
  passId: string;
  pageNo: number;
  receiptDigest: string;
  done: boolean;
  recordCount: number;
  insertedCount: number;
};

export interface BackgroundPages {
  /** Read an exact immutable receipt under an active old/current claim; never adopts or writes.
   * null means only the current-generation exact next live checkpoint has no receipt. */
  readPageReceipt(
    claim: BackgroundClaim,
    executionId: string,
    pageNo: number,
    stream: string,
    passId: string,
    previous: string | null,
    wire: WirePage,
  ): PageCommitReceipt | null;
  /** Internal privileged graph call: Graph must bind this StopRef to the persisted issued command first. */
  abandonPass(
    claim: BackgroundClaim,
    executionId: string,
    stream: string,
    passId: string,
    stop: { ref: StopRef; owner: LocalOwnerPort },
  ): { outcome: 'abandoned'; cursor: string | null };
  /** Internal graph-lock capability. Called synchronously inside the journal transaction;
   * it must prove this exact persisted claim/pass has no issued or unknown command. */
  abandonUnissuedPass(
    claim: BackgroundClaim,
    executionId: string,
    stream: string,
    passId: string,
    verifyUnissued: () => boolean,
  ): { outcome: 'abandoned'; cursor: string | null };
  /** Read-only checkpoint acknowledgement of this execution's historical unissued release.
   * Never requires ownership of today's stream head and never releases a current pass. */
  acknowledgeUnissuedPass(
    claim: BackgroundClaim,
    executionId: string,
    stream: string,
    passId: string,
    verifyUnissued: () => boolean,
  ): { outcome: 'abandoned'; cursor: string | null } | null;
  openPass(claim: BackgroundClaim, executionId: string, stream: string): BackgroundImportCheckpoint;
  commitPage(
    claim: BackgroundClaim,
    executionId: string,
    pageNo: number,
    stream: string,
    passId: string,
    previous: string | null,
    wire: WirePage,
  ): PageCommitReceipt;
}

export type BackgroundSchedule = {
  id: string;
  revision: number;
  enabled: boolean;
  firstDue: number;
  periodMs: number;
  timeZone: string;
};

export type BackgroundSnapshot = {
  project: string;
  request: string;
  workflow: HarnessGraph;
  baseSha: string;
  digest: string;
};

export type BackgroundScheduleState = {
  schedule: BackgroundSchedule;
  nextDue: number;
  activeRunId: string | null;
  pending: boolean;
  paused: boolean;
  reason: string | null;
};

export interface BackgroundBindings {
  /** Read-only exact receipt validation; terminal history never grants or adopts current authority. */
  readReceiptClaim?(expected: BackgroundClaim): void;
  /** Private graph recovery marker: exact tuple, including the original generation, never an adoption. */
  claimState(expected: BackgroundClaim): 'claimed' | 'running' | 'issued' | 'waiting' | 'passed' | 'paused' | 'quarantined';
  /** Current generation only; durable monotone marker before any owned target can be admitted. */
  markClaimIssued(expected: BackgroundClaim): void;
  bind(schedule: BackgroundSchedule, expectedRevision: number | null, snapshot: BackgroundSnapshot): void;
  states(): BackgroundScheduleState[];
  snapshot(id: string, revision: number): BackgroundSnapshot;
  activeClaims(): BackgroundClaim[];
  claimCurrent(id: string, revision: number, now: number, trigger: 'timer' | 'manual'): BackgroundClaim | null;
  adoptAfterReview(expected: BackgroundClaim): BackgroundClaim;
}

export type ParticipationSource = { project: string; kind: 'adapter' | 'graph' | 'schedule'; id: string };

export type ParticipationLink = {
  runId: string;
  cycle: number;
  stageId: string;
  executionId: string;
  attempt: number;
};

export type ParticipationBlocker = {
  link: ParticipationLink | null;
  scheduleId: string | null;
  reason: 'ask' | 'auth' | 'access' | 'evidence' | 'unknown' | 'conflict' | 'limit' | 'interrupted';
  bindingDigest: string;
  policyHash: string | null;
  expiresAt: number | null;
};

export type ParticipationAnswer = 'allowOnce' | 'deny' | 'stop' | 'recheck';
export type ParticipationRequestState = 'open' | 'applying' | 'uncertain' | 'resolved' | 'superseded' | 'expired';
export type ParticipationRequestRef = { id: string; project: string; version: number; sourceSeq: number; bindingDigest: string };
export type ParticipationDecisionRef = { requestId: string; decisionId: string; generation: string; version: number };
export type ParticipationOutcome = 'applied' | 'notApplied' | 'unknown';
export type ParticipationChannel = 'center' | 'windows' | 'telegram';

export type ParticipationDecision = {
  id: string;
  ownerId: string;
  answer: ParticipationAnswer;
  createdAt: number;
  outcome: ParticipationOutcome | null;
};

export type ParticipationDelivery = {
  channel: ParticipationChannel;
  /** Channel receipt only; it never confirms owner participation. */
  state: 'queued' | 'disabled' | 'unconfigured' | 'sending' | 'delivered' | 'failed' | 'unknown';
};

export type NeedsParticipation = {
  ref: ParticipationRequestRef;
  source: ParticipationSource;
  blocker: ParticipationBlocker;
  state: ParticipationRequestState;
  createdAt: number;
  updatedAt: number;
  decisions: ParticipationDecision[];
  deliveries: ParticipationDelivery[];
};

/** Durable request and receipt storage only; implementations do not grant rights or run actions. */
export interface ParticipationStore {
  observe(source: ParticipationSource, seq: number, blocker: ParticipationBlocker | null, now: number): NeedsParticipation | null;
  list(project: string, now: number): NeedsParticipation[];
  reserve(
    ref: ParticipationRequestRef,
    ownerId: string,
    currentPolicyHash: string | null,
    answer: ParticipationAnswer,
    now: number,
  ): ParticipationDecisionRef;
  settle(ref: ParticipationDecisionRef, outcome: ParticipationOutcome, now: number): void;
  confirm(ref: ParticipationRequestRef, decisionId: string, outcome: Exclude<ParticipationOutcome, 'unknown'>, now: number): void;
}

export interface BackgroundJournal {
  readonly bindings: BackgroundBindings;
  readonly pages: BackgroundPages;
  addSchedule(schedule: BackgroundSchedule): void;
  updateSchedule(schedule: BackgroundSchedule): void;
  setEnabled(scheduleId: string, enabled: boolean): void;
  resumeSchedule(scheduleId: string, revision: number): void;
  /** Hold a pre-dispatch failure without inventing a claim or changing its due slot. */
  pauseSchedule(scheduleId: string, revision: number): void;
  claim(scheduleId: string, now: number, trigger: 'timer' | 'manual'): BackgroundClaim | null;
  finish(runId: string, outcome: 'passed' | 'paused'): void;
  beginImport(claim: BackgroundClaim, stream: string): BackgroundImportCheckpoint;
  page(claim: BackgroundClaim, stream: string, passId: string, previous: string | null, page: BackgroundPage): number;
  close(): void;
}

/** Measured by Core from a clean committed project, never supplied as authority by the renderer. */
export type BackgroundProgramIdentity = {
  stageId: string;
  interpreter: { path: string; sha256: string };
  script: { path: string; sha256: string };
};

export type BackgroundSchedulePreview = {
  snapshot: BackgroundSnapshot;
  programs: BackgroundProgramIdentity[];
  grantDigest: string;
};

export type BackgroundSchedulePermission = {
  choice: 'deny' | 'allowExact';
  grantDigest: string;
  programs: BackgroundProgramIdentity[];
};

export type BackgroundScheduleView = {
  state: BackgroundScheduleState;
  snapshot: BackgroundSnapshot;
  permission: BackgroundSchedulePermission | null;
  participation: NeedsParticipation[];
};

export type BackgroundDispatch = { runId: string; joined: boolean };

/** Project-scoped owner UI operations; no generation, helper identity or receipt authority is accepted here. */
export interface BackgroundApi {
  previewBackgroundSchedule(project: string, request: string): Promise<BackgroundSchedulePreview>;
  saveBackgroundSchedule(
    project: string,
    schedule: BackgroundSchedule,
    expectedRevision: number | null,
    preview: BackgroundSchedulePreview,
    hostChoice: 'deny' | 'allowExact',
  ): Promise<BackgroundScheduleView>;
  listBackgroundSchedules(project: string): Promise<BackgroundScheduleView[]>;
  runBackgroundSchedule(project: string, id: string, revision: number): Promise<BackgroundDispatch>;
  resumeBackgroundSchedule(project: string, id: string, revision: number): Promise<BackgroundScheduleView>;
  revokeBackgroundSchedule(project: string, id: string, revision: number): Promise<BackgroundScheduleView>;
  stopBackgroundScheduleRun(project: string, id: string, runId: string): Promise<BackgroundScheduleView>;
}
