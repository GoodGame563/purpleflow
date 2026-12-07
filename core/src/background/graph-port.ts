import type { HarnessRun } from '../model/harness.js';
import type {
  BackgroundBindings,
  BackgroundClaim,
  BackgroundJournal,
  BackgroundSnapshot,
  PageCommitReceipt,
  WirePage,
} from '../model/background.js';
import type { RunResult } from '../proc.js';
import type { LocalOwnerPort, StopRef } from '../windows-receipts.js';
import type { JobSourcePage } from '../model/job-search-sources.js';
import type { HarnessJobSourceAccess } from '../services/harness-job-sources.js';

/** Private durable graph metadata. Never accepted as renderer authority. */
export type BackgroundOwnedCommand = {
  pageNo: number;
  /** Exact input cursor, persisted at reservation before READY/START. */
  previousCursor: string | null;
  ref: StopRef;
  state: 'reserved' | 'issued' | 'proved' | 'committed';
  /** Full bounded result of this exact owned command, saved before committing its data. */
  outcome?: RunResult;
  wire?: WirePage;
  receipt?: PageCommitReceipt;
  /** Validated adapter content, separate from sanitized native streams, retained before first commit. */
  jobPage?: JobSourcePage;
};

export type BackgroundProgramExecution = {
  stream: string | null;
  passId: string | null;
  cursor: string | null;
  nextPage: number;
  phase: 'between' | 'issued' | 'finished' | 'abandoned';
  commands: BackgroundOwnedCommand[];
};

export type BackgroundClaimPhase = 'claimed' | 'running' | 'issued' | 'waiting' | 'passed' | 'paused' | 'quarantined';

/** Existing claim_bindings.state supplies the marker; no new process owner or SQL ledger. */
export type HarnessBackgroundJournal = BackgroundJournal & {
  bindings: BackgroundBindings & {
    claimState(expected: BackgroundClaim): BackgroundClaimPhase;
    markClaimIssued(expected: BackgroundClaim): void;
  };
};

/** Fifth optional HarnessService constructor capability, trusted Core bootstrap only. */
export type HarnessBackgroundSupport = {
  journal: HarnessBackgroundJournal;
  owner: LocalOwnerPort;
  /** Synchronous: actual claim generation/snapshot, current exact grant, stop, HEAD and program hashes. */
  assertClaim: (claim: BackgroundClaim, snapshot: BackgroundSnapshot) => void;
  jobSources?: HarnessJobSourceAccess;
};

export interface BackgroundGraphPort {
  /** Same claim+ID returns the existing graph without advancing it a second time. */
  beginClaim(claim: BackgroundClaim, snapshot: BackgroundSnapshot): Promise<HarnessRun>;
  /** Reads/validates exact command refs; status/PID alone never proves safeToFinish. */
  inspectClaim(claim: BackgroundClaim): Promise<{ run: HarnessRun | null; safeToFinish: boolean }>;
  /** Blocks the next issue before its first await, then awaits only its own existing group/tasks. */
  stopClaim(claim: BackgroundClaim): Promise<void>;
  /** Existing graph queue/lock owns review, adoption and any proven continuation. */
  recoverClaim(claim: BackgroundClaim, snapshot: BackgroundSnapshot): Promise<'running' | 'waiting' | 'passed' | 'paused' | 'quarantined'>;
}
