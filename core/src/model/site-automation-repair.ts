import type { ParticipationLink } from './background.js';
import type { RepairPin } from '../adapters/repair-trust.js';
import type { SiteTaskClaim } from './site-automation-tasks.js';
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
