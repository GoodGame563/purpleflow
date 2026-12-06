import type { BackgroundClaim, PageCommitReceipt } from './background.js';
import type { JobQueueProjection } from '../jobs/matching.js';

/** Site result batches keep transport progress separate from completeness evidence. */
export type Item = Readonly<{ kind: string; id: string; revision: string; fields: Record<string, unknown> }>;
export type Batch = Readonly<{
  stream: string;
  seq: number;
  next: string | null;
  items: readonly Item[];
  coverage: 'partial' | 'complete';
}>;
export type Lease = Readonly<{ key: string; digest: string; epoch: number }>;

export type SiteScope = Readonly<{ sourceId: string; accountId: string; streamId: string }>;
export type SiteRule = Readonly<{
  id: string;
  kind: 'vacancy' | 'application' | 'recruiter-message' | 'mail';
  category: string;
  status?: string;
  nextStep?: string;
}>;
export type SiteManual = Readonly<
  {
    seq: number;
    event: { scope: { projectId: string; sourceId: string; accountId: string; streamId: string }; id: string };
    version: string;
    reason: string;
  } & (
    | { action: 'unlink' }
    | { action: 'link'; target: { scope: { projectId: string; sourceId: string; accountId: string; streamId: string }; id: string } }
  )
>;
export type JobPass = Readonly<{ projectId: string; scope: SiteScope; ruleVersion: string; rules: readonly SiteRule[] }>;
export type JobReceipt = Readonly<{
  state: 'stored' | 'replay';
  executionId: string;
  passId: string;
  pageNo: number;
  receiptDigest: string;
  coverage: 'partial' | 'complete';
  passTerminated: boolean;
  confirmedFullSync: 'unknown';
  cursor: string | null;
}>;

export type JobCoverageState = Readonly<{
  stream: string;
  reportedCoverage: 'partial' | 'complete';
  passTerminated: boolean;
  confirmedCursor: string | null;
  confirmation: 'unknown';
}>;

/** Private capability available only on the journal's real page writer. */
export interface SitePageWriter {
  /** Exact paired immutable receipt only. Never opens a pass or publishes a missing page. */
  readJobPageReceipt(
    claim: BackgroundClaim,
    executionId: string,
    pageNo: number,
    passId: string,
    previous: string | null,
    batch: Batch,
  ): PageCommitReceipt;
  openJobPass(claim: BackgroundClaim, stageId: string, executionId: string, job: JobPass): { passId: string; cursor: string | null };
  commitJobPage(
    claim: BackgroundClaim,
    executionId: string,
    pageNo: number,
    passId: string,
    previous: string | null,
    batch: Batch,
    manual?: readonly SiteManual[],
  ): JobReceipt;
  applyJobManual(projectId: string, commands: readonly SiteManual[]): JobQueueProjection;
  readJobQueue(projectId: string): JobQueueProjection;
  readJobCoverage(projectId: string, scope: SiteScope): JobCoverageState | null;
}
