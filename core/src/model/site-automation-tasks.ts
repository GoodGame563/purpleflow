import type { SiteRequestedOperation } from './site-automation.js';

/** Private retained input. Runtime state and operation authority are not part of this document. */
export interface SiteTaskInput {
  readonly version: 1;
  readonly projectId: string;
  readonly automationId: string;
  readonly briefRevision: number;
  readonly url: string;
  readonly goal: string;
  readonly operations: readonly Readonly<SiteRequestedOperation>[];
}
/** Host-only assignment. The renderer cannot choose a run, authority hash or request key. */
interface SiteTaskIdentityBase {
  readonly version: 2;
  readonly kind: 'site-automation';
  readonly projectId: string;
  readonly automationId: string;
  readonly briefRevision: number;
  readonly requestKey: string;
  readonly requestHash: string;
  readonly authorityHash: string;
}
export type SiteTaskIdentity = SiteTaskIdentityBase &
  (Readonly<{ purpose: 'create' }> | Readonly<{ purpose: 'repair'; incidentId: string; cycle: number; basePinHash: string }>);
/** The existing engine assignment seam remains create-only even when private history adds repair. */
export type SiteCreateTaskIdentity = Extract<SiteTaskIdentity, { purpose: 'create' }>;
export interface SiteTaskClaim {
  readonly version: 1;
  readonly input: SiteTaskInput;
  readonly inputHash: string;
  readonly assignedRunId: string;
  readonly identity: SiteTaskIdentity;
}
export type SiteTaskRef = Readonly<{ automationId: string; briefRevision: number; requestKey: string }>;

/** Host-only evidence. A terminal coding run grants no registration or operation permission. */
export interface SiteTerminalObservation {
  readonly state: 'terminal';
  readonly assignedRunId: string;
  readonly identity: SiteTaskIdentity;
  readonly inputHash: string;
  readonly runRecordHash: string;
  readonly outcome:
    | Readonly<{ kind: 'verified-package'; gitSha: string; directory: string; bundleHash: string; evidenceHash: string }>
    | Readonly<{ kind: 'ended-without-package'; reason: 'failed' | 'cancelled' | 'no-qualified-package' }>;
}
export interface SiteTaskTerminalPorts {
  inspectTerminal(claim: SiteTaskClaim): Promise<Readonly<{ state: 'running' | 'unknown' | 'unavailable' }> | SiteTerminalObservation>;
  assertTerminalCurrent(claim: SiteTaskClaim, observation: SiteTerminalObservation): void;
}
export type SiteTaskHistoryEntry = Readonly<{ claim: SiteTaskClaim; terminal: SiteTerminalObservation | null }>;
export type SiteTaskTerminalRefresh =
  | Readonly<{ state: 'running' | 'unknown' | 'unavailable'; claim: SiteTaskClaim }>
  | Readonly<{ state: 'terminal'; claim: SiteTaskClaim; observation: SiteTerminalObservation }>;
