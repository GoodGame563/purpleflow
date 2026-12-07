/** Owner-facing source preferences are separate from host-owned connection authority. */
export const JOB_SOURCE_OPERATIONS = ['search', 'read-recruiter-messages', 'read-mail', 'apply', 'update-resume'] as const;
export type JobSourceOperation = (typeof JOB_SOURCE_OPERATIONS)[number];
export type JobSourceRef = Readonly<{ id: string; version: number }>;
export type JobSourceInput = Readonly<{
  id?: string;
  address: string;
  desiredOperations: readonly JobSourceOperation[];
  existingConnectionId: string | null;
}>;
/** Version changes only when owner input/config changes. Links use workspace CAS independently. */
export type JobSourceRecord = Readonly<Omit<JobSourceInput, 'id'> & JobSourceRef>;
export type JobSourceManualStep = Readonly<{
  kind: 'configure' | 'consent' | 'login' | 'otp' | 'captcha' | 'install' | 'repair';
  message: string;
}>;
export type JobSourceAccount = Readonly<{
  providerId: string;
  accountId: string;
  verification: Readonly<{ kind: 'anonymous' | 'verified'; basis: string; evidenceRefs: readonly string[] }>;
}>;
/** Exact current host identity. No credentials, config values, secret refs, or permission resolvers. */
export type JobSourceOperationIdentity = Readonly<{
  projectId: string;
  source: JobSourceRef;
  connectionId: string;
  revision: string;
  epoch: number;
  packageDigest: string;
  configHash: string;
  policyEpoch: number;
  trustEpoch: number;
  destination: string;
  host: string;
  account: JobSourceAccount;
  operation: JobSourceOperation;
  operationId: string;
  capability: string;
  access: 'read' | 'write';
  logicalSourceId: string;
  streamId: string;
  normalizerVersion: string;
}>;
export type JobSourceOption = Readonly<{
  optionId: string;
  operation: JobSourceOperation;
  identity: JobSourceOperationIdentity | null;
  state: 'prepared' | 'needs_owner' | 'available' | 'unavailable';
  reason: string;
  manualStep: JobSourceManualStep | null;
}>;
export type JobSourceQualificationReceipt = Readonly<{
  id: string;
  identity: JobSourceOperationIdentity;
  contour: 'control' | 'live';
  evidenceRefs: readonly string[];
  checkedAt: string;
}>;
export type JobSourceQualificationResult =
  | Readonly<{ state: 'qualified'; receipt: JobSourceQualificationReceipt }>
  | Readonly<{ state: 'unavailable'; reason: string; manualStep: JobSourceManualStep | null }>;
export type JobSourceOptionsResult =
  | Readonly<{ state: 'ready'; options: readonly JobSourceOption[] }>
  | Readonly<{ state: 'pending' | 'unavailable'; reason: string; manualStep: JobSourceManualStep | null }>;

/** References to the existing PurpleFlow chat/runner, never a new executor or task ledger. */
export type JobSourceTaskRef = Readonly<{
  kind: 'chat' | 'harness';
  id: string;
  state: 'running' | 'ready' | 'unknown' | 'failed';
  resultSha: string | null;
}>;
export type JobSourceTaskLookup =
  Readonly<{ state: 'linked'; task: JobSourceTaskRef }> | Readonly<{ state: 'missing' | 'unknown' | 'unavailable'; reason: string }>;
export type JobSourcePackageRequest = Readonly<{
  source: JobSourceRef;
  requestKey: string;
  address: string;
  operations: readonly JobSourceOperation[];
  contractVersion: 1;
  reason: string;
}>;
export type JobSourceSelectionLink = Readonly<{
  kind: 'selection';
  source: JobSourceRef;
  operation: JobSourceOperation;
  optionId: string;
  identity: JobSourceOperationIdentity;
}>;
export type JobSourceQualificationLink = Readonly<{
  kind: 'qualification';
  source: JobSourceRef;
  operation: JobSourceOperation;
  optionId: string;
  receipt: JobSourceQualificationReceipt;
}>;
export type JobSourceProposalLink = Readonly<{ kind: 'proposal'; source: JobSourceRef; proposalKey: string }>;
/** Reserve requestKey through workspace CAS BEFORE awaiting host preparation; retain it after unknown. */
export type JobSourceTaskLink = Readonly<{
  kind: 'task';
  source: JobSourceRef;
  requestKey: string;
  task: JobSourceTaskRef | null;
  state: 'requested' | 'linked' | 'unknown';
  reason: string;
}>;
export type JobSourceLink = JobSourceSelectionLink | JobSourceQualificationLink | JobSourceProposalLink | JobSourceTaskLink;
/** Append immutable input versions and links in the existing JobSearchStore only. Latest matching link wins. */
export type JobSourceWorkspaceData = Readonly<{ sources: readonly JobSourceRecord[]; links: readonly JobSourceLink[] }>;
export type JobSourceOperationView = Readonly<{
  operation: JobSourceOperation;
  state: 'desired' | 'missingadapter' | 'prepared' | 'needs_owner' | 'qualified' | 'unavailable';
  reason: string;
  options: readonly JobSourceOption[];
  selectedOptionId: string | null;
  receipt: JobSourceQualificationReceipt | null;
  evidenceRefs: readonly string[];
  manualStep: JobSourceManualStep | null;
}>;
export type JobSourceOnboardingView = Readonly<{
  source: JobSourceRecord;
  operations: readonly JobSourceOperationView[];
  proposalKey: string | null;
  taskRef: JobSourceTaskRef | null;
  taskPreparation: Readonly<{ requestKey: string; state: 'requested' | 'linked' | 'unknown'; reason: string }> | null;
}>;
export type JobSourceWorkspaceView = Readonly<{ sources: readonly JobSourceOnboardingView[] }>;
export type JobSourceWorkspaceCommand =
  | Readonly<{ kind: 'saveSource'; input: JobSourceInput }>
  | Readonly<{ kind: 'selectSourceConnection'; source: JobSourceRef; optionId: string }>
  | Readonly<{ kind: 'qualifySource'; source: JobSourceRef; optionId: string; operation: JobSourceOperation }>
  | Readonly<{ kind: 'linkSourceProposal'; source: JobSourceRef; analysisKey: string }>
  | Readonly<{ kind: 'prepareSourcePackage'; source: JobSourceRef; reason: string }>;

/** Host-only current project scope. Return synchronous undefined on success or throw to deny. */
export interface JobSourceQualificationAuthority {
  assertCurrent(): void;
}

export type JobSourceWorkspaceDependencies = Readonly<{
  assertProject(projectId: string): void | Promise<void>;
  listSourceOptions(projectId: string, source: JobSourceRecord): Promise<JobSourceOptionsResult>;
  /** Read an existing receipt only. View/refresh must never issue a qualification probe. */
  getQualifiedJobOperation(
    projectId: string,
    source: JobSourceRef,
    connectionId: string,
    operation: JobSourceOperation,
    optionId: string,
  ): Promise<JobSourceQualificationResult>;
  /** Explicit qualifySource action only. Missing preserves the existing read-only lookup path. */
  qualifyJobOperation?: JobSourceWorkspaceDependencies['getQualifiedJobOperation'];
  captureQualificationAuthority?(projectId: string): JobSourceQualificationAuthority;
  getSourceProposal(
    projectId: string,
    analysisKey: string,
  ): Promise<
    Readonly<{ projectId: string; kind: 'proposeSource'; key: string; address: string; operations: readonly JobSourceOperation[] }>
  >;
  /** Mandatory durable host idempotency: project/source/requestKey binds one immutable request
   * to the existing PurpleFlow task identity. Repeated/concurrent calls and restart return that
   * same task or unknown; missing discovery never authorizes a second create. The leaf's active
   * coalescing is only an optimization and cannot supply this host guarantee. */
  prepareSourcePackage(projectId: string, request: JobSourcePackageRequest): Promise<JobSourceTaskLookup>;
  /** Read-only discovery; missing is not proof that a previously issued request did not run. */
  lookupSourcePackageTask(projectId: string, source: JobSourceRef, requestKey: string): Promise<JobSourceTaskLookup>;
}>;
