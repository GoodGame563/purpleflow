import type { AdapterBinding } from './adapters.js';
import type { JobApplicationOption } from './job-search-applications.js';
import type { JobSourceRef } from './job-search-source-workspace.js';
import type { JobVacancyRef } from './job-search-vacancy.js';

export type JobPreparedApplicationRequest = Readonly<{ intent: string; bindingHash: string }>;
/** Host-only retained pins. No materials, binding input, display title or implied permission. */
export type JobPreparedApplicationAuthority = Readonly<{
  workspaceRevision: number;
  intent: string;
  fingerprint: string;
  bindingHash: string;
  option: Readonly<Omit<JobApplicationOption, 'title' | 'source'>> & { readonly source: JobSourceRef };
  vacancy: Readonly<JobVacancyRef>;
  binding: Readonly<Pick<AdapterBinding, 'connectionId' | 'revision' | 'operation'>>;
  targetKey: string;
}>;
