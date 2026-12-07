export type CiTarget = Readonly<{
  provider: string;
  host: string;
  remoteProjectId: string;
  workflowId: string;
  ref: string;
  sha: string;
  event: string;
}>;

export type CiRun = Readonly<{
  target: CiTarget;
  id: string;
  attempt: string;
}>;

export type CiState = 'queued' | 'running' | 'passed' | 'failed' | 'canceled' | 'unknown';

export type CiResult = Readonly<{
  run: CiRun;
  state: CiState;
  testedSha: string;
  passedJobs: readonly string[];
  complete: boolean;
}>;

export type CiLookup = { kind: 'receipt'; id: string } | { kind: 'rejected' | 'unknown'; reason: string };
