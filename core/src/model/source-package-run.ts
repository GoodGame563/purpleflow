import type { JobSourceRunIdentity } from './job-search-source-run.js';
import type { SiteCreateTaskIdentity } from './site-automation-tasks.js';

/** Host-only alternative assignments in the same authoritative RunFile, never public StartRunInput. */
export type SourcePackageRunIdentity = JobSourceRunIdentity | SiteCreateTaskIdentity;
export interface SourcePackageRunStart {
  id: string;
  identity: SourcePackageRunIdentity;
}
