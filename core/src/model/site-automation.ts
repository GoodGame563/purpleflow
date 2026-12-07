/** Public owner input. Credentials belong in protected connections, never this brief. */
export interface SiteRequestedOperation {
  id: string;
  title: string;
  access: 'read' | 'write';
}
export interface SiteBriefInput {
  id?: string;
  url: string;
  goal: string;
  operations: SiteRequestedOperation[];
}
export interface SiteBrief extends SiteBriefInput {
  id: string;
  projectId: string;
  revision: number;
  createdAt: string;
  task: { requestKey: string; runId: string; state: 'running' | 'unknown' | 'failed' | 'ready' } | null;
  package: { gitSha: string; digest: string; directory: string } | null;
  connectionId: string | null;
  incidentId: string | null;
}
/** Host implementations authorize the project before touching its persisted data. */
export interface SiteAutomationApi {
  listSiteAutomations(projectId: string): Promise<SiteBrief[]>;
  saveSiteAutomation(projectId: string, input: SiteBriefInput, expectedRevision: number): Promise<SiteBrief>;
}
