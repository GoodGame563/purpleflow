import type { SiteDriftObservation, SiteDriftRef } from '../model/site-automation-repair.js';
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
