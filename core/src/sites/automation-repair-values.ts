import type {
  SiteDriftObservation,
  SiteDriftRef,
  SiteRepairCheckpoint,
  SiteRepairCycleBinding,
  SiteRepairCycleRef,
} from '../model/site-automation-repair.js';
import type { RepairRef } from '../adapters/repair-trust.js';
import {
  siteTaskObject,
  siteTaskId,
  siteTaskRevision,
  siteTaskHash,
  siteTaskFail as fail,
  hashSiteTaskValue,
} from './automation-task-plan.js';
function opaque(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,511}$/.test(value)) return fail('INVALID');
  return value;
}
function link(value: unknown): SiteDriftRef['link'] {
  const raw = siteTaskObject(value, ['runId', 'cycle', 'stageId', 'executionId', 'attempt']);
  if (!Number.isSafeInteger(raw.cycle) || (raw.cycle as number) < 0 || !Number.isSafeInteger(raw.attempt) || (raw.attempt as number) < 0)
    return fail('INVALID');
  return Object.freeze({
    runId: opaque(raw.runId),
    cycle: raw.cycle as number,
    stageId: opaque(raw.stageId),
    executionId: opaque(raw.executionId),
    attempt: raw.attempt as number,
  });
}
export function ownSiteDriftRef(value: unknown): SiteDriftRef {
  const raw = siteTaskObject(value, ['automationId', 'link']);
  return Object.freeze({ automationId: siteTaskId(raw.automationId), link: link(raw.link) });
}
export function parseSiteDriftObservation(value: unknown): SiteDriftObservation {
  const raw = siteTaskObject(value, [
    'state',
    'projectId',
    'automationId',
    'link',
    'briefRevision',
    'connectionId',
    'operationId',
    'base',
    'evidenceRef',
    'authorityHash',
  ]);
  if (raw.state !== 'drift') return fail('INVALID');
  const pin = siteTaskObject(raw.base, ['revision', 'digest', 'manifestHash', 'runtimeHash', 'gitSha']);
  if (typeof pin.gitSha !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(pin.gitSha)) return fail('INVALID');
  return Object.freeze({
    state: 'drift',
    projectId: siteTaskId(raw.projectId),
    automationId: siteTaskId(raw.automationId),
    link: link(raw.link),
    briefRevision: siteTaskRevision(raw.briefRevision),
    connectionId: siteTaskId(raw.connectionId),
    operationId: siteTaskId(raw.operationId),
    base: Object.freeze({
      revision: opaque(pin.revision),
      digest: siteTaskHash(pin.digest),
      manifestHash: siteTaskHash(pin.manifestHash),
      runtimeHash: siteTaskHash(pin.runtimeHash),
      gitSha: pin.gitSha,
    }),
    evidenceRef: opaque(raw.evidenceRef),
    authorityHash: siteTaskHash(raw.authorityHash),
  });
}
export const siteRepairBaseHash = (value: SiteDriftObservation) => hashSiteTaskValue(value.base);
/** Execution/evidence/authority can advance on another poll; the installed binding may not. */
export const siteRepairBindingHash = (value: SiteDriftObservation) =>
  hashSiteTaskValue({
    projectId: value.projectId,
    automationId: value.automationId,
    briefRevision: value.briefRevision,
    connectionId: value.connectionId,
    operationId: value.operationId,
    base: value.base,
  });

export function ownSiteRepairCycleRef(value: unknown): SiteRepairCycleRef {
  const raw = siteTaskObject(value, ['incidentId', 'cycle', 'requestKey']);
  return Object.freeze({
    incidentId: siteTaskId(raw.incidentId),
    cycle: siteTaskRevision(raw.cycle),
    requestKey: siteTaskId(raw.requestKey),
  });
}
export function ownSiteRepairRef(value: unknown): Readonly<RepairRef> {
  const raw = siteTaskObject(value, ['mandateId', 'seq', 'incidentId', 'cycle', 'base', 'candidate', 'evidenceId']);
  const pin = (value: unknown) => {
    const raw = siteTaskObject(value, ['revision', 'digest', 'manifestHash', 'runtimeHash', 'gitSha']);
    return Object.freeze({
      revision: opaque(raw.revision),
      digest: opaque(raw.digest),
      manifestHash: opaque(raw.manifestHash),
      runtimeHash: opaque(raw.runtimeHash),
      gitSha: opaque(raw.gitSha),
    });
  };
  return Object.freeze({
    mandateId: opaque(raw.mandateId),
    seq: siteTaskRevision(raw.seq),
    incidentId: siteTaskId(raw.incidentId),
    cycle: siteTaskRevision(raw.cycle),
    base: pin(raw.base),
    candidate: pin(raw.candidate),
    evidenceId: opaque(raw.evidenceId),
  });
}
export function parseSiteRepairCheckpoint(value: unknown, binding: SiteRepairCycleBinding): SiteRepairCheckpoint {
  const raw = siteTaskObject(value, ['version', 'revision', 'bindingHash', 'boundsHash', 'repairRef', 'probeId', 'phase', 'receiptId']);
  const ref = ownSiteRepairRef(raw.repairRef),
    phase = raw.phase;
  if (
    raw.version !== 1 ||
    !['prepared', 'activate-issued', 'probe-ready', 'probe-issued', 'settled'].includes(phase as string) ||
    raw.bindingHash !== hashSiteTaskValue(binding) ||
    ref.incidentId !== binding.key.incidentId ||
    ref.cycle !== binding.key.cycle ||
    hashSiteTaskValue(ref.base) !== hashSiteTaskValue(binding.base) ||
    binding.terminal?.outcome.kind !== 'verified-package' ||
    ref.candidate.gitSha !== binding.terminal.outcome.gitSha ||
    (['prepared', 'activate-issued'].includes(phase as string) ? raw.receiptId !== null : typeof raw.receiptId !== 'string')
  )
    return fail('CORRUPT');
  return Object.freeze({
    version: 1,
    revision: siteTaskRevision(raw.revision),
    bindingHash: siteTaskHash(raw.bindingHash),
    boundsHash: siteTaskHash(raw.boundsHash),
    repairRef: ref,
    probeId: siteTaskId(raw.probeId),
    phase: phase as SiteRepairCheckpoint['phase'],
    receiptId: raw.receiptId === null ? null : siteTaskId(raw.receiptId),
  });
}
