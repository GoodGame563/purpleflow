import type { Json, ValueSchema } from './adapters.js';
import type { HarnessGraph } from './harness.js';
import type { JobSourceRef } from './job-search-source-workspace.js';

/** Public filters only. Provider roots, cursors, proof and permission pins are host-owned. */
export type JobSourceReadRequest = Readonly<{ source: JobSourceRef; optionId: string; input?: Json }>;
export type JobSourceReadCommand = JobSourceReadRequest & { kind: 'prepareSourceRead' };
export type JobSourceReadResult = { state: 'input'; schema: ValueSchema } | { state: 'draft'; projectPath: string; workflow: HarnessGraph };

/** Local schema/draft preparation only; cannot save, grant, execute or import a page. */
export interface JobSourceReadPort {
  prepareSourceRead(projectId: string, request: JobSourceReadRequest): Promise<JobSourceReadResult>;
}

/** Host-only synchronous lease over current project membership/access and verified roots. */
export interface JobSourceReadAuthority {
  assertCurrent(): void;
}
export type JobSourceReadAuthorityFactory = (projectId: string) => JobSourceReadAuthority;
