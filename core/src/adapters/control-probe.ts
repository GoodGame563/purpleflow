/** Private host association saved atomically with the original operation. Not a permission,
 * renderer input, package claim or public operation property. The pins hash covers the full
 * trusted source/selection/account/recipient/fixture/current-authority snapshot. */
export interface AdapterControlProbe {
  version: 1;
  kind: 'job-control-apply';
  sourceId: string;
  sourceVersion: number;
  optionId: string;
  pinsHash: string;
}

export function parseAdapterControlProbe(value: unknown): AdapterControlProbe {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('CONTROL_PROBE_INVALID');
  const row = value as Record<string, unknown>;
  if (
    Object.keys(row).sort().join(',') !== 'kind,optionId,pinsHash,sourceId,sourceVersion,version' ||
    row.version !== 1 ||
    row.kind !== 'job-control-apply' ||
    typeof row.sourceId !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(row.sourceId) ||
    !Number.isSafeInteger(row.sourceVersion) ||
    (row.sourceVersion as number) < 1 ||
    typeof row.optionId !== 'string' ||
    !/^[a-f0-9]{64}$/.test(row.optionId) ||
    typeof row.pinsHash !== 'string' ||
    !/^[a-f0-9]{64}$/.test(row.pinsHash)
  )
    throw new Error('CONTROL_PROBE_INVALID');
  return Object.freeze({ ...row }) as unknown as AdapterControlProbe;
}
