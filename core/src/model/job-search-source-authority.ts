import type {
  JobSourceOperation,
  JobSourceQualificationReceipt,
  JobSourceRecord,
  JobSourceRef,
  JobSourceSelectionLink,
} from './job-search-source-workspace.js';
import type { JobVacancyRef } from './job-search-vacancy.js';

/** Host-only synchronous store assertion. The caller authorizes the project/member/connection
 * and independently checks proof/secret pins in the same admission turn. Never renderer IPC. */
export type JobSourceAuthorityRequest =
  | Readonly<{ kind: 'selection'; source: JobSourceRef; operation: JobSourceOperation; optionId: string }>
  | Readonly<{ kind: 'qualified'; source: JobSourceRef; operation: JobSourceOperation; optionId: string; receiptId: string }>
  | Readonly<{ kind: 'prepared-application'; intent: string; fingerprint: string; bindingHash: string }>;
export type JobSourceAuthority = Readonly<{
  workspaceRevision: number;
  source: JobSourceRecord;
  selection: JobSourceSelectionLink;
  qualification: JobSourceQualificationReceipt | null;
  prepared: Readonly<{
    intent: string;
    fingerprint: string;
    bindingHash: string;
    source: JobSourceRef;
    /** Opaque application option ID. Distinct from selection.optionId: 05 recomputes its proof binding. */
    optionId: string;
    vacancy: Readonly<JobVacancyRef>;
    targetKey: string;
  }> | null;
}>;
