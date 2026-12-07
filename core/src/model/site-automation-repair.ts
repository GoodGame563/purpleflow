import type { ParticipationLink } from './background.js';
import type { RepairMandate, RepairPin, RepairReceipt, RepairRef } from '../adapters/repair-trust.js';
import type { SiteTaskClaim, SiteTerminalObservation } from './site-automation-tasks.js';
export type SiteDriftRef = Readonly<{ automationId: string; link: Readonly<ParticipationLink> }>;
export interface SiteDriftObservation {
  readonly state: 'drift';
  readonly projectId: string;
  readonly automationId: string;
  readonly link: Readonly<ParticipationLink>;
  readonly briefRevision: number;
  readonly connectionId: string;
  readonly operationId: string;
  readonly base: Readonly<RepairPin>;
  readonly evidenceRef: string;
  readonly authorityHash: string;
}
export interface SiteDriftPorts {
  inspectDrift(
    projectId: string,
    ref: SiteDriftRef,
  ): Promise<Readonly<{ state: 'unknown' | 'unavailable' | 'not-drift' }> | SiteDriftObservation>;
  assertDriftCurrent(observation: SiteDriftObservation): void;
}
export interface SiteRepairIncident {
  readonly id: string;
  readonly projectId: string;
  readonly automationId: string;
  readonly connectionId: string;
  readonly operationId: string;
  readonly base: Readonly<RepairPin>;
  readonly state: 'open';
  readonly cycle: 1;
  readonly observations: readonly SiteDriftObservation[];
  /** Latest confirmed selection before issuance, independent of deduplicated history order. */
  readonly current: Readonly<{ observation: SiteDriftObservation; revision: number }> | null;
  readonly claim: SiteTaskClaim | null;
}

export type SiteRepairCycleRef = Readonly<{ incidentId: string; cycle: number; requestKey: string }>;
/** Exact observation retained by the issued cycle, independent of later poll selection. */
export type SiteAssignedRepairObservation = Readonly<{ eventKey: string; observation: SiteDriftObservation }>;
export interface SiteRepairCycleBinding {
  readonly projectId: string;
  readonly key: SiteRepairCycleRef;
  readonly automationId: string;
  readonly connectionId: string;
  readonly operationId: string;
  readonly base: Readonly<RepairPin>;
  readonly claim: SiteTaskClaim;
  readonly terminal: SiteTerminalObservation | null;
}
export type SiteRepairPhase = 'prepared' | 'activate-issued' | 'probe-ready' | 'probe-issued' | 'settled';
export interface SiteRepairCheckpoint {
  readonly version: 1;
  readonly revision: number;
  readonly bindingHash: string;
  readonly boundsHash: string;
  readonly repairRef: Readonly<RepairRef>;
  readonly probeId: string;
  readonly phase: SiteRepairPhase;
  readonly receiptId: string | null;
}
export type SiteRepairCheckpointDraft = Omit<SiteRepairCheckpoint, 'version' | 'revision'>;
export type SiteRepairCycleSnapshot = Readonly<{ binding: SiteRepairCycleBinding; checkpoint: SiteRepairCheckpoint | null }>;
/** Host-only qualification. No renderer flag or bundle hash can authorize an installed candidate. */
export interface SiteRepairContinuationPorts {
  inspect(
    binding: SiteRepairCycleBinding,
  ): Promise<Readonly<{ state: 'unknown' | 'unavailable' }> | Readonly<{ state: 'ready'; ref: RepairRef }>>;
  assertCurrent(binding: SiteRepairCycleBinding, checkpoint: SiteRepairCheckpoint, mandate: RepairMandate): void;
  /**
   * Exclusive host recovery only, after the previous invocation is known to have ended (never by TTL).
   * Holds while it is live or exact terminal journal evidence is missing. Any FileRepairTrust.finish
   * used here must have a cache-only verifier which rechecks this receipt/probe/candidate/epoch and
   * physically cannot submit, reconcile or execute recipient I/O. An ordinary finish retry is unsafe.
   */
  finishRecorded?(
    binding: SiteRepairCycleBinding,
    checkpoint: SiteRepairCheckpoint,
    receipt: RepairReceipt,
  ): Promise<Readonly<{ state: 'held' }> | Readonly<{ state: 'receipt'; receipt: RepairReceipt }>>;
}
