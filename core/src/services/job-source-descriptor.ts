import { createHash } from 'node:crypto';
import type { AdapterPreview } from '../model/adapters.js';
import type { JobSourceDescriptor, JobSourceDescriptorOperation, JobSourceReadPins } from '../model/job-search-qualification.js';
import { JOB_SOURCE_OPERATIONS } from '../model/job-search-source-workspace.js';
import { readPinnedInstalledFile } from '../adapters/packages.js';
import { parseUniqueJson } from '../adapters/manifest.js';

export const JOB_SOURCE_DESCRIPTOR_FILE = 'job-source.json';
export class JobSourceQualificationError extends Error {
  constructor(readonly code: 'JOB_DESCRIPTOR_INVALID' | 'JOB_SOURCE_AUTHORITY_UNAVAILABLE') {
    super(code);
    this.name = 'JobSourceQualificationError';
  }
}
const invalid = (): never => {
  throw new JobSourceQualificationError('JOB_DESCRIPTOR_INVALID');
};
function exact(value: unknown, keys: string[]): Record<string, unknown> {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Object.prototype ||
    Object.keys(value).sort().join(',') !== [...keys].sort().join(',')
  )
    invalid();
  return value as Record<string, unknown>;
}
function token(value: unknown, limit = 128): string {
  if (typeof value !== 'string' || value.length > limit || !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value)) invalid();
  return value as string;
}
export function jobSourceDestination(value: unknown): string {
  if (typeof value !== 'string' || value.length > 2048 || /[?#\s]/u.test(value)) return invalid();
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return invalid();
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return invalid();
  return url.href;
}
/** Descriptive data only. Even a known proofContract never creates a qualification receipt here. */
export function parseJobSourceDescriptor(value: unknown, preview: Pick<AdapterPreview, 'manifest'>): JobSourceDescriptor {
  const root = exact(value, ['contractVersion', 'operations']);
  if (root.contractVersion !== 1 || !Array.isArray(root.operations) || !root.operations.length || root.operations.length > 64) invalid();
  const operations = (root.operations as unknown[]).map((value): JobSourceDescriptorOperation => {
    const row = exact(value, [
      'providerId',
      'destination',
      'operationId',
      'jobOperation',
      'access',
      'capability',
      'logicalSourceId',
      'streamId',
      'normalizerVersion',
      'proofContractId',
    ]);
    const operationId = token(row.operationId);
    const operation = preview.manifest.operations.find((item) => item.id === operationId);
    if (
      !operation ||
      operation.access !== row.access ||
      operation.capability !== row.capability ||
      !JOB_SOURCE_OPERATIONS.includes(row.jobOperation as never)
    )
      invalid();
    if (row.access !== (['apply', 'update-resume'].includes(String(row.jobOperation)) ? 'write' : 'read')) invalid();
    return Object.freeze({
      providerId: token(row.providerId),
      destination: jobSourceDestination(row.destination),
      operationId,
      jobOperation: row.jobOperation as JobSourceDescriptorOperation['jobOperation'],
      access: operation!.access,
      capability: token(row.capability),
      logicalSourceId: token(row.logicalSourceId),
      streamId: token(row.streamId),
      normalizerVersion: token(row.normalizerVersion),
      proofContractId: token(row.proofContractId),
    });
  });
  if (
    new Set(operations.map((item) => item.operationId)).size !== operations.length ||
    new Set(operations.map((item) => item.logicalSourceId)).size !== operations.length
  )
    invalid();
  return Object.freeze({ contractVersion: 1, operations: Object.freeze(operations) });
}
export function readJobSourceDescriptor(preview: AdapterPreview): { descriptor: JobSourceDescriptor; hash: string } | null {
  if (!preview.manifest.files.includes(JOB_SOURCE_DESCRIPTOR_FILE)) return null;
  const bytes = readPinnedInstalledFile(preview, JOB_SOURCE_DESCRIPTOR_FILE, 128 * 1024);
  let value: unknown;
  try {
    value = parseUniqueJson(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return invalid();
  }
  return { descriptor: parseJobSourceDescriptor(value, preview), hash: createHash('sha256').update(bytes).digest('hex') };
}
export function parseJobSourceReadPins(value: unknown): JobSourceReadPins {
  const row = exact(value, ['version', 'projectId', 'source', 'optionId', 'descriptorHash', 'proofContractId', 'contour']);
  const source = exact(row.source, ['id', 'version']);
  if (
    row.version !== 1 ||
    !Number.isSafeInteger(source.version) ||
    Number(source.version) < 1 ||
    !['control', 'live'].includes(row.contour as string) ||
    typeof row.descriptorHash !== 'string' ||
    !/^[a-f0-9]{64}$/.test(row.descriptorHash)
  )
    invalid();
  return Object.freeze({
    version: 1,
    projectId: token(row.projectId, 512),
    source: Object.freeze({ id: token(source.id, 200), version: Number(source.version) }),
    optionId: token(row.optionId, 512),
    descriptorHash: row.descriptorHash as string,
    proofContractId: token(row.proofContractId),
    contour: row.contour as 'control' | 'live',
  });
}
