import fs from 'node:fs';
import path from 'node:path';
import type { AdapterPreview, AdapterConnectionRecord, Json } from '../model/adapters.js';
import type { JobSourceDescriptorOperation } from '../model/job-search-qualification.js';
import type { JobApplicationMaterial } from '../model/job-search-applications.js';
import { canonical } from '../adapters/schema.js';
import { hashJobValue } from './job-search-documents.js';

/** Independently reviewed local fixture 163eea3 (protocol-1 wire fix); these are not live-provider claims. */
export const CONTROL_APPLY = Object.freeze({
  packageId: 'harness-job-control-apply',
  packageDigest: '60d00f23c798c1231cc1f98d7113ce1d450c522d4dbb80ddc4240190b3ae2b1f',
  runtimeHash: '247e9693d316da9857e44990e5e11709f596f18112251b8026ec6eed80bdf38a',
  runtimePath: 'C:\\Users\\radio\\.codex\\tools\\node-v22.23.5-win-x64\\node.exe',
  descriptorHash: '704e7127b0221398ab5218ae14d51b6fc4e09bd2695fbdb635b1fe8d3173e440',
  mainHash: '6631251393210248fd4c504318795ea8b8ed2b1608a42cb35ab6533eb91b1109',
  providerId: 'harness-job-control',
  accountId: 'control-account',
  destination: 'https://control.jobs.harness.invalid/',
  recipientRoot: 'D:/CodexAcceptance/control-apply-c31be52b-0d7b-4e38-8595-e04ecc58c223/recipient',
  probeVacancy: 'control-qualification-probe',
  proofContractId: 'job-apply-control-v1',
});
export const controlUserVacancies = Object.freeze(['control-success', 'control-accepted-then-drop', 'control-status-unavailable']);
const fail = (): never => {
  throw new Error('JOB_TARGET_UNAVAILABLE');
};

/** Pure metadata/physical-root assertion. Does not mint an application receipt or probe. */
export function controlApplySnapshot(
  snapshot: { record: AdapterConnectionRecord; preview: AdapterPreview },
  descriptor: JobSourceDescriptorOperation,
) {
  const { record, preview } = snapshot;
  if (
    preview.manifest.id !== CONTROL_APPLY.packageId ||
    record.digest !== CONTROL_APPLY.packageDigest ||
    preview.digest !== CONTROL_APPLY.packageDigest ||
    preview.runtimePath !== CONTROL_APPLY.runtimePath ||
    preview.runtimeHash !== CONTROL_APPLY.runtimeHash ||
    preview.fileHashes.find((row) => row.path === 'job-source.json')?.sha256 !== CONTROL_APPLY.descriptorHash ||
    preview.fileHashes.find((row) => row.path === 'main.cjs')?.sha256 !== CONTROL_APPLY.mainHash ||
    descriptor.providerId !== CONTROL_APPLY.providerId ||
    descriptor.destination !== CONTROL_APPLY.destination ||
    descriptor.jobOperation !== 'apply' ||
    descriptor.operationId !== 'apply' ||
    descriptor.access !== 'write' ||
    descriptor.capability !== 'site.apply' ||
    descriptor.proofContractId !== CONTROL_APPLY.proofContractId ||
    descriptor.normalizerVersion !== 'harness-job-application-v1' ||
    descriptor.logicalSourceId !== 'harness-control-applications' ||
    descriptor.streamId !== 'applications' ||
    record.accountId !== CONTROL_APPLY.accountId ||
    record.destination !== CONTROL_APPLY.destination ||
    hashJobValue(record.config) !== hashJobValue({ recipientRoot: CONTROL_APPLY.recipientRoot }) ||
    !record.trusted ||
    record.revoked
  )
    return fail();
  const operation = preview.manifest.operations.find((row) => row.id === 'apply');
  if (
    !operation ||
    operation.idempotency !== 'key' ||
    !operation.status ||
    Object.values(operation.secrets).some((names) => names.length > 0) ||
    preview.manifest.secretNames.length > 0
  )
    return fail();
  const root = CONTROL_APPLY.recipientRoot;
  const stat = fs.lstatSync(root);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    path.resolve(fs.realpathSync.native(root)).toLowerCase() !== path.resolve(root).toLowerCase()
  )
    return fail();
  return Object.freeze({
    recipientIdentity: Object.freeze({ dev: stat.dev, ino: stat.ino }),
    basis: 'host-provisioned-control-recipient-v1',
    evidenceRef: `control-fixture:${CONTROL_APPLY.packageDigest}`,
  });
}

/** Match the control parser's Unicode/NUL contract before preparing a binding. */
function materialText(value: unknown, maxBytes: number): value is string {
  return (
    typeof value === 'string' && !value.includes('\0') && !/[\ud800-\udfff]/u.test(value) && Buffer.byteLength(value, 'utf8') <= maxBytes
  );
}
/** Selected stored representation only; document titles and hidden template fields never enter input. */
export function controlApplyMaterial(material: JobApplicationMaterial): { format: 'markdown' | 'fields'; content: string } {
  const representation = material.representation;
  if (representation.format === 'markdown') {
    if (!materialText(representation.text, 128 * 1024)) return fail();
    return { format: 'markdown', content: representation.text };
  }
  if (representation.format !== 'fields') return fail();
  const fields = representation.fields;
  if (
    !fields ||
    typeof fields !== 'object' ||
    Array.isArray(fields) ||
    Object.getPrototypeOf(fields) !== Object.prototype ||
    Object.keys(fields).length > 64
  )
    return fail();
  for (const [key, value] of Object.entries(fields)) {
    if (
      !key ||
      [...key].length > 128 ||
      !materialText(key, 512) ||
      ['__proto__', 'prototype', 'constructor'].includes(key) ||
      !materialText(value, 16 * 1024)
    )
      return fail();
  }
  const content = canonical(fields as Json);
  if (Buffer.byteLength(content, 'utf8') > 128 * 1024) return fail();
  return { format: 'fields', content };
}
export const controlApplicationTarget = (vacancyId: string) => hashJobValue([CONTROL_APPLY.providerId, CONTROL_APPLY.accountId, vacancyId]);
