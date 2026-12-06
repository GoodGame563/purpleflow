import type { BackgroundClaim } from './background.js';
import type { JobAnalysisVacancy, JobVacancyRef } from './job-search-vacancy.js';
import type { Batch, JobPass } from './sites.js';
import type { Kind, Proof, Scope } from '../jobs/matching.js';

/** Values already confirmed in the profile and validated against the bound operation's input schema.
 * Free notes and provider/permission resolvers are deliberately absent. */
export type JobSourceFilters = Readonly<Record<string, string | number | boolean | readonly string[]>>;
export type JobSourceContext = Readonly<{
  claim: BackgroundClaim;
  stageId: string;
  executionId: string;
  job: JobPass;
  filters: JobSourceFilters;
}>;
export type JobSourcePosition = Readonly<{ pageNo: number; previous: string | null }>;
export type JobSourcePageHandle = JobSourcePosition & Readonly<{ passId: string }>;
export type JobSourceRecordRef = Readonly<{ scope: Scope; kind: Kind; id: string; revision: string }>;
export type JobSourcePageRequest = Readonly<{ filters: JobSourceFilters; cursor: string | null }>;

/** Private Core capabilities, injected by the existing journal owner and the 05 broker.
 * readPage is already bound to the exact project/source/account/operation/revision and gate.
 * It must recheck current access at invocation; no function here grants adapter access. */
export interface JobSourcePorts {
  assertReadable(context: JobSourceContext): void;
  /** issuedPageNo is a private recovery hint from 02's durable issuance, never provider authority. */
  position(context: JobSourceContext, passId: string, cursor: string | null, issuedPageNo?: number): JobSourcePosition;
  /** Current SQLite claim/pass/checkpoint and receipt state, independent of adapter rights. */
  readState(context: JobSourceContext, page: JobSourcePageHandle): 'next' | 'committed';
  /** Existing 02 graph owner must verify the exact persisted issued command, stop and unknown state. */
  assertIssuedPage(context: JobSourceContext, page: JobSourcePageHandle): void;
  /** Existing 02 owner verifies its saved clean outcome and exact normalized content before first publication.
   * Never an issued-state check or renderer-supplied receipt. Not called for an existing exact job receipt. */
  assertCompletedPage(context: JobSourceContext, page: JobSourcePageHandle, pageDigest: string): void;
  readPage(context: JobSourceContext, request: JobSourcePageRequest): Promise<unknown>;
  verifyReference(context: JobSourceContext, source: JobSourceRecordRef, proof: Proof): boolean;
}
export interface JobVacancyReadPort {
  listVacancies(projectId: string): Promise<JobAnalysisVacancy[]>;
  getVacancy(projectId: string, reference: JobVacancyRef): Promise<JobAnalysisVacancy>;
}
export type JobSourcePage = Pick<Batch, 'items' | 'next' | 'coverage'>;
