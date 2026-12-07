import type { SiteAutomationApi, SiteBrief } from './site-automation.js';
import type { SiteTaskRef } from './site-automation-tasks.js';

/** Checked code only. bundleHash is not an installed package digest or operation permission. */
export type SiteAutomationCodeCandidate = Readonly<{
  gitSha: string;
  evidenceHash: string;
  directory: string;
  bundleHash: string;
}>;
export type SiteAutomationTaskView =
  | Readonly<{
      state: 'linked';
      ref: SiteTaskRef;
      task: NonNullable<SiteBrief['task']>;
      candidate: SiteAutomationCodeCandidate | null;
    }>
  | Readonly<{ state: 'unknown' | 'unavailable'; reason: string }>;

/** Owner APIs. References never authorize an agent, registration or adapter operation. */
export interface SiteAutomationOwnerApi extends SiteAutomationApi {
  prepareSiteAutomation(projectId: string, automationId: string, expectedBriefRevision: number): Promise<SiteAutomationTaskView>;
  lookupSiteAutomationTask(projectId: string, ref: SiteTaskRef): Promise<SiteAutomationTaskView>;
}
