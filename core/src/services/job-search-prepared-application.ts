import type { JobWorkspaceData } from '../model/job-search.js';
import type { JobPreparedApplicationAuthority, JobPreparedApplicationRequest } from '../model/job-search-prepared-application.js';
import { applicationBinding, applicationFingerprint, applicationOption, jobHash } from './job-search-applications-validation.js';
import { hashJobValue } from './job-search-documents.js';
import { integer, object, text } from './job-search-values.js';

function freeze<T>(value: T): Readonly<T> {
  if (value && typeof value === 'object') {
    Object.values(value).forEach((item) => freeze(item));
    Object.freeze(value);
  }
  return value;
}
/** Pure projection of one validated Store snapshot. A match is not source or caller authorization. */
export function storedPreparedJobApplication(
  snapshot: { revision: number; data: JobWorkspaceData },
  request: JobPreparedApplicationRequest,
): JobPreparedApplicationAuthority | null {
  try {
    const workspaceRevision = integer(snapshot.revision);
    const row = object(request);
    if (Object.keys(row).sort().join(',') !== 'bindingHash,intent') return null;
    const intent = text(row.intent, 'Намерение');
    const bindingHash = jobHash(row.bindingHash);
    const matches = snapshot.data.preparedApplications.filter((item) => item.intent === intent);
    if (matches.length !== 1) return null;
    const prepared = matches[0];
    const binding = applicationBinding(prepared.binding);
    if (
      jobHash(prepared.bindingHash) !== bindingHash ||
      hashJobValue(prepared.binding) !== bindingHash ||
      hashJobValue(binding) !== bindingHash ||
      applicationFingerprint(prepared) !== jobHash(prepared.fingerprint)
    )
      return null;
    const { title: _title, ...option } = applicationOption(prepared.option);
    if (
      binding.connectionId !== option.connectionId ||
      binding.revision !== option.connectionRevision ||
      binding.operation !== option.operation
    )
      return null;
    const vacancy = prepared.vacancy.reference;
    return freeze(
      structuredClone({
        workspaceRevision,
        intent,
        fingerprint: prepared.fingerprint,
        bindingHash,
        option,
        vacancy: { sourceId: vacancy.sourceId, accountId: vacancy.accountId, id: vacancy.id, version: vacancy.version },
        binding: { connectionId: binding.connectionId, revision: binding.revision, operation: binding.operation },
        targetKey: prepared.targetKey,
      }),
    );
  } catch {
    return null;
  }
}
