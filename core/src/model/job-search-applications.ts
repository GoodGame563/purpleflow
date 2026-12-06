import type { AdapterBinding, AdapterMode, AdapterOperationRow, AdapterOperationState, Json } from './adapters.js';
import type { JobVersionRef } from './job-search.js';
import type { JobAnalysisVacancy, JobVacancyRef } from './job-search-vacancy.js';

/** Host-qualified apply option, not a second connection/permission record. */
export interface JobApplicationOption {
  id: string;
  source: JobVersionRef;
  title: string;
  connectionId: string;
  connectionRevision: string;
  connectionEpoch: number;
  configHash: string;
  packageDigest: string;
  operation: string;
  accountId: string;
  destination: string;
  policyEpoch: number;
  trustEpoch: number;
  mode: AdapterMode;
}
export interface JobApplicationMaterial {
  reference: JobVersionRef;
  documentHash: string;
  representation: { format: 'markdown'; text: string } | { format: 'fields'; fields: Record<string, string> };
}
/** Immutable prepared artifact. Dispatch state and consent exist only in the adapter journal. */
export interface JobPreparedApplication {
  id: string;
  intent: string;
  createdAt: string;
  fingerprint: string;
  option: JobApplicationOption;
  vacancy: JobAnalysisVacancy;
  resume: JobApplicationMaterial;
  letter: JobApplicationMaterial | null;
  resumeTemplate: { reference: JobVersionRef; hash: string } | null;
  binding: AdapterBinding;
  bindingHash: string;
  targetKey: string;
}
export interface JobApplicationOperationView {
  key: string;
  seq: number;
  state: AdapterOperationState;
  code: string | null;
  externalId: string | null;
  url: string | null;
  output: Json | null;
}
export interface JobApplicationView {
  prepared: JobPreparedApplication;
  receiptState: 'not-started' | 'known' | 'unavailable';
  operation: JobApplicationOperationView | null;
  staleOption: boolean;
  issue: string | null;
}
export interface JobApplicationWorkspace {
  state: 'available' | 'unavailable';
  reason: string;
  options: JobApplicationOption[];
  items: JobApplicationView[];
}
export type JobApplicationCommand =
  | {
      kind: 'prepareApplication';
      source: JobVersionRef;
      optionId: string;
      vacancy: JobVacancyRef;
      resume: JobVersionRef;
      letter: JobVersionRef | null;
      resumeTemplate: JobVersionRef | null;
    }
  | { kind: 'submitApplication'; applicationId: string }
  | { kind: 'reconcileApplication'; applicationId: string }
  | { kind: 'decideApplication'; applicationId: string; operationSeq: number; approve: boolean };

/** Created by trusted Core over the existing 05 service; never exposed as renderer RPC. */
export interface JobApplicationPort {
  listOptions(projectId: string): Promise<JobApplicationOption[]>;
  bind(
    projectId: string,
    selected: {
      source: JobVersionRef;
      optionId: string;
      vacancy: JobAnalysisVacancy;
      resume: JobApplicationMaterial;
      letter: JobApplicationMaterial | null;
    },
  ): Promise<{ option: JobApplicationOption; binding: AdapterBinding; targetKey: string }>;
  /** Rechecks snapshot/qualification and profile-wide domainTargetKey at begin and final spawn. */
  submit(projectId: string, prepared: JobPreparedApplication): Promise<AdapterOperationRow>;
  /** Complete local journal projection, no network status lookup. Throws when completeness is unknown. */
  listOperations(projectId: string, intents: string[]): Promise<AdapterOperationRow[]>;
  act(projectId: string, key: string, seq: number, action: 'approve' | 'deny' | 'reconcile'): Promise<AdapterOperationRow>;
}
