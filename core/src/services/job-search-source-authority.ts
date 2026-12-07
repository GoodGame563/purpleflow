import type { JobSourceAuthority, JobSourceAuthorityRequest } from '../model/job-search-source-authority.js';
import type {
  JobSourceOperation,
  JobSourceRef,
  JobSourceQualificationLink,
  JobSourceSelectionLink,
} from '../model/job-search-source-workspace.js';
import type { JobPreparedApplication } from '../model/job-search-applications.js';
import type { JobWorkspaceData } from '../model/job-search.js';
import { JOB_SOURCE_OPERATIONS } from '../model/job-search-source-workspace.js';
import { JobSourceWorkspaceError } from './job-search-source-workspace.js';
import { hashJobValue } from './job-search-documents.js';
import { jobHash } from './job-search-applications-validation.js';
import { object, oneOf, ref, text } from './job-search-values.js';

const sameRef = (a: JobSourceRef, b: JobSourceRef) => a.id === b.id && a.version === b.version;
function stale(): never {
  throw new JobSourceWorkspaceError('stale', 'Состояние источника изменилось. Требуется актуальный выбор и подтверждение операции.');
}
function unavailable(): never {
  throw new JobSourceWorkspaceError('unavailable', 'Текущая привязка источника не подтверждена. Действие недоступно.');
}
function freeze<T>(value: T): Readonly<T> {
  if (value && typeof value === 'object') {
    Object.values(value).forEach((item) => freeze(item));
    Object.freeze(value);
  }
  return value;
}
/** Pure one-snapshot assertion. Does not authorize a caller, query a provider, or mint proof. */
export function jobSourceAuthority(
  projectId: string,
  snapshot: { revision: number; data: JobWorkspaceData },
  request: JobSourceAuthorityRequest,
): JobSourceAuthority {
  const raw = object(request);
  const kind = oneOf(raw.kind, ['selection', 'qualified', 'prepared-application']);
  let prepared: JobPreparedApplication | undefined;
  let sourceRef: JobSourceRef, operation: JobSourceOperation;
  if (kind === 'prepared-application') {
    const intent = text(raw.intent, 'Намерение');
    prepared = snapshot.data.preparedApplications.find((item) => item.intent === intent);
    if (!prepared) return unavailable();
    if (prepared.fingerprint !== jobHash(raw.fingerprint) || prepared.bindingHash !== jobHash(raw.bindingHash)) return stale();
    sourceRef = prepared.option.source;
    operation = 'apply';
  } else {
    sourceRef = ref(raw.source);
    operation = oneOf(raw.operation, JOB_SOURCE_OPERATIONS);
  }
  const source = snapshot.data.sourceWorkspace.sources
    .filter((item) => item.id === sourceRef.id)
    .reduce<(typeof snapshot.data.sourceWorkspace.sources)[number] | undefined>(
      (latest, item) => (!latest || item.version > latest.version ? item : latest),
      undefined,
    );
  if (!source) return unavailable();
  if (!sameRef(source, sourceRef)) return stale();
  if (!source.desiredOperations.includes(operation)) return unavailable();
  const links = snapshot.data.sourceWorkspace.links;
  const selection = links
    .filter(
      (item): item is JobSourceSelectionLink =>
        item.kind === 'selection' && sameRef(item.source, sourceRef) && item.operation === operation,
    )
    .at(-1);
  if (!selection) return unavailable();
  if (kind !== 'prepared-application' && selection.optionId !== text(raw.optionId, 'Операция')) return stale();
  const identity = selection.identity;
  if (
    identity.projectId !== projectId ||
    !sameRef(identity.source, sourceRef) ||
    identity.operation !== operation ||
    (source.existingConnectionId !== null && source.existingConnectionId !== identity.connectionId)
  )
    return stale();
  const proof = links
    .filter(
      (item): item is JobSourceQualificationLink =>
        item.kind === 'qualification' && sameRef(item.source, sourceRef) && item.operation === operation,
    )
    .at(-1);
  const matching =
    proof && proof.optionId === selection.optionId && hashJobValue(proof.receipt.identity) === hashJobValue(identity)
      ? proof.receipt
      : null;
  if (kind !== 'selection' && !matching) return unavailable();
  if (kind === 'qualified' && matching!.id !== text(raw.receiptId, 'Свидетельство')) return stale();
  if (prepared) {
    const option = prepared.option;
    if (
      identity.access !== 'write' ||
      identity.account.verification.kind !== 'verified' ||
      !identity.account.verification.evidenceRefs.length
    )
      return unavailable();
    if (
      option.connectionId !== identity.connectionId ||
      option.connectionRevision !== identity.revision ||
      option.connectionEpoch !== identity.epoch ||
      option.configHash !== identity.configHash ||
      option.packageDigest !== identity.packageDigest ||
      option.operation !== identity.operationId ||
      option.accountId !== identity.account.accountId ||
      option.destination !== identity.destination ||
      option.policyEpoch !== identity.policyEpoch ||
      option.trustEpoch !== identity.trustEpoch
    )
      return stale();
  }
  return freeze(
    structuredClone({
      workspaceRevision: snapshot.revision,
      source,
      selection,
      qualification: matching,
      prepared: prepared
        ? {
            intent: prepared.intent,
            fingerprint: prepared.fingerprint,
            bindingHash: prepared.bindingHash,
            source: prepared.option.source,
            optionId: prepared.option.id,
            vacancy: prepared.vacancy.reference,
            targetKey: prepared.targetKey,
          }
        : null,
    }),
  );
}
