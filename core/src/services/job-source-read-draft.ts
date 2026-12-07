import type { HarnessGraph, HarnessAdapterBinding } from '../model/harness.js';
import type { AdapterOperation, Json, ValueSchema } from '../model/adapters.js';
import type { JobSourceOperationIdentity } from '../model/job-search-source-workspace.js';
import type { JobSourceReadPins } from '../model/job-search-qualification.js';
import { validate } from '../adapters/schema.js';
import { JobSourceQualificationError } from './job-source-descriptor.js';
import { hashJobValue } from './job-search-documents.js';
import type { SiteRule } from '../model/sites.js';

const unavailable = (): never => {
  throw new JobSourceQualificationError('JOB_SOURCE_AUTHORITY_UNAVAILABLE');
};
/** The v1 control proof contract declares only public filters.query; host transport fields stay outside its form. */
export function jobReadPublicSchema(operation: AdapterOperation): ValueSchema {
  const schema = operation.input;
  if (schema.type !== 'object' || Object.keys(schema.properties).some((key) => !['filters', 'cursor', 'firstPageOfPass'].includes(key)))
    return unavailable();
  const filters = schema.properties.filters;
  if (
    filters?.type !== 'object' ||
    Object.keys(filters.properties).some((key) => key !== 'query') ||
    filters.properties.query?.type !== 'string' ||
    (schema.properties.cursor && schema.properties.cursor.type !== 'string') ||
    (schema.properties.firstPageOfPass && schema.properties.firstPageOfPass.type !== 'boolean') ||
    schema.required.includes('cursor')
  )
    return unavailable();
  const query = filters.properties.query;
  if (query.enum?.some((value) => typeof value !== 'string')) return unavailable();
  return {
    type: 'object',
    properties: {
      filters: {
        type: 'object',
        title: 'Фильтры',
        properties: { query: { type: 'string', title: 'Поисковый запрос', ...(query.enum ? { enum: [...query.enum] } : {}) } },
        required: filters.required.filter((key) => key === 'query'),
        additionalProperties: false,
      },
    },
    required: schema.required.filter((key) => key === 'filters'),
    additionalProperties: false,
  };
}
/** One canonical transformation from public filters to the initial host-owned page input. */
export function jobReadActualInput(operation: AdapterOperation, input: Json): Json {
  if (validate(jobReadPublicSchema(operation), input) || !input || typeof input !== 'object' || Array.isArray(input)) return unavailable();
  const actual = structuredClone(input);
  if (operation.input.type !== 'object') return unavailable();
  if (Object.hasOwn(operation.input.properties, 'firstPageOfPass')) actual.firstPageOfPass = true;
  if (validate(operation.input, actual)) return unavailable();
  return actual;
}
export function jobReadDraft(
  operation: AdapterOperation,
  identity: JobSourceOperationIdentity,
  binding: HarnessAdapterBinding,
  pins: JobSourceReadPins,
  input: Json,
): HarnessGraph {
  const actual = jobReadActualInput(operation, input);
  const kind =
    identity.operation === 'search'
      ? 'vacancy'
      : identity.operation === 'read-mail'
        ? 'mail'
        : identity.operation === 'read-recruiter-messages'
          ? 'recruiter-message'
          : null;
  if (!kind || identity.access !== 'read') return unavailable();
  // The head is project-wide, so each supported read preserves the same complete default classification policy.
  const rules: SiteRule[] = [
    { id: 'source-vacancy', kind: 'vacancy', category: 'open', status: 'new' },
    { id: 'source-recruiter-message', kind: 'recruiter-message', category: 'incoming', status: 'new' },
    { id: 'source-mail', kind: 'mail', category: 'incoming', status: 'new' },
  ];
  return {
    version: 2,
    name: 'Проверочное чтение источника',
    edges: [],
    stages: [
      {
        id: 'job-source-read',
        title: kind === 'vacancy' ? 'Получить карточку вакансии' : kind === 'mail' ? 'Получить письмо' : 'Получить сообщение рекрутера',
        kind: 'program',
        role: 'checks',
        timeoutMs: operation.timeoutMs,
        command: '@harness/adapter-operation',
        args: [],
        isolation: 'trusted-host',
        adapterCall: { ...structuredClone(binding), input: actual },
        pageImport: {
          version: 1,
          sourceId: identity.logicalSourceId,
          accountId: identity.account.accountId,
          streamId: identity.streamId,
          job: {
            // Versions are project-wide immutable identities; source/filters do not change the same rule content.
            ruleVersion: `job-source-control-v1:${hashJobValue(rules)}`,
            rules,
            qualification: structuredClone(pins),
          },
        },
      },
    ],
  };
}
