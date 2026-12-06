import type { BackgroundClaim } from './background.js';
import type { JobAnalysisVacancy, JobVacancyRef } from './job-search-vacancy.js';
import type { Batch, JobPass } from './sites.js';
import type { Proof } from '../jobs/matching.js';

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
export type JobSourcePageRequest = Readonly<{ filters: JobSourceFilters; cursor: string | null }>;

/** Private Core capabilities, injected by the existing journal owner and the 05 broker.
 * readPage is already bound to the exact project/source/account/operation/revision and gate.
 * It must recheck current access at invocation; no function here grants adapter access. */
export interface JobSourcePorts {
  assertReadable(context: JobSourceContext): void;
  /** issuedPageNo is a private recovery hint from 02's durable issuance, never provider authority. */
  position(context: JobSourceContext, passId: string, cursor: string | null, issuedPageNo?: number): JobSourcePosition;
  readPage(context: JobSourceContext, request: JobSourcePageRequest): Promise<unknown>;
  verifyReference(context: JobSourceContext, proof: Proof): boolean;
}
export interface JobVacancyReadPort {
  listVacancies(projectId: string): Promise<JobAnalysisVacancy[]>;
  getVacancy(projectId: string, reference: JobVacancyRef): Promise<JobAnalysisVacancy>;
}
export type JobSourcePage = Pick<Batch, 'items' | 'next' | 'coverage'>;
